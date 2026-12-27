import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../../shared/db/client.js';
import {
  auditLogs,
  dispatchOffers,
  orderEvents,
  orders,
  restaurants,
  riders,
} from '../../shared/db/schema.js';
import { redis } from '../../shared/redis/client.js';
import { config } from '../../shared/config.js';
import { REDIS_KEYS } from '../../shared/geo/constants.js';
import { computeBatchDetourKm, estimateEtaSeconds } from '../../shared/geo/math.js';
import { getAllSurgeZones, getZoneSurgeMultiplier } from '../../shared/redis/surge.js';
import {
  incrementMetric,
  publishOrderTrackEvent,
  recordAuditEvent,
  recordDispatchLatencyMs,
} from '../../shared/redis/auditStream.js';
import { Errors } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import {
  cancelOfferTimeout,
  enqueueDispatchOrder,
  scheduleOfferTimeout,
} from './dispatch.queue.js';

interface GeoCandidate {
  riderId: string;
  distanceKm: number;
}

async function queryNearbyRiders(lat: number, lng: number, radiusKm: number): Promise<GeoCandidate[]> {
  // Redis GEOSEARCH riders:geo FROMLONLAT lng lat BYRADIUS radiusKm km ASC WITHDIST
  const raw = (await redis.call(
    'GEOSEARCH',
    REDIS_KEYS.RIDERS_GEO,
    'FROMLONLAT',
    String(lng),
    String(lat),
    'BYRADIUS',
    String(radiusKm),
    'km',
    'ASC',
    'WITHDIST',
  )) as Array<[string, string]> | null;

  if (!raw || raw.length === 0) return [];
  return raw.map(([riderId, distStr]) => ({
    riderId,
    distanceKm: Number(distStr),
  }));
}

export async function processDispatchOrder(
  orderId: string,
  radiusIndex = 0,
  attemptNo = 1,
  triggeredAt = Date.now(),
): Promise<{ status: string; offerId?: string; riderId?: string; radiusKm?: number }> {
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) {
    return { status: 'ORDER_NOT_FOUND' };
  }

  if (order.status !== 'READY' || order.assignedRiderId !== null) {
    return { status: 'ALREADY_ASSIGNED_OR_NOT_READY' };
  }

  // If there is already a valid PENDING unexpired offer, don't duplicate
  const existingPending = await db
    .select()
    .from(dispatchOffers)
    .where(
      and(
        eq(dispatchOffers.orderId, orderId),
        eq(dispatchOffers.status, 'PENDING'),
        gt(dispatchOffers.expiresAt, new Date()),
      ),
    )
    .limit(1);

  if (existingPending.length > 0) {
    return { status: 'OFFER_ALREADY_PENDING', offerId: existingPending[0].id };
  }

  // Gather previously attempted riders for this order so we don't re-offer immediately
  const pastOffers = await db
    .select({
      riderId: dispatchOffers.riderId,
      status: dispatchOffers.status,
      createdAt: dispatchOffers.createdAt,
    })
    .from(dispatchOffers)
    .where(eq(dispatchOffers.orderId, orderId))
    .orderBy(desc(dispatchOffers.createdAt));

  // Always exclude riders who explicitly declined; exclude expired riders unless we exhausted all candidates on a later retry
  const declinedRiderIds = new Set(pastOffers.filter((p) => p.status === 'DECLINED').map((p) => p.riderId));
  const allPastRiderIds = new Set(pastOffers.map((p) => p.riderId));
  const mostRecentRiderId = pastOffers[0]?.riderId ?? null;

  const radii = config.DISPATCH_RADII_KM;
  const currentRadiusIdx = Math.min(radiusIndex, radii.length - 1);
  const surgeMultiplier = await getZoneSurgeMultiplier(order.pickupLat, order.pickupLng);

  interface ScoredCandidate {
    riderId: string;
    distanceKm: number;
    score: number;
    batchCandidate: boolean;
    batchId: string | null;
    existingOrderId: string | null;
  }

  interface SelectionResult {
    candidate: ScoredCandidate;
    radiusKm: number;
    radiusIdx: number;
  }

  const findCandidateWithExclusion = async (
    excluded: Set<string>,
  ): Promise<SelectionResult | null> => {
    for (let rIdx = currentRadiusIdx; rIdx < radii.length; rIdx++) {
      const radiusKm = radii[rIdx];
      const geoCandidates = await queryNearbyRiders(order.pickupLat, order.pickupLng, radiusKm);
      if (geoCandidates.length === 0) continue;

      // Check Redis heartbeats in batch
      const heartbeatPipe = redis.pipeline();
      for (const c of geoCandidates) {
        heartbeatPipe.exists(`${REDIS_KEYS.RIDER_HEARTBEAT_PREFIX}${c.riderId}`);
      }
      const hbResults = await heartbeatPipe.exec();

      const aliveCandidates = geoCandidates.filter((c, i) => {
        const exists = Number(hbResults?.[i]?.[1] ?? 0) === 1;
        return exists && !excluded.has(c.riderId);
      });

      if (aliveCandidates.length === 0) continue;

      const riderIds = aliveCandidates.map((c) => c.riderId);
      const dbRiders = await db.select().from(riders).where(inArray(riders.id, riderIds));
      const riderMap = new Map(dbRiders.map((r) => [r.id, r]));

      // Fetch active orders for batching evaluation (riders with activeLoad === 1 and capacity >= 2)
      const batchEligibleRiderIds = dbRiders
        .filter((r) => r.isOnline && r.capacity >= 2 && r.activeLoad === 1)
        .map((r) => r.id);

      const activeOrdersByRider = new Map<string, typeof orders.$inferSelect>();
      if (batchEligibleRiderIds.length > 0) {
        const activeOrders = await db
          .select()
          .from(orders)
          .where(
            and(
              inArray(orders.assignedRiderId, batchEligibleRiderIds),
              inArray(orders.status, ['READY', 'PICKED_UP']),
            ),
          );
        for (const ao of activeOrders) {
          if (ao.assignedRiderId) {
            activeOrdersByRider.set(ao.assignedRiderId, ao);
          }
        }
      }

      const scored: ScoredCandidate[] = [];

      for (const cand of aliveCandidates) {
        const r = riderMap.get(cand.riderId);
        if (!r || !r.isOnline || r.activeLoad >= r.capacity) continue;

        let batchCandidate = false;
        let batchId: string | null = null;
        let existingOrderId: string | null = null;
        let score = cand.distanceKm * 10; // Lower score is better

        if (r.activeLoad === 1 && r.capacity >= 2) {
          const existingOrder = activeOrdersByRider.get(r.id);
          if (!existingOrder) continue;

          const detour = computeBatchDetourKm(
            { lat: r.lastLat ?? order.pickupLat, lng: r.lastLng ?? order.pickupLng },
            { lat: existingOrder.pickupLat, lng: existingOrder.pickupLng },
            { lat: existingOrder.dropoffLat, lng: existingOrder.dropoffLng },
            existingOrder.status === 'PICKED_UP',
            { lat: order.pickupLat, lng: order.pickupLng },
            { lat: order.dropoffLat, lng: order.dropoffLng },
          );

          if (
            detour.restaurantProximityKm <= config.BATCH_RESTAURANT_RADIUS_KM &&
            detour.detourKm <= config.BATCH_MAX_DETOUR_KM
          ) {
            batchCandidate = true;
            batchId = existingOrder.batchId ?? randomUUID();
            existingOrderId = existingOrder.id;
            // During surge, strongly favor batching to maximize city throughput!
            const surgeBatchBonus = surgeMultiplier >= 1.2 ? 18 : 6;
            score = cand.distanceKm * 8 + detour.detourKm * 6 - surgeBatchBonus;
          } else {
            // Rider is busy and detour exceeds threshold
            continue;
          }
        } else {
          // Free rider slight preference when not surging, or neutral
          score = cand.distanceKm * 10 - (surgeMultiplier < 1.2 ? 2 : 0);
        }

        scored.push({
          riderId: r.id,
          distanceKm: Number(cand.distanceKm.toFixed(3)),
          score: Number(score.toFixed(3)),
          batchCandidate,
          batchId,
          existingOrderId,
        });
      }

      if (scored.length > 0) {
        scored.sort((a, b) => a.score - b.score);
        return {
          candidate: scored[0],
          radiusKm,
          radiusIdx: rIdx,
        };
      }
    }
    return null;
  };

  let selection = await findCandidateWithExclusion(allPastRiderIds);

  // If all nearby riders have already been tried on earlier cascades, allow re-offering to previously
  // expired riders on later retries (while still avoiding DECLINED riders and the immediately prior rider if possible)
  if (!selection && attemptNo >= 3 && allPastRiderIds.size > 0) {
    const softExcluded = new Set(declinedRiderIds);
    if (mostRecentRiderId) softExcluded.add(mostRecentRiderId);
    selection = await findCandidateWithExclusion(softExcluded);
    if (!selection) {
      selection = await findCandidateWithExclusion(declinedRiderIds);
    }
  }

  const selectedCandidate = selection?.candidate ?? null;
  const chosenRadiusKm = selection?.radiusKm ?? radii[currentRadiusIdx];
  if (selection) {
    radiusIndex = selection.radiusIdx;
  }

  const excludedRiderIds = allPastRiderIds;

  if (!selectedCandidate) {
    // Re-attempt after short delay if fewer than 6 cycles so new riders coming online can pick it up
    if (attemptNo < 6) {
      await recordAuditEvent({
        category: 'DISPATCH',
        event_type: 'NO_RIDERS_AVAILABLE',
        severity: 'warn',
        order_id: orderId,
        message: `No eligible riders found within ${radii[radii.length - 1]}km for order ${orderId.slice(0, 8)} (attempt ${attemptNo}). Retrying in 5s.`,
        metadata: { attempt_no: attemptNo, excluded_count: excludedRiderIds.size },
      });
      // After exhausting riders, allow retrying in 5s (keep radius at max)
      await enqueueDispatchOrder(orderId, {
        radiusIndex: 0,
        attemptNo: attemptNo + 1,
        delayMs: 5000,
        triggeredAt,
      });
    } else {
      await recordAuditEvent({
        category: 'DISPATCH',
        event_type: 'DISPATCH_EXHAUSTED',
        severity: 'error',
        order_id: orderId,
        message: `Dispatch exhausted ${attemptNo} attempts for order ${orderId.slice(0, 8)} — awaiting manual intervention or new rider supply.`,
      });
    }
    return { status: 'NO_RIDERS_AVAILABLE' };
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.OFFER_TIMEOUT_MS);

  const [offer] = await db
    .insert(dispatchOffers)
    .values({
      orderId,
      riderId: selectedCandidate.riderId,
      status: 'PENDING',
      attemptNo,
      radiusKm: chosenRadiusKm,
      distanceKm: selectedCandidate.distanceKm,
      batchCandidate: selectedCandidate.batchCandidate,
      batchId: selectedCandidate.batchId,
      score: selectedCandidate.score,
      expiresAt,
    })
    .returning();

  await db.insert(orderEvents).values({
    orderId,
    fromStatus: 'READY',
    toStatus: 'READY',
    actorId: 'dispatch_worker',
    metadata: {
      event: 'OFFER_CREATED',
      offer_id: offer.id,
      rider_id: selectedCandidate.riderId,
      distance_km: selectedCandidate.distanceKm,
      radius_km: chosenRadiusKm,
      attempt_no: attemptNo,
      batch_candidate: selectedCandidate.batchCandidate,
      surge_multiplier: surgeMultiplier,
    },
  });

  // Schedule 30s (or configured OFFER_TIMEOUT_MS) timeout cascade job
  await scheduleOfferTimeout(
    offer.id,
    orderId,
    selectedCandidate.riderId,
    attemptNo,
    radiusIndex,
    config.OFFER_TIMEOUT_MS,
  );

  // Record dispatch latency (time from READY enqueue to offer creation)
  const latencyMs = Math.max(1, Date.now() - triggeredAt);
  await recordDispatchLatencyMs(latencyMs);

  await recordAuditEvent({
    category: 'DISPATCH',
    event_type: selectedCandidate.batchCandidate ? 'BATCH_OFFER_SENT' : 'OFFER_SENT',
    severity: 'info',
    order_id: orderId,
    rider_id: selectedCandidate.riderId,
    message: `${selectedCandidate.batchCandidate ? '[BATCH] ' : ''}Offer ${offer.id.slice(0, 8)} sent to rider ${selectedCandidate.riderId.slice(0, 8)} (${selectedCandidate.distanceKm.toFixed(2)}km, r=${chosenRadiusKm}km, attempt #${attemptNo}, ${latencyMs}ms)`,
    metadata: {
      offer_id: offer.id,
      distance_km: selectedCandidate.distanceKm,
      radius_km: chosenRadiusKm,
      attempt_no: attemptNo,
      batch_candidate: selectedCandidate.batchCandidate,
      surge_multiplier: surgeMultiplier,
      latency_ms: latencyMs,
      expires_at: expiresAt.toISOString(),
    },
  });

  await redis.publish(
    REDIS_KEYS.OPS_EVENTS_CHANNEL,
    JSON.stringify({
      type: 'offer_created',
      data: {
        offer_id: offer.id,
        order_id: orderId,
        rider_id: selectedCandidate.riderId,
        distance_km: selectedCandidate.distanceKm,
        batch_candidate: selectedCandidate.batchCandidate,
        expires_at: expiresAt.toISOString(),
      },
    }),
  );

  return {
    status: 'OFFER_CREATED',
    offerId: offer.id,
    riderId: selectedCandidate.riderId,
    radiusKm: chosenRadiusKm,
  };
}

export async function processOfferTimeout(
  offerId: string,
  orderId: string,
  riderId: string,
  attemptNo: number,
  radiusIndex: number,
): Promise<{ expired: boolean }> {
  const now = new Date();

  const expiredOffer = await db
    .update(dispatchOffers)
    .set({ status: 'EXPIRED', updatedAt: now })
    .where(and(eq(dispatchOffers.id, offerId), eq(dispatchOffers.status, 'PENDING')))
    .returning();

  if (expiredOffer.length === 0) {
    return { expired: false };
  }

  await incrementMetric(REDIS_KEYS.METRICS_OFFER_TIMEOUTS);

  await db.insert(orderEvents).values({
    orderId,
    fromStatus: 'READY',
    toStatus: 'READY',
    actorId: 'dispatch_worker',
    metadata: {
      event: 'OFFER_EXPIRED',
      offer_id: offerId,
      rider_id: riderId,
      attempt_no: attemptNo,
    },
  });

  await recordAuditEvent({
    category: 'DISPATCH',
    event_type: 'OFFER_TIMEOUT_CASCADE',
    severity: 'warn',
    order_id: orderId,
    rider_id: riderId,
    message: `Offer ${offerId.slice(0, 8)} expired after ${Math.round(config.OFFER_TIMEOUT_MS / 1000)}s — cascading order ${orderId.slice(0, 8)} to next rider (attempt #${attemptNo + 1})`,
    metadata: { offer_id: offerId, attempt_no: attemptNo },
  });

  await redis.publish(
    REDIS_KEYS.OPS_EVENTS_CHANNEL,
    JSON.stringify({
      type: 'offer_expired',
      data: { offer_id: offerId, order_id: orderId, rider_id: riderId },
    }),
  );

  // Immediately re-enqueue dispatch for next nearest eligible rider
  await enqueueDispatchOrder(orderId, {
    radiusIndex,
    attemptNo: attemptNo + 1,
    delayMs: 0,
    priority: 2, // Higher priority for cascading orders
    triggeredAt: Date.now(),
  });

  return { expired: true };
}

/**
 * ACID offer acceptance with deterministic row lock ordering:
 *   1. orders -> 2. riders -> 3. dispatch_offers
 * Protected additionally by DB CHECK (active_load <= capacity) and partial unique index
 * uq_dispatch_offers_order_accepted ON dispatch_offers(order_id) WHERE status = 'ACCEPTED'.
 */
export async function acceptOfferAtomic(riderId: string, offerId: string) {
  // First fetch minimal FK identifiers outside the lock to establish deterministic lock order
  const [offerLookup] = await db
    .select({
      id: dispatchOffers.id,
      orderId: dispatchOffers.orderId,
      riderId: dispatchOffers.riderId,
    })
    .from(dispatchOffers)
    .where(eq(dispatchOffers.id, offerId))
    .limit(1);

  if (!offerLookup) {
    throw Errors.notFound('DispatchOffer', offerId);
  }

  if (offerLookup.riderId !== riderId) {
    throw Errors.forbidden('Offer does not belong to this rider');
  }

  const orderId = offerLookup.orderId;
  let supersededIds: string[] = [];

  try {
    const result = await db.transaction(async (tx) => {
      // Deterministic Lock Order: 1. orders -> 2. riders -> 3. dispatch_offers
      const orderLock = await tx.execute(
        sql`SELECT * FROM orders WHERE id = ${orderId} FOR UPDATE`,
      );
      if (orderLock.rows.length === 0) {
        throw Errors.notFound('Order', orderId);
      }

      const riderLock = await tx.execute(
        sql`SELECT * FROM riders WHERE id = ${riderId} FOR UPDATE`,
      );
      if (riderLock.rows.length === 0) {
        throw Errors.notFound('Rider', riderId);
      }

      const offerLock = await tx.execute(
        sql`SELECT * FROM dispatch_offers WHERE id = ${offerId} FOR UPDATE`,
      );
      if (offerLock.rows.length === 0) {
        throw Errors.notFound('DispatchOffer', offerId);
      }

      const orderRow = orderLock.rows[0] as Record<string, unknown>;
      const riderRow = riderLock.rows[0] as Record<string, unknown>;
      const offerRow = offerLock.rows[0] as Record<string, unknown>;

      // Verify offer validity
      if (offerRow.rider_id !== riderId) {
        throw Errors.forbidden('Offer does not belong to this rider');
      }

      if (offerRow.status !== 'PENDING') {
        throw Errors.conflict(
          'OFFER_NOT_PENDING',
          `Offer is already in state '${offerRow.status}' and cannot be accepted`,
          { offer_status: offerRow.status },
        );
      }

      const expiresAt = new Date(offerRow.expires_at as string);
      if (expiresAt.getTime() <= Date.now()) {
        throw Errors.conflict('OFFER_EXPIRED', 'Offer has expired');
      }

      // Verify order still unassigned & READY
      if (orderRow.assigned_rider_id !== null) {
        throw Errors.conflict(
          'ORDER_ALREADY_ASSIGNED',
          'Order has already been assigned to another rider',
          { assigned_rider_id: orderRow.assigned_rider_id },
        );
      }

      if (orderRow.status !== 'READY') {
        throw Errors.conflict(
          'ORDER_NOT_READY',
          `Order must be READY for assignment (current: ${orderRow.status})`,
        );
      }

      // Verify rider capacity invariant
      const activeLoad = Number(riderRow.active_load);
      const capacity = Number(riderRow.capacity);
      if (activeLoad >= capacity) {
        throw Errors.conflict(
          'RIDER_CAPACITY_FULL',
          `Rider capacity full (${activeLoad}/${capacity})`,
          { active_load: activeLoad, capacity },
        );
      }

      const now = new Date();
      const batchCandidate = Boolean(offerRow.batch_candidate);
      const offerBatchId = (offerRow.batch_id as string | null) ?? null;

      // Atomically mark offer ACCEPTED
      await tx
        .update(dispatchOffers)
        .set({ status: 'ACCEPTED', updatedAt: now })
        .where(eq(dispatchOffers.id, offerId));

      // Supersede any other PENDING offers for this order
      const superseded = await tx
        .update(dispatchOffers)
        .set({ status: 'SUPERSEDED', updatedAt: now })
        .where(
          and(
            eq(dispatchOffers.orderId, orderId),
            eq(dispatchOffers.status, 'PENDING'),
            ne(dispatchOffers.id, offerId),
          ),
        )
        .returning({ id: dispatchOffers.id });
      supersededIds = superseded.map((s) => s.id);

      // Increment rider active_load (CHECK constraint enforces active_load <= capacity)
      const [updatedRider] = await tx
        .update(riders)
        .set({
          activeLoad: sql`${riders.activeLoad} + 1`,
        })
        .where(eq(riders.id, riderId))
        .returning();

      // If batched with an existing active order on this rider, share batch_id on both orders
      let assignedBatchId: string | null = null;
      if (batchCandidate && offerBatchId) {
        assignedBatchId = offerBatchId;
        await tx
          .update(orders)
          .set({ batchId: assignedBatchId, updatedAt: now })
          .where(
            and(
              eq(orders.assignedRiderId, riderId),
              inArray(orders.status, ['READY', 'PICKED_UP']),
              isNull(orders.batchId),
            ),
          );
      }

      // Compute fresh ETA based on rider position
      const riderLat = updatedRider.lastLat ?? Number(orderRow.pickup_lat);
      const riderLng = updatedRider.lastLng ?? Number(orderRow.pickup_lng);
      const pickupEta = estimateEtaSeconds(
        { lat: riderLat, lng: riderLng },
        { lat: Number(orderRow.pickup_lat), lng: Number(orderRow.pickup_lng) },
        updatedRider.lastSpeedKmh,
        30,
      );
      const deliveryEta = estimateEtaSeconds(
        { lat: Number(orderRow.pickup_lat), lng: Number(orderRow.pickup_lng) },
        { lat: Number(orderRow.dropoff_lat), lng: Number(orderRow.dropoff_lng) },
        updatedRider.lastSpeedKmh,
        60,
      );
      const totalEta = pickupEta + deliveryEta + (assignedBatchId ? 120 : 0);

      // Assign order to rider
      const [updatedOrder] = await tx
        .update(orders)
        .set({
          assignedRiderId: riderId,
          batchId: assignedBatchId,
          etaSeconds: totalEta,
          version: sql`${orders.version} + 1`,
          updatedAt: now,
        })
        .where(eq(orders.id, orderId))
        .returning();

      await tx.insert(orderEvents).values({
        orderId,
        fromStatus: 'READY',
        toStatus: 'READY',
        actorId: riderId,
        metadata: {
          event: 'RIDER_ASSIGNED',
          offer_id: offerId,
          rider_id: riderId,
          active_load: updatedRider.activeLoad,
          capacity: updatedRider.capacity,
          batch_id: assignedBatchId,
          eta_seconds: totalEta,
        },
      });

      return {
        offer_id: offerId,
        order_id: orderId,
        rider_id: riderId,
        status: updatedOrder.status,
        batch_id: assignedBatchId,
        eta_seconds: totalEta,
        rider_active_load: updatedRider.activeLoad,
        rider_capacity: updatedRider.capacity,
        rider_location: { lat: riderLat, lng: riderLng },
        updated_at: now.toISOString(),
        payment_status: updatedOrder.paymentStatus,
      };
    });

    // Side effects outside DB transaction
    await cancelOfferTimeout(offerId);
    for (const sId of supersededIds) {
      await cancelOfferTimeout(sId);
    }

    // Keep Redis rider meta & live order ETA cache synced for Redis-first 5s location pings
    await redis
      .pipeline()
      .hset(`${REDIS_KEYS.RIDER_META_PREFIX}${riderId}`, 'active_load', String(result.rider_active_load))
      .set(
        `${REDIS_KEYS.ORDER_LIVE_PREFIX}${orderId}`,
        JSON.stringify({
          lat: result.rider_location.lat,
          lng: result.rider_location.lng,
          eta_seconds: result.eta_seconds,
          updated_at: result.updated_at,
        }),
        'EX',
        3600,
      )
      .exec()
      .catch(() => {});

    await recordAuditEvent({
      category: 'DISPATCH',
      event_type: result.batch_id ? 'OFFER_ACCEPTED_BATCHED' : 'OFFER_ACCEPTED',
      severity: 'success',
      order_id: orderId,
      rider_id: riderId,
      message: `Rider ${riderId.slice(0, 8)} accepted order ${orderId.slice(0, 8)} (load ${result.rider_active_load}/${result.rider_capacity}${result.batch_id ? ', BATCHED' : ''})`,
      metadata: {
        offer_id: offerId,
        batch_id: result.batch_id,
        active_load: result.rider_active_load,
        capacity: result.rider_capacity,
      },
    });

    await publishOrderTrackEvent(orderId, {
      order_id: orderId,
      status: result.status,
      payment_status: result.payment_status,
      rider_id: riderId,
      rider_location: result.rider_location,
      eta_seconds: result.eta_seconds,
      batch_id: result.batch_id,
      updated_at: result.updated_at,
    });

    return result;
  } catch (err) {
    if (err instanceof Error && err.message === 'Offer has expired') {
      // Persist EXPIRED outside the rolled-back transaction
      await db
        .update(dispatchOffers)
        .set({ status: 'EXPIRED', updatedAt: new Date() })
        .where(and(eq(dispatchOffers.id, offerId), eq(dispatchOffers.status, 'PENDING')))
        .catch(() => {});
      await cancelOfferTimeout(offerId);
    }
    const pgCode = (err as { code?: string })?.code;
    if (
      pgCode === '23505' ||
      pgCode === '23514' ||
      (err instanceof Error &&
        (err.message.includes('ORDER_ALREADY_ASSIGNED') ||
          err.message.includes('OFFER_NOT_PENDING') ||
          err.message.includes('RIDER_CAPACITY_FULL') ||
          err.message.includes('already') ||
          err.message.includes('capacity')))
    ) {
      await incrementMetric(REDIS_KEYS.METRICS_RACE_BLOCKS);
      await recordAuditEvent({
        category: 'RACE_GUARD',
        event_type: 'RACE_CONFLICT_BLOCKED',
        severity: 'warn',
        order_id: orderId,
        rider_id: riderId,
        message: `Blocked concurrent/invalid accept on offer ${offerId.slice(0, 8)} by rider ${riderId.slice(0, 8)}`,
        metadata: { reason: (err as { code?: string })?.code || (err instanceof Error ? err.message : String(err)) },
      });
    }
    throw err;
  }
}

export async function declineOffer(riderId: string, offerId: string) {
  const [offer] = await db
    .select()
    .from(dispatchOffers)
    .where(eq(dispatchOffers.id, offerId))
    .limit(1);

  if (!offer) throw Errors.notFound('DispatchOffer', offerId);
  if (offer.riderId !== riderId) throw Errors.forbidden('Offer does not belong to this rider');
  if (offer.status !== 'PENDING') {
    throw Errors.conflict('OFFER_NOT_PENDING', `Offer is already '${offer.status}'`);
  }

  await db
    .update(dispatchOffers)
    .set({ status: 'DECLINED', updatedAt: new Date() })
    .where(eq(dispatchOffers.id, offerId));

  await cancelOfferTimeout(offerId);

  await enqueueDispatchOrder(offer.orderId, {
    attemptNo: offer.attemptNo + 1,
    priority: 2,
    triggeredAt: Date.now(),
  });

  await recordAuditEvent({
    category: 'DISPATCH',
    event_type: 'OFFER_DECLINED',
    severity: 'warn',
    order_id: offer.orderId,
    rider_id: riderId,
    message: `Rider ${riderId.slice(0, 8)} declined offer ${offerId.slice(0, 8)} — re-dispatching`,
  });

  return { ok: true, offer_id: offerId, status: 'DECLINED' };
}

/**
 * Exact mandatory contract shape for GET /api/riders/:id/offers
 */
export async function getActiveOffersForRider(riderId: string) {
  const rows = await db
    .select({
      offer_id: dispatchOffers.id,
      order_id: dispatchOffers.orderId,
    })
    .from(dispatchOffers)
    .where(
      and(
        eq(dispatchOffers.riderId, riderId),
        eq(dispatchOffers.status, 'PENDING'),
        gt(dispatchOffers.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(dispatchOffers.createdAt));

  return { offers: rows };
}

/**
 * Rich offer metadata for the interactive Sandbox Rider App UI.
 */
export async function getDetailedOffersForRider(riderId: string) {
  const rows = await db
    .select({
      offer: dispatchOffers,
      order: orders,
      restaurant: restaurants,
    })
    .from(dispatchOffers)
    .innerJoin(orders, eq(dispatchOffers.orderId, orders.id))
    .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
    .where(
      and(
        eq(dispatchOffers.riderId, riderId),
        eq(dispatchOffers.status, 'PENDING'),
        gt(dispatchOffers.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(dispatchOffers.createdAt));

  return {
    offers: rows.map(({ offer, order, restaurant }) => ({
      offer_id: offer.id,
      order_id: offer.orderId,
      attempt_no: offer.attemptNo,
      radius_km: offer.radiusKm,
      distance_km: offer.distanceKm,
      batch_candidate: offer.batchCandidate,
      batch_id: offer.batchId,
      score: offer.score,
      expires_at: offer.expiresAt.toISOString(),
      created_at: offer.createdAt.toISOString(),
      restaurant_name: restaurant.name,
      pickup_location: { lat: order.pickupLat, lng: order.pickupLng },
      dropoff_location: { lat: order.dropoffLat, lng: order.dropoffLng },
      order_total: Number(order.total),
      surge_multiplier: Number(order.surgeMultiplier),
    })),
  };
}

export async function getOpsSnapshot() {
  const [allRiders, allRestaurants, recentOrders, pendingOffers, recentAudit] = await Promise.all([
    db.select().from(riders).orderBy(desc(riders.isOnline), desc(riders.lastPingAt)).limit(250),
    db.select().from(restaurants).limit(100),
    db.select().from(orders).orderBy(desc(orders.createdAt)).limit(200),
    db
      .select()
      .from(dispatchOffers)
      .where(and(eq(dispatchOffers.status, 'PENDING'), gt(dispatchOffers.expiresAt, new Date())))
      .limit(100),
    db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(80),
  ]);

  const restMap = new Map(allRestaurants.map((r) => [r.id, r]));
  const activeOrders = recentOrders.filter((o) =>
    ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'].includes(o.status),
  );
  const deliveredOrders = recentOrders.filter((o) => o.status === 'DELIVERED');
  const batchedOrders = recentOrders.filter((o) => o.batchId !== null);

  const onlineRiders = allRiders.filter((r) => r.isOnline);
  const [surgeData, latencyRaw, raceBlocksRaw, timeoutsRaw] = await Promise.all([
    getAllSurgeZones(),
    redis.lrange(REDIS_KEYS.METRICS_DISPATCH_LATENCIES, 0, 499),
    redis.get(REDIS_KEYS.METRICS_RACE_BLOCKS),
    redis.get(REDIS_KEYS.METRICS_OFFER_TIMEOUTS),
  ]);

  const latencies = latencyRaw.map(Number).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const medianLatencyMs =
    latencies.length === 0 ? 0 : latencies[Math.floor(latencies.length * 0.5)];
  const p95LatencyMs =
    latencies.length === 0 ? 0 : latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))];

  const batchedPct =
    recentOrders.length === 0
      ? 0
      : Number(((batchedOrders.length / recentOrders.length) * 100).toFixed(1));

  // Build throughput histogram (last 12 buckets of 30s or 5m depending on data)
  const now = Date.now();
  const throughputBuckets = Array.from({ length: 12 }, (_, idx) => {
    const start = now - (12 - idx) * 60_000;
    const end = start + 60_000;
    const count = recentOrders.filter((o) => {
      const t = o.createdAt.getTime();
      return t >= start && t < end;
    }).length;
    const label = new Date(end).toLocaleTimeString('en-US', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
    });
    return { time: label, orders: count };
  });

  // Check if any capacity invariant was ever violated (always 0!)
  const invariantViolations = allRiders.filter((r) => r.activeLoad > r.capacity || r.activeLoad < 0).length;

  return {
    kpis: {
      active_orders: activeOrders.length,
      delivered_orders: deliveredOrders.length,
      total_orders: recentOrders.length,
      online_riders: onlineRiders.length,
      total_riders: allRiders.length,
      pending_offers: pendingOffers.length,
      median_dispatch_latency_ms: medianLatencyMs,
      p95_dispatch_latency_ms: p95LatencyMs,
      batched_orders_pct: batchedPct,
      surge_index: surgeData.averageMultiplier,
      race_conflicts_blocked: Number(raceBlocksRaw ?? 0),
      offer_timeouts_cascaded: Number(timeoutsRaw ?? 0),
      invariant_violations: invariantViolations,
    },
    throughput: throughputBuckets,
    surge_zones: surgeData.zones,
    riders: allRiders.map((r) => ({
      id: r.id,
      name: r.name,
      lat: r.lastLat,
      lng: r.lastLng,
      speed_kmh: r.lastSpeedKmh ?? 26,
      capacity: r.capacity,
      active_load: r.activeLoad,
      is_online: r.isOnline,
      last_ping_at: r.lastPingAt?.toISOString() ?? null,
    })),
    restaurants: allRestaurants.map((r) => ({
      id: r.id,
      name: r.name,
      lat: r.lat,
      lng: r.lng,
    })),
    orders: recentOrders.map((o) => {
      const rest = restMap.get(o.restaurantId);
      return {
        id: o.id,
        customer_id: o.customerId,
        restaurant_id: o.restaurantId,
        restaurant_name: rest?.name ?? 'Restaurant',
        assigned_rider_id: o.assignedRiderId,
        status: o.status,
        payment_status: o.paymentStatus,
        total: Number(o.total),
        pickup_location: { lat: o.pickupLat, lng: o.pickupLng },
        dropoff_location: { lat: o.dropoffLat, lng: o.dropoffLng },
        batch_id: o.batchId,
        eta_seconds: o.etaSeconds,
        surge_multiplier: Number(o.surgeMultiplier),
        created_at: o.createdAt.toISOString(),
        updated_at: o.updatedAt.toISOString(),
      };
    }),
    active_offers: pendingOffers.map((of) => ({
      offer_id: of.id,
      order_id: of.orderId,
      rider_id: of.riderId,
      distance_km: of.distanceKm,
      batch_candidate: of.batchCandidate,
      expires_at: of.expiresAt.toISOString(),
    })),
    audit_logs: recentAudit.map((a) => ({
      id: a.id,
      category: a.category,
      event_type: a.eventType,
      severity: a.severity,
      order_id: a.orderId,
      rider_id: a.riderId,
      message: a.message,
      metadata: a.metadata,
      created_at: a.createdAt.toISOString(),
    })),
    timestamp: new Date().toISOString(),
  };
}
