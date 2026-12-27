import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';

// Timeouts & test env are configured in vitest.config.ts before module import
import { buildApp } from '../src/app.js';
import { runMigrations } from '../src/shared/db/migrate.js';
import { closeDb, db } from '../src/shared/db/client.js';
import { dispatchOffers, orders, riders } from '../src/shared/db/schema.js';
import { closeRedis, redis } from '../src/shared/redis/client.js';
import { REDIS_KEYS } from '../src/shared/geo/constants.js';
import { closeDispatchQueue } from '../src/modules/dispatch/dispatch.queue.js';
import { startDispatchWorker, stopDispatchWorker } from '../src/modules/dispatch/dispatch.worker.js';
import { sweepSilentRiders } from '../src/modules/locations/locations.service.js';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
const CENTER = { lat: 12.9716, lng: 77.5946 };

function signWebhook(rawBody: string, secret = WEBHOOK_SECRET, timestampSec = Math.floor(Date.now() / 1000)) {
  const digest = createHmac('sha256', secret).update(`${timestampSec}.${rawBody}`).digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 15000, intervalMs = 150): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fn();
    if (res !== null && res !== undefined) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Tomato Dispatch Engine — Race Conditions, Contract & Invariants (G1)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await runMigrations();
    // Clear any leftover test-namespace geo/last_seen keys from prior test runs
    await redis.del(REDIS_KEYS.RIDERS_GEO, REDIS_KEYS.RIDERS_LAST_SEEN);
    app = await buildApp();
    startDispatchWorker();
    await app.ready();
  });

  afterAll(async () => {
    await stopDispatchWorker();
    await closeDispatchQueue();
    await app.close();
    await closeRedis();
    await closeDb();
  });

  async function seedActors(opts: { riders: number; restaurants: number; customers: number; capacity?: number; near?: { lat: number; lng: number } }) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: opts.riders,
        restaurants: opts.restaurants,
        customers: opts.customers,
        near: opts.near ?? CENTER,
        rider_capacity: opts.capacity ?? 2,
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.riders).toHaveLength(opts.riders);
    expect(body.restaurants).toHaveLength(opts.restaurants);
    expect(body.customers).toHaveLength(opts.customers);
    return body as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
  }

  async function createAndPayOrder(customerToken: string, restaurantId: string, total = 24.5, idempKey = randomUUID()) {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': idempKey,
      },
      payload: {
        restaurant_id: restaurantId,
        total,
        dropoff_location: { lat: CENTER.lat + 0.01, lng: CENTER.lng + 0.01 },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const order = createRes.json();

    const webhookBody = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: total },
    });
    const whRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(webhookBody),
      },
      payload: webhookBody,
    });
    expect(whRes.statusCode).toBe(200);

    return order as { id: string; status: string; total: number };
  }

  async function makeOrderReady(orderId: string, restaurantToken: string) {
    const acc = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(acc.statusCode).toBe(200);

    const ready = await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'READY' },
    });
    expect(ready.statusCode).toBe(200);
  }

  it('1. Order Double-Assignment Race: 10 concurrent accepts -> strictly 1 succeeds, 9 fail', async () => {
    const near = { lat: 12.92, lng: 77.62 };
    const actors = await seedActors({ riders: 10, restaurants: 1, customers: 1, capacity: 2, near });
    const order = await createAndPayOrder(actors.customers[0].token, actors.restaurants[0].id);

    // Manually seed PENDING offers for all 10 riders against this single READY order to force a maximum 10-way simultaneous race
    await db
      .update(orders)
      .set({ status: 'ACCEPTED', updatedAt: new Date() })
      .where(eq(orders.id, order.id));
    await db
      .update(orders)
      .set({ status: 'READY', readyAt: new Date(), updatedAt: new Date() })
      .where(eq(orders.id, order.id));

    const expiresAt = new Date(Date.now() + 30_000);
    const offerRows = await db
      .insert(dispatchOffers)
      .values(
        actors.riders.map((r, idx) => ({
          orderId: order.id,
          riderId: r.id,
          status: 'PENDING' as const,
          attemptNo: idx + 1,
          radiusKm: 3,
          distanceKm: 0.2,
          expiresAt,
        })),
      )
      .returning();

    // Fire all 10 accepts simultaneously
    const responses = await Promise.all(
      offerRows.map((offer) => {
        const rider = actors.riders.find((r) => r.id === offer.riderId)!;
        return app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${offer.id}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
      }),
    );

    const successes = responses.filter((r) => r.statusCode === 200);
    const conflicts = responses.filter((r) => r.statusCode === 409);

    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(9);

    // Verify DB hard invariants
    const acceptedInDb = await db
      .select()
      .from(dispatchOffers)
      .where(sql`${dispatchOffers.orderId} = ${order.id} AND ${dispatchOffers.status} = 'ACCEPTED'`);
    expect(acceptedInDb).toHaveLength(1);

    const [orderInDb] = await db.select().from(orders).where(eq(orders.id, order.id));
    expect(orderInDb.assignedRiderId).toBe(acceptedInDb[0].riderId);
  });

  it('2. Rider Capacity Race: active_load NEVER exceeds capacity (tested for capacity=1 and capacity=2)', async () => {
    for (const capacity of [1, 2]) {
      const near = { lat: 12.95 + capacity * 0.04, lng: 77.55 };
      const actors = await seedActors({ riders: 1, restaurants: 1, customers: 1, capacity, near });
      const rider = actors.riders[0];

      // Create 5 READY orders with simultaneous pending offers to this single rider
      const offerIds: string[] = [];
      const expiresAt = new Date(Date.now() + 30_000);

      for (let i = 0; i < 5; i++) {
        const order = await createAndPayOrder(actors.customers[0].token, actors.restaurants[0].id);
        await db.update(orders).set({ status: 'READY', readyAt: new Date() }).where(eq(orders.id, order.id));
        const [offer] = await db
          .insert(dispatchOffers)
          .values({
            orderId: order.id,
            riderId: rider.id,
            status: 'PENDING',
            attemptNo: 1,
            radiusKm: 3,
            distanceKm: 0.3,
            expiresAt,
          })
          .returning();
        offerIds.push(offer.id);
      }

      // Fire all 5 accept calls simultaneously
      const responses = await Promise.all(
        offerIds.map((offerId) =>
          app.inject({
            method: 'POST',
            url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
            headers: { authorization: `Bearer ${rider.token}` },
          }),
        ),
      );

      const successes = responses.filter((r) => r.statusCode === 200);
      const conflicts = responses.filter((r) => r.statusCode === 409);

      expect(successes).toHaveLength(capacity);
      expect(conflicts).toHaveLength(5 - capacity);

      const [riderInDb] = await db.select().from(riders).where(eq(riders.id, rider.id));
      expect(riderInDb.activeLoad).toBe(capacity);
      expect(riderInDb.activeLoad).toBeLessThanOrEqual(riderInDb.capacity);
    }
  });

  it('3. Offer Timeout Cascade: unaccepted offer expires and auto-reassigns to next nearest rider', async () => {
    // Isolate geographically so only these 2 riders are nearby
    const isolated = { lat: 13.40, lng: 77.95 };
    const actors = await seedActors({ riders: 2, restaurants: 1, customers: 1, capacity: 2, near: isolated });
    const order = await createAndPayOrder(actors.customers[0].token, actors.restaurants[0].id);

    await makeOrderReady(order.id, actors.restaurants[0].token);

    // Wait for first offer to be dispatched to one of our 2 riders
    const firstOffer = await waitFor(async () => {
      for (const r of actors.riders) {
        const res = await app.inject({
          method: 'GET',
          url: `/api/riders/${r.id}/offers`,
          headers: { authorization: `Bearer ${r.token}` },
        });
        const body = res.json() as { offers: Array<{ offer_id: string; order_id: string }> };
        const found = body.offers.find((o) => o.order_id === order.id);
        if (found) return { riderId: r.id, offerId: found.offer_id };
      }
      return null;
    }, 10_000);

    // Do NOT accept — wait for OFFER_TIMEOUT_MS (2500ms) cascade to the 2nd rider
    const secondOffer = await waitFor(async () => {
      for (const r of actors.riders) {
        if (r.id === firstOffer.riderId) continue;
        const res = await app.inject({
          method: 'GET',
          url: `/api/riders/${r.id}/offers`,
          headers: { authorization: `Bearer ${r.token}` },
        });
        const body = res.json() as { offers: Array<{ offer_id: string; order_id: string }> };
        const found = body.offers.find((o) => o.order_id === order.id);
        if (found) return { riderId: r.id, offerId: found.offer_id };
      }
      return null;
    }, 12_000);

    expect(secondOffer.riderId).not.toBe(firstOffer.riderId);

    // Verify first offer is EXPIRED in DB
    const [expired] = await db
      .select()
      .from(dispatchOffers)
      .where(eq(dispatchOffers.id, firstOffer.offerId));
    expect(expired.status).toBe('EXPIRED');
  });

  it('4. Idempotency, Signed Webhook Replay, Bad HMAC 401 & Unpaid Acceptance Block', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 1, customers: 2, near: { lat: 12.88, lng: 77.60 } });
    const idempKey = `idem-${randomUUID()}`;
    const payload = {
      restaurant_id: actors.restaurants[0].id,
      total: 42.0,
      dropoff_location: { lat: 12.89, lng: 77.61 },
    };

    // First order creation
    const r1 = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}`, 'idempotency-key': idempKey },
      payload,
    });
    expect(r1.statusCode).toBe(201);
    const o1 = r1.json();

    // Exact replay returns cached order (same ID)
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}`, 'idempotency-key': idempKey },
      payload,
    });
    expect(r2.statusCode).toBe(201);
    expect(r2.json().id).toBe(o1.id);

    // Same key with DIFFERENT payload returns 409 Conflict
    const r3 = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}`, 'idempotency-key': idempKey },
      payload: { ...payload, total: 99.99 },
    });
    expect(r3.statusCode).toBe(409);
    expect(r3.json().error).toBeDefined();

    // PLACED -> ACCEPTED before payment MUST fail with 409
    const prePayAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${o1.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(prePayAccept.statusCode).toBe(409);
    expect(prePayAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    // Invalid HMAC webhook returns 401
    const whBody = JSON.stringify({
      id: `evt_replay_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: o1.id, amount: 42.0 },
    });
    const badWh = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(whBody, 'wrong_secret'),
      },
      payload: whBody,
    });
    expect(badWh.statusCode).toBe(401);

    // Valid webhook succeeds
    const validSig = signWebhook(whBody);
    const goodWh1 = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': validSig },
      payload: whBody,
    });
    expect(goodWh1.statusCode).toBe(200);
    expect(goodWh1.json().duplicate).toBe(false);

    // Duplicate replay returns 200 OK without reprocessing
    const goodWh2 = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': validSig },
      payload: whBody,
    });
    expect(goodWh2.statusCode).toBe(200);
    expect(goodWh2.json().duplicate).toBe(true);

    // Now PLACED -> ACCEPTED succeeds!
    const postPayAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${o1.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(postPayAccept.statusCode).toBe(200);
    expect(postPayAccept.json().status).toBe('ACCEPTED');

    // AI Support tool-calling endpoint returns grounded answer for owning customer
    const supportRes = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { order_id: o1.id, question: 'Where is my order?' },
    });
    expect(supportRes.statusCode).toBe(200);
    const supportBody = supportRes.json();
    expect(supportBody.grounded_status).toBe('ACCEPTED');
    expect(supportBody.tools_called).toContain('getOrderState');

    // RBAC: another customer cannot access this order via AI Support or GET /api/orders
    const otherSupportRes = await app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[1].token}` },
      payload: { order_id: o1.id, question: 'Where is my order?' },
    });
    expect(otherSupportRes.statusCode).toBe(403);

    const ownerOrdersRes = await app.inject({
      method: 'GET',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
    });
    expect(ownerOrdersRes.statusCode).toBe(200);
    expect(ownerOrdersRes.json().orders.some((o: { id: string }) => o.id === o1.id)).toBe(true);

    const otherOrdersRes = await app.inject({
      method: 'GET',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[1].token}` },
    });
    expect(otherOrdersRes.statusCode).toBe(200);
    expect(otherOrdersRes.json().orders).toHaveLength(0);
  });

  it('5. Silent Rider Eviction: riders silent past threshold are evicted from Redis GEO and marked offline', async () => {
    const actors = await seedActors({ riders: 1, restaurants: 0, customers: 0, near: { lat: 12.99, lng: 77.70 } });
    const riderId = actors.riders[0].id;

    // Simulate rider last ping being 120 seconds ago
    const oldMs = Date.now() - 120_000;
    await redis.zadd(REDIS_KEYS.RIDERS_LAST_SEEN, oldMs, riderId);
    await redis.del(`${REDIS_KEYS.RIDER_HEARTBEAT_PREFIX}${riderId}`);

    const evicted = await sweepSilentRiders();
    expect(evicted).toContain(riderId);

    const pos = await redis.geopos(REDIS_KEYS.RIDERS_GEO, riderId);
    expect(pos[0]).toBeNull();

    const [riderInDb] = await db.select().from(riders).where(eq(riders.id, riderId));
    expect(riderInDb.isOnline).toBe(false);
  });

  it('6. Concurrent Identical Idempotency Race, Late Offer Expiry Persistence & Stale Webhook Rejection', async () => {
    const actors = await seedActors({
      riders: 1,
      restaurants: 1,
      customers: 2,
      near: { lat: 12.91, lng: 77.66 },
    });

    // 6a. 5 concurrent identical POST /api/orders with same Idempotency-Key -> all return 201 with same order ID
    const sharedKey = `concurrent-${randomUUID()}`;
    const orderPayload = {
      restaurant_id: actors.restaurants[0].id,
      total: 33.5,
      dropoff_location: { lat: 12.92, lng: 77.67 },
    };
    const concurrentOrders = await Promise.all(
      Array.from({ length: 5 }).map(() =>
        app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${actors.customers[0].token}`,
            'idempotency-key': sharedKey,
          },
          payload: orderPayload,
        }),
      ),
    );
    expect(concurrentOrders.every((r) => r.statusCode === 201)).toBe(true);
    const uniqueOrderIds = new Set(concurrentOrders.map((r) => r.json().id));
    expect(uniqueOrderIds.size).toBe(1);

    const orderId = concurrentOrders[0].json().id as string;

    // 6b. Stale webhook timestamp (> 300s old) is rejected with 401
    const staleTs = Math.floor(Date.now() / 1000) - 600;
    const staleBody = JSON.stringify({
      id: `evt_stale_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 33.5 },
    });
    const staleRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(staleBody, WEBHOOK_SECRET, staleTs),
      },
      payload: staleBody,
    });
    expect(staleRes.statusCode).toBe(401);
    expect(staleRes.json().error.code).toBe('WEBHOOK_TIMESTAMP_EXPIRED');

    // 6c. Late accept after offer expires returns 409 OFFER_EXPIRED AND persists EXPIRED in DB
    await db.update(orders).set({ status: 'READY', paymentStatus: 'PAID' }).where(eq(orders.id, orderId));
    const [expiredOffer] = await db
      .insert(dispatchOffers)
      .values({
        orderId,
        riderId: actors.riders[0].id,
        status: 'PENDING',
        attemptNo: 1,
        radiusKm: 3,
        distanceKm: 0.2,
        expiresAt: new Date(Date.now() - 5000),
      })
      .returning();

    const lateAccept = await app.inject({
      method: 'POST',
      url: `/api/riders/${actors.riders[0].id}/offers/${expiredOffer.id}/accept`,
      headers: { authorization: `Bearer ${actors.riders[0].token}` },
    });
    expect(lateAccept.statusCode).toBe(409);
    expect(lateAccept.json().error.code).toBe('OFFER_EXPIRED');

    const [offerAfter] = await db
      .select()
      .from(dispatchOffers)
      .where(eq(dispatchOffers.id, expiredOffer.id));
    expect(offerAfter.status).toBe('EXPIRED');

    // 6d. Per-user rate limiter buckets are isolated per JWT user (not collapsed to single IP)
    const u1Res = await app.inject({
      method: 'GET',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
    });
    const u2Res = await app.inject({
      method: 'GET',
      url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[1].token}` },
    });
    expect(Number(u1Res.headers['x-ratelimit-remaining'])).toBeLessThan(
      Number(u1Res.headers['x-ratelimit-limit']),
    );
    expect(Number(u2Res.headers['x-ratelimit-remaining'])).toBe(
      Number(u2Res.headers['x-ratelimit-limit']) - 1,
    );
  });
});
