import { desc, eq } from 'drizzle-orm';
import { db } from '../../shared/db/client.js';
import { dispatchOffers, orderEvents, orders, restaurants, riders } from '../../shared/db/schema.js';
import { redis } from '../../shared/redis/client.js';
import { REDIS_KEYS } from '../../shared/geo/constants.js';
import { estimateEtaSeconds, haversineKm } from '../../shared/geo/math.js';

export type DelayClassification =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'KITCHEN_PREP_DELAY'
  | 'NO_RIDERS_AVAILABLE'
  | 'DISPATCH_TIMEOUT_CASCADE'
  | 'RIDER_OFFLINE'
  | 'TRANSIT_DELAY';

export interface ToolExecutionResult {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

export async function toolGetOrderState(orderId: string) {
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order) return null;

  const [restaurant] = await db
    .select()
    .from(restaurants)
    .where(eq(restaurants.id, order.restaurantId))
    .limit(1);

  return {
    id: order.id,
    customer_id: order.customerId,
    status: order.status,
    payment_status: order.paymentStatus,
    total: Number(order.total),
    restaurant_name: restaurant?.name ?? 'Unknown Restaurant',
    assigned_rider_id: order.assignedRiderId,
    batch_id: order.batchId,
    eta_seconds: order.etaSeconds,
    surge_multiplier: Number(order.surgeMultiplier),
    pickup_location: { lat: order.pickupLat, lng: order.pickupLng },
    dropoff_location: { lat: order.dropoffLat, lng: order.dropoffLng },
    ready_at: order.readyAt?.toISOString() ?? null,
    created_at: order.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
    age_seconds: Math.round((Date.now() - order.createdAt.getTime()) / 1000),
  };
}

export async function toolGetOrderTimeline(orderId: string) {
  const events = await db
    .select()
    .from(orderEvents)
    .where(eq(orderEvents.orderId, orderId))
    .orderBy(orderEvents.createdAt);

  return events.map((e) => ({
    from_status: e.fromStatus,
    to_status: e.toStatus,
    actor_id: e.actorId,
    metadata: e.metadata,
    created_at: e.createdAt.toISOString(),
  }));
}

export async function toolGetRiderLocationAndEta(orderId: string) {
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
  if (!order || !order.assignedRiderId) {
    return { assigned: false, rider: null, eta_seconds: order?.etaSeconds ?? null };
  }

  const [rider] = await db
    .select()
    .from(riders)
    .where(eq(riders.id, order.assignedRiderId))
    .limit(1);

  if (!rider) {
    return { assigned: true, rider: null, eta_seconds: order.etaSeconds ?? null };
  }

  const heartbeatExists =
    (await redis.exists(`${REDIS_KEYS.RIDER_HEARTBEAT_PREFIX}${rider.id}`)) === 1;
  const meta = await redis.hgetall(`${REDIS_KEYS.RIDER_META_PREFIX}${rider.id}`);

  const lat = meta.lat ? Number(meta.lat) : rider.lastLat;
  const lng = meta.lng ? Number(meta.lng) : rider.lastLng;
  const speedKmh = meta.speed_kmh ? Number(meta.speed_kmh) : rider.lastSpeedKmh ?? 26;

  let distanceToTargetKm: number | null = null;
  let computedEtaSeconds: number | null = order.etaSeconds;

  if (lat != null && lng != null) {
    const target =
      order.status === 'PICKED_UP'
        ? { lat: order.dropoffLat, lng: order.dropoffLng }
        : { lat: order.pickupLat, lng: order.pickupLng };
    distanceToTargetKm = Number(haversineKm({ lat, lng }, target).toFixed(2));
    computedEtaSeconds = estimateEtaSeconds({ lat, lng }, target, speedKmh, 30);
  }

  return {
    assigned: true,
    rider: {
      id: rider.id,
      name: rider.name,
      is_online: rider.isOnline && heartbeatExists,
      heartbeat_alive: heartbeatExists,
      active_load: rider.activeLoad,
      capacity: rider.capacity,
      lat,
      lng,
      speed_kmh: speedKmh,
      last_ping_at: rider.lastPingAt?.toISOString() ?? null,
    },
    distance_to_target_km: distanceToTargetKm,
    eta_seconds: computedEtaSeconds,
  };
}

export async function toolGetDispatchAttempts(orderId: string) {
  const offers = await db
    .select()
    .from(dispatchOffers)
    .where(eq(dispatchOffers.orderId, orderId))
    .orderBy(desc(dispatchOffers.createdAt));

  return {
    total_attempts: offers.length,
    expired_count: offers.filter((o) => o.status === 'EXPIRED').length,
    declined_count: offers.filter((o) => o.status === 'DECLINED').length,
    pending_count: offers.filter((o) => o.status === 'PENDING').length,
    accepted_count: offers.filter((o) => o.status === 'ACCEPTED').length,
    offers: offers.map((o) => ({
      offer_id: o.id,
      rider_id: o.riderId,
      status: o.status,
      attempt_no: o.attemptNo,
      radius_km: o.radiusKm,
      distance_km: o.distanceKm,
      batch_candidate: o.batchCandidate,
      expires_at: o.expiresAt.toISOString(),
    })),
  };
}

/**
 * Deterministic ops delay classifier grounded strictly in live DB & Redis tool outputs.
 */
export function classifyOrderDelay(
  orderState: NonNullable<Awaited<ReturnType<typeof toolGetOrderState>>>,
  riderInfo: Awaited<ReturnType<typeof toolGetRiderLocationAndEta>>,
  dispatchInfo: Awaited<ReturnType<typeof toolGetDispatchAttempts>>,
): DelayClassification {
  if (orderState.status === 'DELIVERED' || orderState.status === 'CANCELLED') {
    return 'ON_TIME';
  }

  if (orderState.payment_status !== 'PAID') {
    return 'PAYMENT_PENDING';
  }

  if (orderState.status === 'ACCEPTED') {
    const minutesInPrep = (Date.now() - new Date(orderState.updated_at).getTime()) / 60_000;
    return minutesInPrep > 8 ? 'KITCHEN_PREP_DELAY' : 'ON_TIME';
  }

  if (orderState.status === 'READY' && !orderState.assigned_rider_id) {
    if (dispatchInfo.expired_count >= 1 || dispatchInfo.declined_count >= 1) {
      return 'DISPATCH_TIMEOUT_CASCADE';
    }
    if (dispatchInfo.total_attempts === 0) {
      return 'NO_RIDERS_AVAILABLE';
    }
    return 'ON_TIME';
  }

  if (orderState.assigned_rider_id && riderInfo.rider && !riderInfo.rider.is_online) {
    return 'RIDER_OFFLINE';
  }

  if (orderState.status === 'PICKED_UP') {
    if ((riderInfo.eta_seconds ?? 0) > 1800) {
      return 'TRANSIT_DELAY';
    }
    return 'ON_TIME';
  }

  return 'ON_TIME';
}

export const SUPPORT_TOOL_DEFINITIONS = [
  {
    type: 'function' as const,
    function: {
      name: 'getOrderState',
      description: 'Fetch current authoritative order status, payment status, ETA, and metadata from PostgreSQL.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'getOrderTimeline',
      description: 'Fetch the chronological status transition audit trail for the order.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'getRiderLocationAndEta',
      description: 'Fetch assigned rider live Redis location, heartbeat health, distance, and recalculated ETA.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'getDispatchAttempts',
      description: 'Fetch all dispatch offer attempts (pending, expired, declined, accepted) for the order.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
];

export async function executeSupportTool(
  name: string,
  args: { order_id: string },
): Promise<unknown> {
  switch (name) {
    case 'getOrderState':
      return toolGetOrderState(args.order_id);
    case 'getOrderTimeline':
      return toolGetOrderTimeline(args.order_id);
    case 'getRiderLocationAndEta':
      return toolGetRiderLocationAndEta(args.order_id);
    case 'getDispatchAttempts':
      return toolGetDispatchAttempts(args.order_id);
    default:
      return { error: `Unknown tool ${name}` };
  }
}
