# Tomato — Real-Time Food Delivery Dispatch Platform

A production-grade, single-city real-time food delivery dispatch platform engineered for **50,000 orders/day** (~35 orders/min avg, 3–5× peak surges) with **zero double-assignment**, **strict capacity invariants**, **HMAC-SHA256 verified webhooks**, **Redis GEO high-frequency ingestion**, **BullMQ async dispatch cascades**, **2-order route batching**, **surge-aware scoring**, **SSE live tracking**, **grounded AI Support tool-calling**, and a **dark-mode Logistics Command Center**.

---

## 1. High-Level Design (HLD)

```text
[ React 19 Command Center / Automated Test Runner / 100-Rider Simulator ]
                                  │
                          HTTPS / REST + SSE
                                  ▼
┌────────────────────────────────────────────────────────────────────────┐
│                        API Gateway (Fastify + Zod)                     │
│  JWT Auth │ Sliding Rate Limiter │ OpenAPI (/docs) │ Eval │ RawBody    │
└───────┬──────────────────┬───────────────────┬──────────────────┬──────┘
        │                  │                   │                  │
        ▼                  ▼                   ▼                  ▼
  Orders & Payments   Locations          Realtime Gateway     AI Support
  (State Machine +    (GEOADD +          (SSE + Redis         (Strict Tool
   Idempotency +       60s Heartbeat)     Pub/Sub Fanout)      Calling)
   HMAC-SHA256)
        │                  │                   ▲                  │
        │ Enqueue          │ GEO + ZSET        │ order:track:*    │ Read-Only
        ▼                  ▼                   │                  ▼
┌─────────────────────────────────────┐  ┌───────────────────────────────┐
│ Redis 7                             │  │ PostgreSQL 16 (ACID Truth)    │
│ • riders:geo (GEO set)              │  │ • users, restaurants, riders  │
│ • rider:heartbeat:<id> (TTL 60s)    │◄─┤ • orders, order_events        │
│ • riders:last_seen (ZSET)           │  │ • dispatch_offers             │
│ • surge:zone:orders|riders:<gh5>    │  │ • idempotency_keys            │
│ • BullMQ queues & Pub/Sub           │  │ • webhook_events, audit_logs  │
│ • Sliding-window rate limiter       │  └───────────────────────────────┘
└──────────────────┬──────────────────┘                    ▲
                   │ Consume                               │ Row-Level Lock
                   ▼                                       │
┌────────────────────────────────────────────────────────────────────────┐
│                 Async Dispatch & Timeout Workers (BullMQ)              │
│ • Expanding geo-radius search (3km → 6km → 12km)                       │
│ • 2-order route batching (≤1.2km pickup, ≤2.0km detour)                │
│ • Surge-aware prioritization (1.0x–2.5x rolling 5-min grid ratio)      │
│ • Offer creation + 30s delayed timeout cascade                         │
│ • 5s background sweeper evicting riders silent > 60s                   │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Low-Level Design (LLD): Concurrency, Locking & Invariants

### Zero Race Conditions on Offer Acceptance (`POST /api/riders/:id/offers/:offerId/accept`)
Every accept executes inside a strict **ACID PostgreSQL transaction** with:
1. **Deterministic Row Lock Order** (`orders` → `riders` → `dispatch_offers`) via `SELECT ... FOR UPDATE`, eliminating deadlocks.
2. **Atomic Verification** under lock:
   - `offer.rider_id === riderId`
   - `offer.status === 'PENDING'` and `offer.expires_at > NOW()`
   - `order.assigned_rider_id IS NULL` and `order.status === 'READY'`
   - `rider.active_load < rider.capacity`
3. **Atomic Mutations**:
   - Mark accepted offer `ACCEPTED`
   - Supersede any other `PENDING` offers for the order (`SUPERSEDED`)
   - Increment `riders.active_load = active_load + 1`
   - Assign `orders.assigned_rider_id = riderId` (and share `batch_id` on batched orders)
4. **Hard Database-Level Backstops**:
   - `CHECK (active_load >= 0 AND active_load <= capacity)` on `riders`
   - Partial unique index `CREATE UNIQUE INDEX uq_dispatch_offers_order_accepted ON dispatch_offers(order_id) WHERE status = 'ACCEPTED'`
5. Any race loss, expiry, or capacity overflow cleanly returns **`409 Conflict`** in the unified error format.

### Strict Order State Machine
- `PLACED → ACCEPTED`: **Strictly blocked** (`409 PAYMENT_REQUIRED`) unless `payment_status === 'PAID'`.
- `ACCEPTED → READY`: Enqueues async BullMQ dispatch job (HTTP handler **never** dispatches synchronously).
- `READY → PICKED_UP`: Assigned rider only.
- `PICKED_UP → DELIVERED`: Assigned rider only; atomically decrements `riders.active_load`.
- `CANCELLED`: Allowed only from `PLACED`, `ACCEPTED`, or `READY` (releases rider capacity & expires pending offers).

---

## 3. Repository Structure

```text
├── docker-compose.yml        # Postgres 16, Redis 7, Backend API+Worker, Frontend
├── .env.example              # Environment flags documentation
├── backend/
│   ├── src/
│   │   ├── app.ts            # Fastify app + Swagger + JWT + Rate Limiter
│   │   ├── index.ts          # Server, BullMQ worker, offline sweeper bootstrap
│   │   ├── modules/
│   │   │   ├── auth/         # JWT, RBAC, POST /api/eval/actors
│   │   │   ├── orders/       # Idempotency, state machine, CRUD
│   │   │   ├── payments/     # Raw-body HMAC-SHA256 webhook + dedup
│   │   │   ├── locations/    # Redis GEO ingestion + 60s offline sweeper
│   │   │   ├── dispatch/     # BullMQ worker, batching, surge, atomic accept, sim
│   │   │   ├── tracking/     # SSE gateway + Redis Pub/Sub + live ETA
│   │   │   └── support/      # Grounded AI tool-calling + delay classifier
│   │   └── shared/           # Config, DB schema/migrate, Redis, Surge, RateLimit
│   └── tests/
│       └── dispatch-race.test.ts  # Vitest race & contract integration tests (G1)
├── frontend/                 # React 19 + Vite + Tailwind + MapLibre GL Command UI
└── scripts/
    └── simulator.ts          # CLI 100-rider / 200-order city load simulator (G2)
```

---

## 4. Mandatory API Contract Reference

Every error response uses one unified shape:
```json
{
  "error": {
    "code": "STRING_CODE",
    "message": "Human readable message",
    "details": {}
  }
}
```

OpenAPI 3.1 interactive docs: **`GET /docs`** | Raw JSON spec: **`GET /docs/json`**

| Method | Endpoint | Auth | Notes |
| --- | --- | --- | --- |
| `POST` | `/api/eval/actors` | Public (flag) | Gated by `ENABLE_EVAL_HOOKS=true`; seeds online riders in Redis GEO |
| `POST` | `/api/orders` | `customer`/`admin` | Requires `Idempotency-Key` header (`409` on payload mismatch) |
| `GET` | `/api/orders/:id` | Owner / Admin | Full Order JSON + rider snapshot + ETA |
| `POST` | `/api/orders/:id/status` | Role-checked | Strict state machine; `READY` enqueues BullMQ dispatch |
| `POST` | `/api/riders/:id/location` | Matching `rider`/`admin` | Redis `GEOADD`, 60s heartbeat, ETA recalc, Pub/Sub publish |
| `GET` | `/api/riders/:id/offers` | Matching `rider`/`admin` | Exact shape: `{ "offers": [{ "offer_id": "...", "order_id": "..." }] }` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Matching `rider`/`admin` | ACID `SELECT ... FOR UPDATE`; `409` on race/expiry/full |
| `GET` | `/api/orders/:id/track` | Bearer or `?token=` | SSE stream (`text/event-stream`) with 15s heartbeats |
| `POST` | `/api/payments/webhook` | HMAC-SHA256 | Raw-body `X-Signature: t=<unix>,v1=<hex>` using `crypto.timingSafeEqual` |
| `POST` | `/api/support/ask` | `customer`/`admin` | Tool-calling grounded in Postgres/Redis + delay classification |

### SSE Tracking Event Schema (`GET /api/orders/:id/track`)
Connect via `Authorization: Bearer <jwt>` OR `?token=<jwt>` (for browser `EventSource`).
- Immediately emits `event: snapshot` (and unnamed `data:` message for standard listeners)
- Streams `event: update` on every status change, payment update, rider assignment, or GPS ping
- Emits `: heartbeat <ISO>` comment every **15 seconds**

```json
{
  "order_id": "uuid",
  "status": "PICKED_UP",
  "payment_status": "PAID",
  "rider_id": "uuid",
  "rider_location": { "lat": 12.9742, "lng": 77.5981 },
  "eta_seconds": 340,
  "updated_at": "2026-12-22T15:30:00.000Z"
}
```

---

## 5. Key Environment Variables (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql://tomato:tomato@localhost:5432/tomato` | PostgreSQL 16 connection string |
| `REDIS_URL` | `redis://localhost:6379` | Redis 7 connection string |
| `JWT_SECRET` | `tomato_super_secret_jwt_key...` | Signing secret for JWT tokens |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 webhook verification secret |
| `ENABLE_EVAL_HOOKS` | `true` | Enables `POST /api/eval/actors` & exempts `/api/eval/*` from rate limiter |
| `OFFER_TIMEOUT_MS` | `30000` | Offer timeout before automatic cascade (30s default) |
| `RIDER_OFFLINE_MS` | `60000` | Silent duration before sweeper evicts rider from Redis GEO |
| `BATCH_RESTAURANT_RADIUS_KM` | `1.2` | Max pickup proximity for 2-order route batching |
| `BATCH_MAX_DETOUR_KM` | `2.0` | Max combined dropoff detour for 2-order batching |
| `GEMINI_API_KEY` | *(empty)* | Optional Gemini API key for live tool-calling (`gemini-3.5-flash-lite` free tier); falls back cleanly offline |

---

## 6. Quick Start

### Option A: Full Stack with Docker Compose
```bash
cp .env.example .env
docker compose up --build -d
```
- **Frontend Command Center**: http://localhost:5173
- **Backend API**: http://localhost:3000
- **OpenAPI Swagger Docs**: http://localhost:3000/docs

### Option B: Local Development (Postgres + Redis via Docker)
```bash
docker compose up -d postgres redis
npm --prefix backend install
npm --prefix backend run migrate
npm --prefix backend run dev

# In a second terminal:
npm --prefix frontend install
npm --prefix frontend run dev
```

---

## 7. Running Race Integration Tests (G1)
With PostgreSQL and Redis running:
```bash
npm --prefix backend test
```
Tests execute against real Postgres + Redis and verify:
1. **Order Double-Assignment Race** (10 concurrent accepts → strictly 1 wins, 9 return `409`).
2. **Rider Capacity Race** (`capacity=1` and `capacity=2` concurrent accepts → `active_load <= capacity` always holds).
3. **Offer Timeout Cascade** (unaccepted offer expires & auto-reassigns to 2nd nearest rider).
4. **Idempotency, Signed HMAC Webhook Replay, Bad Signature `401`, Unpaid Accept `409`, and AI Support grounding**.
5. **Silent Rider Eviction** from Redis GEO and Postgres `is_online=false`.

---

## 8. Running the 100-Rider / 200-Order City Load Simulator (G2)
From the CLI (or directly from the **Ops Command Center → Control Dock** in the frontend UI):
```bash
API_URL=http://localhost:3000 RIDERS=100 ORDERS=200 npx tsx scripts/simulator.ts
```
Outputs real-time elapsed time, throughput (orders/min), median & p95 dispatch latency, batching rate, blocked 409 race conflicts, and verifies **0 invariant violations**.
