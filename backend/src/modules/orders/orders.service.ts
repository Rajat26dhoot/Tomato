import { createHash } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../shared/db/client.js';
import {
  dispatchOffers,
  idempotencyKeys,
  orderEvents,
  orders,
  restaurants,
  riders,
  type OrderStatus,
} from '../../shared/db/schema.js';
import { Errors } from '../../shared/errors.js';
import { AVERAGE_PREP_SECONDS, REDIS_KEYS } from '../../shared/geo/constants.js';
import { estimateEtaSeconds } from '../../shared/geo/math.js';
import { redis } from '../../shared/redis/client.js';
import { getZoneSurgeMultiplier, recordDemandInZone } from '../../shared/redis/surge.js';
import { publishOrderTrackEvent, recordAuditEvent } from '../../shared/redis/auditStream.js';
import { cancelOfferTimeout, enqueueDispatchOrder } from '../dispatch/dispatch.queue.js';
import type { JwtPayload } from '../auth/auth.types.js';
import { LEGAL_TRANSITIONS, type OrderDTO } from './orders.types.js';

export function serializeOrder(
  order: typeof orders.$inferSelect,
  restaurant?: typeof restaurants.$inferSelect | null,
  rider?: typeof riders.$inferSelect | null,
): OrderDTO {
  return {
    id: order.id,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    assigned_rider_id: order.assignedRiderId ?? null,
    status: order.status,
    payment_status: order.paymentStatus,
    total: Number(order.total),
    items: order.items ?? [],
    pickup_location: {
      lat: order.pickupLat,
      lng: order.pickupLng,
    },
    dropoff_location: {
      lat: order.dropoffLat,
      lng: order.dropoffLng,
    },
    batch_id: order.batchId ?? null,
    eta_seconds: order.etaSeconds ?? null,
    surge_multiplier: Number(order.surgeMultiplier ?? 1),
    version: order.version,
    ready_at: order.readyAt ? order.readyAt.toISOString() : null,
    created_at: order.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
    ...(restaurant
      ? {
          restaurant: {
            id: restaurant.id,
            name: restaurant.name,
            lat: restaurant.lat,
            lng: restaurant.lng,
          },
        }
      : {}),
    ...(rider
      ? {
          assigned_rider: {
            id: rider.id,
            name: rider.name,
            lat: rider.lastLat ?? null,
            lng: rider.lastLng ?? null,
            capacity: rider.capacity,
            active_load: rider.activeLoad,
            is_online: rider.isOnline,
          },
        }
      : { assigned_rider: null }),
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function hashPayload(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

export interface CreateOrderInput {
  restaurant_id: string;
  items?: Array<{ name: string; qty: number; price: number }>;
  total?: number;
  dropoff_location?: { lat: number; lng: number };
  dropoff_lat?: number;
  dropoff_lng?: number;
  pickup_location?: { lat: number; lng: number };
}

export async function createOrderIdempotent(
  user: JwtPayload,
  idempotencyKey: string,
  input: CreateOrderInput,
): Promise<{ statusCode: number; body: OrderDTO; replayed: boolean }> {
  const actorId = user.sub;
  const requestHash = hashPayload(input);

  // Check existing idempotency key first
  const [existing] = await db
    .select()
    .from(idempotencyKeys)
    .where(
      and(
        eq(idempotencyKeys.actorId, actorId),
        eq(idempotencyKeys.idempotencyKey, idempotencyKey),
      ),
    )
    .limit(1);

  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw Errors.conflict(
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key was already used with a different request payload',
        { idempotency_key: idempotencyKey },
      );
    }
    return {
      statusCode: existing.responseStatus,
      body: existing.responseBody as unknown as OrderDTO,
      replayed: true,
    };
  }

  // Lookup restaurant
  const [restaurant] = await db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, input.restaurant_id))
    .limit(1);

  if (!restaurant) {
    throw Errors.notFound('Restaurant', input.restaurant_id);
  }

  const items = input.items ?? [];
  const computedTotal =
    input.total !== undefined
      ? Number(input.total)
      : items.reduce((sum, item) => sum + item.price * item.qty, 0);

  if (!Number.isFinite(computedTotal) || computedTotal <= 0) {
    throw Errors.badRequest('INVALID_ORDER_TOTAL', 'Order total must be a positive number');
  }

  const pickupLat = input.pickup_location?.lat ?? restaurant.lat;
  const pickupLng = input.pickup_location?.lng ?? restaurant.lng;
  const dropoffLat = input.dropoff_location?.lat ?? input.dropoff_lat ?? restaurant.lat + 0.015;
  const dropoffLng = input.dropoff_location?.lng ?? input.dropoff_lng ?? restaurant.lng + 0.015;

  const surgeMultiplier = await getZoneSurgeMultiplier(pickupLat, pickupLng);
  const initialEta = estimateEtaSeconds(
    { lat: pickupLat, lng: pickupLng },
    { lat: dropoffLat, lng: dropoffLng },
    26,
    AVERAGE_PREP_SECONDS,
  );

  // Create order + audit event + idempotency record in a single ACID transaction
  const result = await db.transaction(async (tx) => {
    // Serialize concurrent requests sharing the same (actorId, idempotencyKey)
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${actorId}:${idempotencyKey}`}))`);

    // Re-check inside transaction to handle concurrent identical retries
    const [dup] = await tx
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.actorId, actorId),
          eq(idempotencyKeys.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);

    if (dup) {
      if (dup.requestHash !== requestHash) {
        throw Errors.conflict(
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different request payload',
        );
      }
      return {
        statusCode: dup.responseStatus,
        body: dup.responseBody as unknown as OrderDTO,
        replayed: true,
        orderId: (dup.responseBody as unknown as OrderDTO).id,
      };
    }

    const [created] = await tx
      .insert(orders)
      .values({
        customerId: actorId,
        restaurantId: restaurant.id,
        status: 'PLACED',
        paymentStatus: 'PENDING',
        total: computedTotal.toFixed(2),
        items,
        pickupLat,
        pickupLng,
        dropoffLat,
        dropoffLng,
        etaSeconds: initialEta,
        surgeMultiplier: surgeMultiplier.toFixed(2),
        version: 1,
      })
      .returning();

    await tx.insert(orderEvents).values({
      orderId: created.id,
      fromStatus: null,
      toStatus: 'PLACED',
      actorId: user.actorId,
      metadata: {
        total: computedTotal,
        surge_multiplier: surgeMultiplier,
        idempotency_key: idempotencyKey,
      },
    });

    const dto = serializeOrder(created, restaurant, null);

    await tx.insert(idempotencyKeys).values({
      actorId,
      idempotencyKey,
      requestHash,
      responseStatus: 201,
      responseBody: dto as unknown as Record<string, unknown>,
    });

    return {
      statusCode: 201,
      body: dto,
      replayed: false,
      orderId: created.id,
    };
  });

  if (!result.replayed) {
    await recordDemandInZone(pickupLat, pickupLng, result.orderId);
    await recordAuditEvent({
      category: 'ORDER',
      event_type: 'ORDER_PLACED',
      severity: 'info',
      order_id: result.orderId,
      message: `Order placed at ${restaurant.name} ($${computedTotal.toFixed(2)}, surge ${surgeMultiplier}x)`,
      metadata: { total: computedTotal, surge_multiplier: surgeMultiplier, restaurant_id: restaurant.id },
    });
    await publishOrderTrackEvent(result.orderId, {
      order_id: result.orderId,
      status: 'PLACED',
      payment_status: 'PENDING',
      rider_id: null,
      rider_location: null,
      eta_seconds: initialEta,
      updated_at: result.body.updated_at,
    });
  }

  return {
    statusCode: result.statusCode,
    body: result.body,
    replayed: result.replayed,
  };
}

export async function getOrderById(orderId: string, user: JwtPayload): Promise<OrderDTO> {
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) {
    throw Errors.notFound('Order', orderId);
  }

  // Authorization check: owning customer, owning restaurant, assigned rider, or admin
  const isAdmin = user.role === 'admin';
  const isOwningCustomer = user.role === 'customer' && order.customerId === user.sub;
  const isOwningRestaurant = user.role === 'restaurant' && order.restaurantId === user.actorId;
  const isAssignedRider = user.role === 'rider' && order.assignedRiderId === user.actorId;

  if (!isAdmin && !isOwningCustomer && !isOwningRestaurant && !isAssignedRider) {
    throw Errors.forbidden('You do not have access to this order');
  }

  const [restaurant] = await db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, order.restaurantId))
    .limit(1);

  let rider: typeof riders.$inferSelect | null = null;
  if (order.assignedRiderId) {
    const [r] = await db.select().from(riders).where(eq(riders.id, order.assignedRiderId)).limit(1);
    if (r) {
      const meta = await redis.hgetall(`${REDIS_KEYS.RIDER_META_PREFIX}${r.id}`).catch(() => ({} as Record<string, string>));
      rider = {
        ...r,
        lastLat: meta.lat ? Number(meta.lat) : r.lastLat,
        lastLng: meta.lng ? Number(meta.lng) : r.lastLng,
        isOnline: meta.is_online ? meta.is_online === '1' : r.isOnline,
      };
    }
  }

  let effectiveOrder = order;
  const liveRaw = await redis.get(`${REDIS_KEYS.ORDER_LIVE_PREFIX}${order.id}`).catch(() => null);
  if (liveRaw) {
    try {
      const parsed = JSON.parse(liveRaw) as { eta_seconds?: number };
      if (typeof parsed.eta_seconds === 'number') {
        effectiveOrder = { ...order, etaSeconds: parsed.eta_seconds };
      }
    } catch {
      // ignore
    }
  }

  return serializeOrder(effectiveOrder, restaurant, rider);
}

export async function listOrders(
  limit = 50,
  statusFilter?: OrderStatus,
  user?: JwtPayload,
): Promise<OrderDTO[]> {
  const conditions = [];
  if (statusFilter) {
    conditions.push(eq(orders.status, statusFilter));
  }
  if (user && user.role !== 'admin') {
    if (user.role === 'customer') {
      conditions.push(eq(orders.customerId, user.sub));
    } else if (user.role === 'restaurant') {
      conditions.push(eq(orders.restaurantId, user.actorId));
    } else if (user.role === 'rider') {
      conditions.push(eq(orders.assignedRiderId, user.actorId));
    }
  }

  const rows =
    conditions.length > 0
      ? await db
          .select()
          .from(orders)
          .where(conditions.length === 1 ? conditions[0] : and(...conditions))
          .orderBy(desc(orders.createdAt))
          .limit(limit)
      : await db.select().from(orders).orderBy(desc(orders.createdAt)).limit(limit);

  const restRows = await db.select().from(restaurants);
  const restMap = new Map(restRows.map((r) => [r.id, r]));

  const riderRows = await db.select().from(riders);
  const riderMap = new Map(riderRows.map((r) => [r.id, r]));

  return rows.map((o) =>
    serializeOrder(o, restMap.get(o.restaurantId), o.assignedRiderId ? riderMap.get(o.assignedRiderId) : null),
  );
}

export async function getOrderTimeline(orderId: string) {
  const events = await db
    .select()
    .from(orderEvents)
    .where(eq(orderEvents.orderId, orderId))
    .orderBy(orderEvents.createdAt);

  return events.map((e) => ({
    id: e.id,
    order_id: e.orderId,
    from_status: e.fromStatus,
    to_status: e.toStatus,
    actor_id: e.actorId,
    metadata: e.metadata,
    created_at: e.createdAt.toISOString(),
  }));
}

export async function transitionOrderStatus(
  orderId: string,
  targetStatus: OrderStatus,
  user: JwtPayload,
): Promise<OrderDTO> {
  let offersToCancel: string[] = [];
  let shouldEnqueueDispatch = false;
  let surgeMultiplierForPriority = 1.0;

  const updatedDto = await db.transaction(async (tx) => {
    // Lock order row deterministically
    const orderLock = await tx.execute(sql`SELECT * FROM orders WHERE id = ${orderId} FOR UPDATE`);
    if (orderLock.rows.length === 0) {
      throw Errors.notFound('Order', orderId);
    }

    const row = orderLock.rows[0] as Record<string, unknown>;
    const currentStatus = row.status as OrderStatus;
    const paymentStatus = row.payment_status as string;
    const restaurantId = row.restaurant_id as string;
    const customerId = row.customer_id as string;
    const assignedRiderId = (row.assigned_rider_id as string | null) ?? null;
    const pickupLat = Number(row.pickup_lat);
    const pickupLng = Number(row.pickup_lng);
    const dropoffLat = Number(row.dropoff_lat);
    const dropoffLng = Number(row.dropoff_lng);
    surgeMultiplierForPriority = Number(row.surge_multiplier ?? 1);

    // Role authorization per transition
    if (user.role !== 'admin') {
      if (targetStatus === 'ACCEPTED' || targetStatus === 'READY') {
        if (user.role !== 'restaurant' || user.actorId !== restaurantId) {
          throw Errors.forbidden(`Only the owning restaurant can transition an order to ${targetStatus}`);
        }
      } else if (targetStatus === 'PICKED_UP' || targetStatus === 'DELIVERED') {
        if (user.role !== 'rider' || user.actorId !== assignedRiderId) {
          throw Errors.forbidden(`Only the assigned rider can transition an order to ${targetStatus}`);
        }
      } else if (targetStatus === 'CANCELLED') {
        const isCustomer = user.role === 'customer' && user.sub === customerId;
        const isRest = user.role === 'restaurant' && user.actorId === restaurantId;
        if (!isCustomer && !isRest) {
          throw Errors.forbidden('Only the owning customer, restaurant, or admin can cancel this order');
        }
      }
    }

    // Strict State Machine check
    const allowed = LEGAL_TRANSITIONS[currentStatus] ?? [];
    if (!allowed.includes(targetStatus)) {
      throw Errors.conflict(
        'ILLEGAL_STATE_TRANSITION',
        `Cannot transition order from '${currentStatus}' to '${targetStatus}'`,
        { current_status: currentStatus, target_status: targetStatus, allowed_transitions: allowed },
      );
    }

    // Strict payment guard for PLACED -> ACCEPTED
    if (currentStatus === 'PLACED' && targetStatus === 'ACCEPTED' && paymentStatus !== 'PAID') {
      throw Errors.conflict(
        'PAYMENT_REQUIRED',
        'Order cannot be accepted before payment is confirmed (payment_status must be PAID)',
        { current_status: currentStatus, payment_status: paymentStatus },
      );
    }

    // Ensure assigned rider exists for READY -> PICKED_UP
    if (targetStatus === 'PICKED_UP' && !assignedRiderId) {
      throw Errors.conflict(
        'RIDER_NOT_ASSIGNED',
        'Cannot mark order as PICKED_UP without an assigned rider',
      );
    }

    const now = new Date();
    let newEtaSeconds: number | null = (row.eta_seconds as number | null) ?? null;
    let updatedRider: typeof riders.$inferSelect | null = null;

    if (targetStatus === 'DELIVERED' && assignedRiderId) {
      // Lock rider row and atomically decrement active_load
      const rLock = await tx.execute(sql`SELECT * FROM riders WHERE id = ${assignedRiderId} FOR UPDATE`);
      if (rLock.rows.length > 0) {
        const [r] = await tx
          .update(riders)
          .set({
            activeLoad: sql`GREATEST(0, ${riders.activeLoad} - 1)`,
          })
          .where(eq(riders.id, assignedRiderId))
          .returning();
        updatedRider = r;
      }
      newEtaSeconds = 0;
    } else if (targetStatus === 'CANCELLED') {
      if (assignedRiderId) {
        const rLock = await tx.execute(sql`SELECT * FROM riders WHERE id = ${assignedRiderId} FOR UPDATE`);
        if (rLock.rows.length > 0) {
          const [r] = await tx
            .update(riders)
            .set({
              activeLoad: sql`GREATEST(0, ${riders.activeLoad} - 1)`,
            })
            .where(eq(riders.id, assignedRiderId))
            .returning();
          updatedRider = r;
        }
      }

      // Expire all pending offers for this order
      const pending = await tx
        .update(dispatchOffers)
        .set({ status: 'EXPIRED', updatedAt: now })
        .where(and(eq(dispatchOffers.orderId, orderId), eq(dispatchOffers.status, 'PENDING')))
        .returning({ id: dispatchOffers.id });
      offersToCancel = pending.map((p) => p.id);
      newEtaSeconds = null;
    } else if (targetStatus === 'PICKED_UP' && assignedRiderId) {
      const [r] = await tx.select().from(riders).where(eq(riders.id, assignedRiderId)).limit(1);
      if (r) {
        updatedRider = r;
        newEtaSeconds = estimateEtaSeconds(
          { lat: r.lastLat ?? pickupLat, lng: r.lastLng ?? pickupLng },
          { lat: dropoffLat, lng: dropoffLng },
          r.lastSpeedKmh,
          30,
        );
      }
    } else if (targetStatus === 'READY') {
      shouldEnqueueDispatch = true;
    }

    const [updatedOrder] = await tx
      .update(orders)
      .set({
        status: targetStatus,
        etaSeconds: newEtaSeconds,
        readyAt: targetStatus === 'READY' ? now : (row.ready_at as Date | null),
        version: sql`${orders.version} + 1`,
        updatedAt: now,
      })
      .where(eq(orders.id, orderId))
      .returning();

    await tx.insert(orderEvents).values({
      orderId,
      fromStatus: currentStatus,
      toStatus: targetStatus,
      actorId: user.actorId,
      metadata: {
        role: user.role,
        assigned_rider_id: assignedRiderId,
      },
    });

    const [restaurant] = await tx
      .select()
      .from(restaurants)
      .where(eq(restaurants.id, restaurantId))
      .limit(1);

    if (!updatedRider && assignedRiderId) {
      const [r] = await tx.select().from(riders).where(eq(riders.id, assignedRiderId)).limit(1);
      updatedRider = r ?? null;
    }

    return serializeOrder(updatedOrder, restaurant, updatedRider);
  });

  // Side effects OUTSIDE the DB transaction
  for (const offerId of offersToCancel) {
    await cancelOfferTimeout(offerId);
  }

  if ((targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && updatedDto.assigned_rider) {
    await redis
      .hset(
        `${REDIS_KEYS.RIDER_META_PREFIX}${updatedDto.assigned_rider.id}`,
        'active_load',
        String(updatedDto.assigned_rider.active_load),
      )
      .catch(() => {});
  }
  if (targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') {
    await redis.del(`${REDIS_KEYS.ORDER_LIVE_PREFIX}${orderId}`).catch(() => {});
  }

  if (shouldEnqueueDispatch) {
    // Surge-aware priority: higher surge orders get higher BullMQ priority (lower number)
    const priority = Math.max(1, Math.round(15 - surgeMultiplierForPriority * 4));
    await enqueueDispatchOrder(orderId, {
      radiusIndex: 0,
      attemptNo: 1,
      priority,
      triggeredAt: Date.now(),
    });
  }

  await recordAuditEvent({
    category: 'ORDER',
    event_type: `ORDER_${targetStatus}`,
    severity: targetStatus === 'CANCELLED' ? 'warn' : targetStatus === 'DELIVERED' ? 'success' : 'info',
    order_id: orderId,
    rider_id: updatedDto.assigned_rider_id,
    message: `Order ${orderId.slice(0, 8)} transitioned to ${targetStatus}${shouldEnqueueDispatch ? ' (dispatch job enqueued)' : ''}`,
    metadata: { status: targetStatus, role: user.role },
  });

  await publishOrderTrackEvent(orderId, {
    order_id: orderId,
    status: updatedDto.status,
    payment_status: updatedDto.payment_status,
    rider_id: updatedDto.assigned_rider_id,
    rider_location:
      updatedDto.assigned_rider?.lat != null && updatedDto.assigned_rider?.lng != null
        ? { lat: updatedDto.assigned_rider.lat, lng: updatedDto.assigned_rider.lng }
        : null,
    eta_seconds: updatedDto.eta_seconds,
    updated_at: updatedDto.updated_at,
  });

  return updatedDto;
}
