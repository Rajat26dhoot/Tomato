import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../../shared/db/client.js';
import { orders, riders } from '../../shared/db/schema.js';
import { redis } from '../../shared/redis/client.js';
import { config } from '../../shared/config.js';
import { REDIS_KEYS } from '../../shared/geo/constants.js';
import { estimateEtaSeconds } from '../../shared/geo/math.js';
import { recordRiderInZone } from '../../shared/redis/surge.js';
import { publishOrderTrackEvent, recordAuditEvent } from '../../shared/redis/auditStream.js';
import { Errors } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';

export interface LocationPingInput {
  lat: number;
  lng: number;
  speed_kmh?: number;
}

export async function ingestRiderLocation(riderId: string, input: LocationPingInput) {
  const now = new Date();
  const nowMs = now.getTime();
  const heartbeatTtlSec = Math.max(5, Math.ceil(config.RIDER_OFFLINE_MS / 1000));
  const speedKmh = input.speed_kmh ?? 26;

  // Hot-path lookup: check Redis rider metadata first to avoid a Postgres SELECT on every 5s ping
  const metaKey = `${REDIS_KEYS.RIDER_META_PREFIX}${riderId}`;
  const cachedMeta = await redis.hgetall(metaKey);

  let wasOnline = cachedMeta.is_online === '1';
  let capacity = cachedMeta.capacity ? Number(cachedMeta.capacity) : 0;
  let activeLoad = cachedMeta.active_load !== undefined ? Number(cachedMeta.active_load) : -1;

  if (!cachedMeta.capacity || activeLoad < 0) {
    const [rider] = await db
      .select({
        id: riders.id,
        isOnline: riders.isOnline,
        capacity: riders.capacity,
        activeLoad: riders.activeLoad,
      })
      .from(riders)
      .where(eq(riders.id, riderId))
      .limit(1);

    if (!rider) {
      throw Errors.notFound('Rider', riderId);
    }

    wasOnline = rider.isOnline;
    capacity = rider.capacity;
    activeLoad = rider.activeLoad;
  }

  // Hot path writes directly to Redis (O(log N) GEOADD + ZADD + HSET in one pipeline)
  const pipeline = redis.pipeline();
  pipeline.geoadd(REDIS_KEYS.RIDERS_GEO, input.lng, input.lat, riderId);
  pipeline.set(`${REDIS_KEYS.RIDER_HEARTBEAT_PREFIX}${riderId}`, String(nowMs), 'EX', heartbeatTtlSec);
  pipeline.zadd(REDIS_KEYS.RIDERS_LAST_SEEN, nowMs, riderId);
  pipeline.hset(metaKey, {
    lat: String(input.lat),
    lng: String(input.lng),
    speed_kmh: String(speedKmh),
    is_online: '1',
    capacity: String(capacity),
    active_load: String(activeLoad),
    updated_at: now.toISOString(),
  });
  pipeline.expire(metaKey, Math.max(300, heartbeatTtlSec * 3));
  await pipeline.exec();

  // Update surge supply bucket
  await recordRiderInZone(input.lat, input.lng, riderId);

  // Checkpoint Postgres asynchronously/periodically (every PG_LOCATION_SYNC_INTERVAL_SEC or on offline->online transition)
  const pgSyncKey = `${REDIS_KEYS.RIDER_PG_SYNC_PREFIX}${riderId}`;
  const syncWindowAcquired =
    !wasOnline ||
    (await redis.set(pgSyncKey, '1', 'EX', config.PG_LOCATION_SYNC_INTERVAL_SEC, 'NX')) === 'OK';

  if (syncWindowAcquired) {
    await db
      .update(riders)
      .set({
        isOnline: true,
        lastPingAt: now,
        lastLat: input.lat,
        lastLng: input.lng,
        lastSpeedKmh: speedKmh,
      })
      .where(eq(riders.id, riderId));
  }

  // Recalculate ETA for active orders assigned to this rider (skip Postgres query when idle)
  const etaUpdates: Array<{ order_id: string; eta_seconds: number }> = [];
  if (activeLoad > 0) {
    const activeOrders = await db
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.assignedRiderId, riderId),
          inArray(orders.status, ['READY', 'PICKED_UP']),
        ),
      );

    // Reconcile cached active_load if DB differs
    if (activeOrders.length !== activeLoad) {
      await redis.hset(metaKey, 'active_load', String(activeOrders.length));
    }

    for (const order of activeOrders) {
      const target =
        order.status === 'PICKED_UP'
          ? { lat: order.dropoffLat, lng: order.dropoffLng }
          : { lat: order.pickupLat, lng: order.pickupLng };

      const etaToTarget = estimateEtaSeconds({ lat: input.lat, lng: input.lng }, target, speedKmh, 30);
      const totalEta =
        order.status === 'PICKED_UP'
          ? etaToTarget
          : etaToTarget +
            estimateEtaSeconds(
              { lat: order.pickupLat, lng: order.pickupLng },
              { lat: order.dropoffLat, lng: order.dropoffLng },
              speedKmh,
              60,
            );

      await redis.set(
        `${REDIS_KEYS.ORDER_LIVE_PREFIX}${order.id}`,
        JSON.stringify({
          lat: input.lat,
          lng: input.lng,
          eta_seconds: totalEta,
          updated_at: now.toISOString(),
        }),
        'EX',
        3600,
      );

      if (syncWindowAcquired) {
        await db
          .update(orders)
          .set({ etaSeconds: totalEta, updatedAt: now })
          .where(eq(orders.id, order.id));
      }

      await publishOrderTrackEvent(order.id, {
        order_id: order.id,
        status: order.status,
        payment_status: order.paymentStatus,
        rider_id: riderId,
        rider_location: { lat: input.lat, lng: input.lng },
        eta_seconds: totalEta,
        speed_kmh: speedKmh,
        updated_at: now.toISOString(),
      });

      etaUpdates.push({ order_id: order.id, eta_seconds: totalEta });
    }
  }

  // Also broadcast lightweight rider telemetry to ops dashboard
  await redis.publish(
    REDIS_KEYS.OPS_EVENTS_CHANNEL,
    JSON.stringify({
      type: 'rider_location',
      data: {
        rider_id: riderId,
        lat: input.lat,
        lng: input.lng,
        speed_kmh: speedKmh,
        is_online: true,
        active_load: activeLoad,
        capacity,
        updated_at: now.toISOString(),
      },
    }),
  );

  return {
    ok: true,
    rider_id: riderId,
    lat: input.lat,
    lng: input.lng,
    is_online: true,
    heartbeat_ttl_seconds: heartbeatTtlSec,
    updated_orders: etaUpdates,
    updated_at: now.toISOString(),
  };
}

export async function forceRiderOffline(riderId: string) {
  const pipeline = redis.pipeline();
  pipeline.zrem(REDIS_KEYS.RIDERS_GEO, riderId);
  pipeline.zrem(REDIS_KEYS.RIDERS_LAST_SEEN, riderId);
  pipeline.del(`${REDIS_KEYS.RIDER_HEARTBEAT_PREFIX}${riderId}`);
  pipeline.hset(`${REDIS_KEYS.RIDER_META_PREFIX}${riderId}`, 'is_online', '0');
  await pipeline.exec();

  const [updated] = await db
    .update(riders)
    .set({ isOnline: false })
    .where(eq(riders.id, riderId))
    .returning();

  if (updated) {
    await recordAuditEvent({
      category: 'SWEEPER',
      event_type: 'RIDER_OFFLINE_FORCED',
      severity: 'warn',
      rider_id: riderId,
      message: `Rider ${updated.name} manually forced offline for fault injection`,
    });
    await redis.publish(
      REDIS_KEYS.OPS_EVENTS_CHANNEL,
      JSON.stringify({
        type: 'rider_offline',
        data: { rider_id: riderId, is_online: false },
      }),
    );
  }
  return updated;
}

export async function sweepSilentRiders(): Promise<string[]> {
  const cutoffMs = Date.now() - config.RIDER_OFFLINE_MS;

  const staleIds = await redis.zrangebyscore(REDIS_KEYS.RIDERS_LAST_SEEN, '-inf', cutoffMs);
  if (staleIds.length === 0) {
    return [];
  }

  const pipeline = redis.pipeline();
  for (const id of staleIds) {
    pipeline.zrem(REDIS_KEYS.RIDERS_GEO, id);
    pipeline.zrem(REDIS_KEYS.RIDERS_LAST_SEEN, id);
    pipeline.del(`${REDIS_KEYS.RIDER_HEARTBEAT_PREFIX}${id}`);
    pipeline.hset(`${REDIS_KEYS.RIDER_META_PREFIX}${id}`, 'is_online', '0');
  }
  await pipeline.exec();

  await db
    .update(riders)
    .set({ isOnline: false })
    .where(inArray(riders.id, staleIds));

  for (const id of staleIds) {
    await recordAuditEvent({
      category: 'SWEEPER',
      event_type: 'RIDER_EVICTED_SILENT',
      severity: 'warn',
      rider_id: id,
      message: `Rider ${id.slice(0, 8)} evicted from dispatch pool (silent > ${Math.round(config.RIDER_OFFLINE_MS / 1000)}s)`,
    });
    await redis.publish(
      REDIS_KEYS.OPS_EVENTS_CHANNEL,
      JSON.stringify({
        type: 'rider_offline',
        data: { rider_id: id, is_online: false },
      }),
    );
  }

  logger.info({ evictedCount: staleIds.length }, 'Offline sweeper evicted silent riders');
  return staleIds;
}

let sweeperTimer: NodeJS.Timeout | null = null;

export function startOfflineSweeper() {
  if (sweeperTimer) return;
  sweeperTimer = setInterval(() => {
    sweepSilentRiders().catch((err) => {
      logger.warn({ err }, 'Offline sweeper tick failed');
    });
  }, config.SWEEPER_INTERVAL_MS);
  sweeperTimer.unref?.();
  logger.info(
    { intervalMs: config.SWEEPER_INTERVAL_MS, offlineMs: config.RIDER_OFFLINE_MS },
    'Started silent-rider offline sweeper',
  );
}

export function stopOfflineSweeper() {
  if (sweeperTimer) {
    clearInterval(sweeperTimer);
    sweeperTimer = null;
  }
}
