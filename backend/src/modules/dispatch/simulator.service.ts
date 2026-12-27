import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_CITY_CENTER } from '../../shared/geo/constants.js';
import { moveTowards, randomNearbyPoint, haversineKm, type LatLng } from '../../shared/geo/math.js';
import { recordAuditEvent } from '../../shared/redis/auditStream.js';
import { ensureAdminToken, provisionEvalActors } from '../auth/auth.service.js';
import { createOrderIdempotent, transitionOrderStatus } from '../orders/orders.service.js';
import { computeWebhookSignature, processPaymentWebhook } from '../payments/payments.service.js';
import { forceRiderOffline, ingestRiderLocation } from '../locations/locations.service.js';
import { injectSurgeSpike } from '../../shared/redis/surge.js';
import { acceptOfferAtomic, getActiveOffersForRider } from './dispatch.service.js';
import { logger } from '../../shared/logger.js';

interface SimRiderState {
  id: string;
  token: string;
  pos: LatLng;
  wanderTarget: LatLng;
  activeOrderIds: string[];
  offline: boolean;
}

interface SimOrderState {
  id: string;
  restaurantId: string;
  customerToken: string;
  pickup: LatLng;
  dropoff: LatLng;
  status: string;
  assignedRiderId: string | null;
}

export interface SimulatorStatus {
  running: boolean;
  riders_count: number;
  target_orders: number;
  orders_created: number;
  orders_delivered: number;
  speed: number;
  started_at: string | null;
}

class EmbeddedCitySimulator {
  private running = false;
  private speed = 1;
  private startedAt: string | null = null;
  private targetOrders = 0;
  private ordersCreated = 0;
  private ordersDelivered = 0;
  private riders: SimRiderState[] = [];
  private restaurants: Array<{ id: string; token: string; pos: LatLng }> = [];
  private customers: Array<{ id: string; token: string }> = [];
  private orderStates = new Map<string, SimOrderState>();
  private tickTimer: NodeJS.Timeout | null = null;
  private orderTimer: NodeJS.Timeout | null = null;

  getStatus(): SimulatorStatus {
    return {
      running: this.running,
      riders_count: this.riders.length,
      target_orders: this.targetOrders,
      orders_created: this.ordersCreated,
      orders_delivered: this.ordersDelivered,
      speed: this.speed,
      started_at: this.startedAt,
    };
  }

  setSpeed(speed: number) {
    this.speed = Math.max(0.5, Math.min(5, speed));
  }

  stop() {
    this.running = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.orderTimer) {
      clearInterval(this.orderTimer);
      this.orderTimer = null;
    }
    recordAuditEvent({
      category: 'SIMULATOR',
      event_type: 'SIMULATOR_STOPPED',
      severity: 'info',
      message: `City simulator stopped (${this.ordersCreated} created, ${this.ordersDelivered} delivered)`,
    }).catch(() => {});
  }

  async start(
    fastify: FastifyInstance,
    options: { ridersCount?: number; ordersCount?: number; speed?: number; center?: LatLng } = {},
  ) {
    if (this.running) {
      return this.getStatus();
    }

    const ridersCount = Math.max(5, Math.min(100, options.ridersCount ?? 30));
    const ordersCount = Math.max(5, Math.min(200, options.ordersCount ?? 50));
    const center = options.center ?? DEFAULT_CITY_CENTER;
    this.speed = Math.max(0.5, Math.min(5, options.speed ?? 1.5));
    this.targetOrders = ordersCount;
    this.ordersCreated = 0;
    this.ordersDelivered = 0;
    this.orderStates.clear();
    this.running = true;
    this.startedAt = new Date().toISOString();

    // Seed actors via the exact same eval provisioning logic
    const seeded = await provisionEvalActors(fastify, {
      riders: ridersCount,
      restaurants: Math.min(12, Math.max(4, Math.ceil(ridersCount / 4))),
      customers: Math.min(30, Math.max(8, Math.ceil(ordersCount / 3))),
      near: center,
      rider_capacity: 2,
      spread_km: 2.8,
    });

    const adminToken = await ensureAdminToken(fastify);
    const adminPayload = fastify.jwt.verify<{ sub: string; actorId: string; role: 'admin'; email: string }>(
      adminToken,
    );

    // Fetch exact positions via DB isn't strictly necessary; initialize riders near center
    const { db } = await import('../../shared/db/client.js');
    const { riders: ridersTable, restaurants: restsTable } = await import('../../shared/db/schema.js');
    const { inArray } = await import('drizzle-orm');

    const dbRiders = await db
      .select()
      .from(ridersTable)
      .where(inArray(ridersTable.id, seeded.riders.map((r) => r.id)));
    const dbRests = await db
      .select()
      .from(restsTable)
      .where(inArray(restsTable.id, seeded.restaurants.map((r) => r.id)));

    const riderMap = new Map(dbRiders.map((r) => [r.id, r]));
    const restMap = new Map(dbRests.map((r) => [r.id, r]));

    this.riders = seeded.riders.map((r) => {
      const dbR = riderMap.get(r.id);
      const pos = {
        lat: dbR?.lastLat ?? center.lat,
        lng: dbR?.lastLng ?? center.lng,
      };
      return {
        id: r.id,
        token: r.token,
        pos,
        wanderTarget: randomNearbyPoint(center, 3.0),
        activeOrderIds: [],
        offline: false,
      };
    });

    this.restaurants = seeded.restaurants.map((r) => {
      const dbR = restMap.get(r.id);
      return {
        id: r.id,
        token: r.token,
        pos: { lat: dbR?.lat ?? center.lat, lng: dbR?.lng ?? center.lng },
      };
    });

    this.customers = seeded.customers;

    await recordAuditEvent({
      category: 'SIMULATOR',
      event_type: 'SIMULATOR_STARTED',
      severity: 'success',
      message: `Launched city simulation: ${ridersCount} moving riders, ${ordersCount} orders (${this.speed}x speed)`,
      metadata: { ridersCount, ordersCount, speed: this.speed },
    });

    // Order spawning loop
    const spawnBatch = async () => {
      if (!this.running) return;
      const batchSize = Math.min(3, this.targetOrders - this.ordersCreated);
      if (batchSize <= 0) return;

      for (let i = 0; i < batchSize; i++) {
        try {
          const rest = this.restaurants[Math.floor(Math.random() * this.restaurants.length)];
          const cust = this.customers[Math.floor(Math.random() * this.customers.length)];
          const custPayload = fastify.jwt.verify<{ sub: string; actorId: string; role: 'customer'; email: string }>(
            cust.token,
          );
          const restPayload = fastify.jwt.verify<{ sub: string; actorId: string; role: 'restaurant'; email: string }>(
            rest.token,
          );
          const dropoff = randomNearbyPoint(rest.pos, 2.2);
          const total = Number((12 + Math.random() * 48).toFixed(2));

          const created = await createOrderIdempotent(custPayload, `sim-${randomUUID()}`, {
            restaurant_id: rest.id,
            total,
            items: [{ name: 'Chef Special Combo', qty: 1, price: total }],
            dropoff_location: dropoff,
          });

          const orderId = created.body.id;
          this.ordersCreated++;

          // Fire real signed HMAC-SHA256 webhook
          const rawBuf = Buffer.from(
            JSON.stringify({
              id: `evt_sim_${randomUUID()}`,
              type: 'payment.succeeded',
              data: { order_id: orderId, amount: total },
            }),
            'utf8',
          );
          const sig = computeWebhookSignature(rawBuf);
          await processPaymentWebhook(rawBuf, sig.header);

          // Restaurant accepts -> marks READY (triggers BullMQ async dispatch)
          await transitionOrderStatus(orderId, 'ACCEPTED', restPayload);
          await transitionOrderStatus(orderId, 'READY', restPayload);

          this.orderStates.set(orderId, {
            id: orderId,
            restaurantId: rest.id,
            customerToken: cust.token,
            pickup: rest.pos,
            dropoff,
            status: 'READY',
            assignedRiderId: null,
          });
        } catch (err) {
          logger.debug({ err }, 'Simulator order spawn error');
        }
      }
    };

    // Movement + offer auto-accept + pickup/delivery progression loop
    const tick = async () => {
      if (!this.running) return;
      const stepKm = 0.14 * this.speed;

      await Promise.all(
        this.riders.map(async (r) => {
          if (r.offline) return;
          try {
            // Check and auto-accept incoming offers
            const activeOffers = await getActiveOffersForRider(r.id);
            for (const ofr of activeOffers.offers) {
              try {
                await acceptOfferAtomic(r.id, ofr.offer_id);
                r.activeOrderIds.push(ofr.order_id);
                const os = this.orderStates.get(ofr.order_id);
                if (os) os.assignedRiderId = r.id;
              } catch {
                // Race lost cleanly — expected!
              }
            }

            // Pick navigation target
            let target = r.wanderTarget;
            const currentOrderId = r.activeOrderIds[0];
            const currentOrder = currentOrderId ? this.orderStates.get(currentOrderId) : undefined;

            if (currentOrder) {
              target = currentOrder.status === 'PICKED_UP' ? currentOrder.dropoff : currentOrder.pickup;
            } else if (haversineKm(r.pos, r.wanderTarget) < 0.15) {
              r.wanderTarget = randomNearbyPoint(center, 3.0);
              target = r.wanderTarget;
            }

            r.pos = moveTowards(r.pos, target, stepKm);
            await ingestRiderLocation(r.id, {
              lat: r.pos.lat,
              lng: r.pos.lng,
              speed_kmh: Math.round(24 + Math.random() * 14),
            });

            // Progress order if arrived
            if (currentOrder) {
              const dist = haversineKm(r.pos, target);
              if (dist < 0.18) {
                if (currentOrder.status === 'READY') {
                  await transitionOrderStatus(currentOrder.id, 'PICKED_UP', adminPayload);
                  currentOrder.status = 'PICKED_UP';
                } else if (currentOrder.status === 'PICKED_UP') {
                  await transitionOrderStatus(currentOrder.id, 'DELIVERED', adminPayload);
                  currentOrder.status = 'DELIVERED';
                  r.activeOrderIds.shift();
                  this.ordersDelivered++;
                }
              }
            }
          } catch {
            // Continue smoothly
          }
        }),
      );

      // Auto-stop when all target orders are delivered
      if (this.ordersCreated >= this.targetOrders && this.ordersDelivered >= this.targetOrders) {
        this.stop();
      }
    };

    // Kick off immediately
    await spawnBatch();
    this.orderTimer = setInterval(() => {
      spawnBatch().catch(() => {});
    }, Math.max(800, Math.round(2400 / this.speed)));

    this.tickTimer = setInterval(() => {
      tick().catch(() => {});
    }, 1800);

    this.orderTimer.unref?.();
    this.tickTimer.unref?.();

    return this.getStatus();
  }

  async injectRiderOfflineFault(): Promise<{ rider_id: string | null }> {
    const candidate = this.riders.find((r) => !r.offline);
    if (candidate) {
      candidate.offline = true;
      await forceRiderOffline(candidate.id);
      return { rider_id: candidate.id };
    }

    // Fallback: pick any online rider from DB
    const { db } = await import('../../shared/db/client.js');
    const { riders: ridersTable } = await import('../../shared/db/schema.js');
    const { eq } = await import('drizzle-orm');
    const [anyOnline] = await db
      .select()
      .from(ridersTable)
      .where(eq(ridersTable.isOnline, true))
      .limit(1);
    if (anyOnline) {
      await forceRiderOffline(anyOnline.id);
      return { rider_id: anyOnline.id };
    }
    return { rider_id: null };
  }

  async injectSurge(center: LatLng = DEFAULT_CITY_CENTER) {
    const result = await injectSurgeSpike(center.lat, center.lng, 2.3, 180);
    await recordAuditEvent({
      category: 'SURGE',
      event_type: 'SURGE_SPIKE_INJECTED',
      severity: 'warn',
      message: `Surge spike injected in zone ${result.zone} (${result.multiplier}x for 180s) — prioritizing longest-waiting & batching-eligible riders`,
      metadata: result,
    });
    return result;
  }
}

export const citySimulator = new EmbeddedCitySimulator();
