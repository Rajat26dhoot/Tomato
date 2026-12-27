#!/usr/bin/env tsx
/**
 * Tomato City Load Simulator (G2)
 * Spawns 100 moving riders (pinging GPS waypoints every 5s) and 200 orders
 * against the live Tomato backend API, reporting throughput, p95 dispatch latency,
 * batching rate, and invariant checks in real time.
 *
 * Usage:
 *   npx tsx scripts/simulator.ts
 *   API_URL=http://localhost:3000 RIDERS=100 ORDERS=200 npx tsx scripts/simulator.ts
 */

import { createHmac, randomUUID } from 'node:crypto';

const API_URL = process.env.API_URL || 'http://localhost:3000';
const RIDERS_COUNT = Number(process.env.RIDERS || 100);
const ORDERS_COUNT = Number(process.env.ORDERS || 200);
const RESTAURANTS_COUNT = Number(process.env.RESTAURANTS || 12);
const CUSTOMERS_COUNT = Number(process.env.CUSTOMERS || 40);
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const CENTER = { lat: 12.9716, lng: 77.5946 };

interface LatLng {
  lat: number;
  lng: number;
}

function haversineKm(a: LatLng, b: LatLng): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(s)));
}

function randomNearby(center: LatLng, radiusKm: number): LatLng {
  const r = radiusKm * Math.sqrt(Math.random());
  const theta = Math.random() * 2 * Math.PI;
  return {
    lat: Number((center.lat + (r * Math.cos(theta)) / 111.32).toFixed(6)),
    lng: Number(
      (center.lng + (r * Math.sin(theta)) / (111.32 * Math.cos((center.lat * Math.PI) / 180))).toFixed(6),
    ),
  };
}

function moveTowards(from: LatLng, to: LatLng, stepKm: number): LatLng {
  const d = haversineKm(from, to);
  if (d <= stepKm || d < 0.01) return to;
  const ratio = stepKm / d;
  return {
    lat: Number((from.lat + (to.lat - from.lat) * ratio).toFixed(6)),
    lng: Number((from.lng + (to.lng - from.lng) * ratio).toFixed(6)),
  };
}

function signWebhook(body: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`${init.method || 'GET'} ${path} failed (${res.status}): ${txt}`);
  }
  return (await res.json()) as T;
}

async function main() {
  console.log(`\n🍅 Tomato City Load Simulator`);
  console.log(`   API: ${API_URL} | Riders: ${RIDERS_COUNT} | Orders: ${ORDERS_COUNT}\n`);

  const startTime = Date.now();

  // 1. Provision actors via eval hook
  const seeded = await apiJson<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: RIDERS_COUNT,
      restaurants: RESTAURANTS_COUNT,
      customers: CUSTOMERS_COUNT,
      near: CENTER,
      rider_capacity: 2,
      spread_km: 3.0,
    }),
  });

  const { token: adminToken } = await apiJson<{ token: string }>('/api/eval/admin-token', {
    method: 'POST',
  });

  console.log(
    `✅ Provisioned ${seeded.riders.length} riders, ${seeded.restaurants.length} restaurants, ${seeded.customers.length} customers`,
  );

  // Build state maps
  const riderStates = seeded.riders.map((r) => ({
    ...r,
    pos: randomNearby(CENTER, 2.5),
    target: randomNearby(CENTER, 2.5),
    activeOrders: [] as string[],
  }));

  const restStates = seeded.restaurants.map((r) => ({
    ...r,
    pos: randomNearby(CENTER, 2.0),
  }));

  const ordersMap = new Map<
    string,
    { id: string; pickup: LatLng; dropoff: LatLng; status: string; readyAt: number; assignedAt?: number; batchId?: string | null }
  >();

  let ordersCreated = 0;
  let ordersDelivered = 0;
  let raceConflicts = 0;
  const dispatchLatencies: number[] = [];

  // 2. Spawn 200 orders in steady waves
  const spawnInterval = setInterval(async () => {
    const wave = Math.min(8, ORDERS_COUNT - ordersCreated);
    if (wave <= 0) {
      clearInterval(spawnInterval);
      return;
    }

    await Promise.all(
      Array.from({ length: wave }).map(async () => {
        try {
          const rest = restStates[Math.floor(Math.random() * restStates.length)];
          const cust = seeded.customers[Math.floor(Math.random() * seeded.customers.length)];
          const dropoff = randomNearby(rest.pos, 2.0);
          const total = Number((10 + Math.random() * 45).toFixed(2));

          const order = await apiJson<{ id: string }>('/api/orders', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${cust.token}`,
              'Idempotency-Key': `cli-sim-${randomUUID()}`,
            },
            body: JSON.stringify({
              restaurant_id: rest.id,
              total,
              dropoff_location: dropoff,
              pickup_location: rest.pos,
            }),
          });
          ordersCreated++;

          // Fire valid HMAC-SHA256 payment webhook
          const whBody = JSON.stringify({
            id: `evt_cli_${randomUUID()}`,
            type: 'payment.succeeded',
            data: { order_id: order.id, amount: total },
          });
          await fetch(`${API_URL}/api/payments/webhook`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Signature': signWebhook(whBody),
            },
            body: whBody,
          });

          // ACCEPTED -> READY (triggers BullMQ dispatch)
          await apiJson(`/api/orders/${order.id}/status`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${rest.token}` },
            body: JSON.stringify({ status: 'ACCEPTED' }),
          });
          const readyAt = Date.now();
          await apiJson(`/api/orders/${order.id}/status`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${rest.token}` },
            body: JSON.stringify({ status: 'READY' }),
          });

          ordersMap.set(order.id, {
            id: order.id,
            pickup: rest.pos,
            dropoff,
            status: 'READY',
            readyAt,
          });
        } catch {
          // ignore transient errors during surge burst
        }
      }),
    );
  }, 600);

  // 3. Rider movement + GPS pings every 5s (fast-forward simulation steps)
  const riderLoop = setInterval(async () => {
    await Promise.all(
      riderStates.map(async (r) => {
        try {
          // Check & accept incoming offers
          const { offers } = await apiJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
            `/api/riders/${r.id}/offers`,
            { headers: { Authorization: `Bearer ${r.token}` } },
          );
          for (const ofr of offers) {
            const acceptRes = await fetch(
              `${API_URL}/api/riders/${r.id}/offers/${ofr.offer_id}/accept`,
              {
                method: 'POST',
                headers: { Authorization: `Bearer ${r.token}` },
              },
            );
            if (acceptRes.ok) {
              const accepted = (await acceptRes.json()) as { batch_id?: string | null };
              r.activeOrders.push(ofr.order_id);
              const o = ordersMap.get(ofr.order_id);
              if (o) {
                o.assignedAt = Date.now();
                o.batchId = accepted.batch_id ?? null;
                dispatchLatencies.push(o.assignedAt - o.readyAt);
              }
            } else if (acceptRes.status === 409) {
              raceConflicts++;
            }
          }

          // Move toward next stop
          const currentId = r.activeOrders[0];
          const currentOrder = currentId ? ordersMap.get(currentId) : undefined;
          const dest = currentOrder
            ? currentOrder.status === 'PICKED_UP'
              ? currentOrder.dropoff
              : currentOrder.pickup
            : r.target;

          r.pos = moveTowards(r.pos, dest, 0.45);
          if (!currentOrder && haversineKm(r.pos, r.target) < 0.2) {
            r.target = randomNearby(CENTER, 2.5);
          }

          await apiJson(`/api/riders/${r.id}/location`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${r.token}` },
            body: JSON.stringify({ lat: r.pos.lat, lng: r.pos.lng, speed_kmh: 32 }),
          });

          if (currentOrder && haversineKm(r.pos, dest) < 0.35) {
            if (currentOrder.status === 'READY') {
              await apiJson(`/api/orders/${currentOrder.id}/status`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${r.token}` },
                body: JSON.stringify({ status: 'PICKED_UP' }),
              });
              currentOrder.status = 'PICKED_UP';
            } else if (currentOrder.status === 'PICKED_UP') {
              await apiJson(`/api/orders/${currentOrder.id}/status`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${r.token}` },
                body: JSON.stringify({ status: 'DELIVERED' }),
              });
              currentOrder.status = 'DELIVERED';
              r.activeOrders.shift();
              ordersDelivered++;
            }
          }
        } catch {
          // ignore transient network glitches
        }
      }),
    );

    const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
    const sorted = [...dispatchLatencies].sort((a, b) => a - b);
    const p95 = sorted.length > 0 ? sorted[Math.floor(sorted.length * 0.95)] : 0;
    const batchedCount = Array.from(ordersMap.values()).filter((o) => o.batchId).length;
    const batchRate = ordersMap.size > 0 ? ((batchedCount / ordersMap.size) * 100).toFixed(1) : '0.0';

    process.stdout.write(
      `\r⏱ ${elapsedSec}s | Created: ${ordersCreated}/${ORDERS_COUNT} | Delivered: ${ordersDelivered}/${ORDERS_COUNT} | p95 Dispatch: ${p95}ms | Batch Rate: ${batchRate}% | 409 Blocks: ${raceConflicts}   `,
    );

    if (ordersDelivered >= ORDERS_COUNT) {
      clearInterval(riderLoop);
      clearInterval(spawnInterval);

      const snapshot = await apiJson<{
        kpis: { invariant_violations: number; median_dispatch_latency_ms: number; p95_dispatch_latency_ms: number; batched_orders_pct: number };
      }>('/api/ops/snapshot', {
        headers: { Authorization: `Bearer ${adminToken}` },
      });

      console.log(`\n\n🏁 Simulation Complete!`);
      console.log(`   Total Time:              ${elapsedSec}s`);
      console.log(`   Throughput:              ${(ordersDelivered / (Number(elapsedSec) / 60)).toFixed(1)} orders/min`);
      console.log(`   Median Dispatch Latency: ${snapshot.kpis.median_dispatch_latency_ms}ms`);
      console.log(`   p95 Dispatch Latency:    ${snapshot.kpis.p95_dispatch_latency_ms}ms`);
      console.log(`   Batched Orders Rate:     ${snapshot.kpis.batched_orders_pct}%`);
      console.log(`   Invariant Violations:    ${snapshot.kpis.invariant_violations} (MUST BE 0)`);
      process.exit(snapshot.kpis.invariant_violations === 0 ? 0 : 1);
    }
  }, 2000);
}

main().catch((err) => {
  console.error('\n❌ Simulator failed:', err);
  process.exit(1);
});
