import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db } from '../../shared/db/client.js';
import { restaurants, riders, users } from '../../shared/db/schema.js';
import { redis } from '../../shared/redis/client.js';
import { config } from '../../shared/config.js';
import { REDIS_KEYS } from '../../shared/geo/constants.js';
import { randomNearbyPoint } from '../../shared/geo/math.js';
import { recordRiderInZone } from '../../shared/redis/surge.js';
import { recordAuditEvent } from '../../shared/redis/auditStream.js';
import { Errors } from '../../shared/errors.js';
import type { JwtPayload, UserRole } from './auth.types.js';

export function buildToken(fastify: FastifyInstance, payload: JwtPayload): string {
  return fastify.jwt.sign(payload, { expiresIn: '24h' });
}

export async function authenticate(request: FastifyRequest, _reply: FastifyReply) {
  try {
    await request.jwtVerify();
  } catch {
    throw Errors.unauthorized('Valid Bearer JWT token required', 'INVALID_TOKEN');
  }
}

export async function authenticateQueryOrHeader(request: FastifyRequest, _reply: FastifyReply) {
  const authHeader = request.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      await request.jwtVerify();
      return;
    } catch {
      throw Errors.unauthorized('Invalid Bearer JWT token', 'INVALID_TOKEN');
    }
  }

  const query = request.query as { token?: string };
  if (query?.token) {
    try {
      const decoded = request.server.jwt.verify<JwtPayload>(query.token);
      request.user = decoded;
      return;
    } catch {
      throw Errors.unauthorized('Invalid query token', 'INVALID_TOKEN');
    }
  }

  throw Errors.unauthorized('JWT token required via Authorization header or ?token= query param', 'MISSING_TOKEN');
}

export function requireRoles(...roles: UserRole[]) {
  return async (request: FastifyRequest, _reply: FastifyReply) => {
    if (!request.user) {
      throw Errors.unauthorized();
    }
    if (!roles.includes(request.user.role)) {
      throw Errors.forbidden(
        `Role '${request.user.role}' is not permitted for this action. Required: ${roles.join(', ')}`,
      );
    }
  };
}

export async function registerUser(
  fastify: FastifyInstance,
  input: {
    email: string;
    password: string;
    role: UserRole;
    name?: string;
    lat?: number;
    lng?: number;
    capacity?: number;
  },
) {
  const existing = await db.select().from(users).where(eq(users.email, input.email.toLowerCase())).limit(1);
  if (existing.length > 0) {
    throw Errors.conflict('EMAIL_EXISTS', 'An account with this email already exists');
  }

  const passwordHash = await bcrypt.hash(input.password, 10);
  const [user] = await db
    .insert(users)
    .values({
      email: input.email.toLowerCase(),
      passwordHash,
      role: input.role,
      name: input.name || input.email.split('@')[0],
    })
    .returning();

  let actorId = user.id;

  if (input.role === 'restaurant') {
    const [restaurant] = await db
      .insert(restaurants)
      .values({
        userId: user.id,
        name: user.name || 'Restaurant',
        lat: input.lat ?? 12.9716,
        lng: input.lng ?? 77.5946,
      })
      .returning();
    actorId = restaurant.id;
  } else if (input.role === 'rider') {
    const [rider] = await db
      .insert(riders)
      .values({
        userId: user.id,
        name: user.name || 'Rider',
        capacity: input.capacity ?? 2,
        activeLoad: 0,
        isOnline: false,
      })
      .returning();
    actorId = rider.id;
  }

  const payload: JwtPayload = {
    sub: user.id,
    role: user.role,
    actorId,
    email: user.email,
    name: user.name,
  };

  return {
    token: buildToken(fastify, payload),
    user: {
      id: actorId,
      user_id: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
    },
  };
}

export async function loginUser(fastify: FastifyInstance, email: string, password: string) {
  const [user] = await db.select().from(users).where(eq(users.email, email.toLowerCase())).limit(1);
  if (!user) {
    throw Errors.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) {
    throw Errors.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  let actorId = user.id;
  if (user.role === 'restaurant') {
    const [rest] = await db.select().from(restaurants).where(eq(restaurants.userId, user.id)).limit(1);
    if (rest) actorId = rest.id;
  } else if (user.role === 'rider') {
    const [rider] = await db.select().from(riders).where(eq(riders.userId, user.id)).limit(1);
    if (rider) actorId = rider.id;
  }

  const payload: JwtPayload = {
    sub: user.id,
    role: user.role,
    actorId,
    email: user.email,
    name: user.name,
  };

  return {
    token: buildToken(fastify, payload),
    user: {
      id: actorId,
      user_id: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
    },
  };
}

export interface EvalActorsInput {
  riders: number;
  restaurants: number;
  customers: number;
  near: { lat: number; lng: number };
  rider_capacity: number;
  spread_km?: number;
}

const RESTAURANT_NAMES = [
  'Spice Route Bistro',
  'Ember Wood Pizza',
  'Tokyo Ramen Bar',
  'Nizam Biryani House',
  'Saffron Kitchen',
  'Burger Forge Co.',
  'Verdant Bowl Lab',
  'Dosa District',
  'Charcoal Tandoor',
  'Midnight Wok',
  'Taco Syndicate',
  'Malabar Coast Curry',
];

const RIDER_FIRST_NAMES = [
  'Aarav', 'Rohan', 'Priya', 'Vikram', 'Neha', 'Kabir', 'Ananya', 'Arjun',
  'Diya', 'Siddharth', 'Meera', 'Karan', 'Ishaan', 'Tanvi', 'Riya', 'Dev',
];

export async function provisionEvalActors(fastify: FastifyInstance, input: EvalActorsInput) {
  const spreadKm = input.spread_km ?? 1.8;
  const runTag = randomUUID().slice(0, 8);
  const now = new Date();
  const nowMs = now.getTime();
  const heartbeatTtlSec = Math.max(5, Math.ceil(config.RIDER_OFFLINE_MS / 1000));
  const dummyHash = '$2a$04$evalHookPasswordHashNotForLoginXXXXXXXXXXXXXXXXXXXXXX';

  const resultRiders: Array<{ id: string; token: string; capacity: number }> = [];
  const resultRestaurants: Array<{ id: string; token: string }> = [];
  const resultCustomers: Array<{ id: string; token: string }> = [];

  const redisPipeline = redis.pipeline();

  // Seed Riders (batch insert for fast 100+ actor provisioning)
  if (input.riders > 0) {
    const riderRadius = input.riders <= 5 ? 0.35 : spreadKm;
    const riderPlans = Array.from({ length: input.riders }, (_, i) => ({
      email: `eval-rider-${runTag}-${i}@tomato.test`,
      name: `${RIDER_FIRST_NAMES[i % RIDER_FIRST_NAMES.length]} #${i + 1}`,
      pt: randomNearbyPoint(input.near, riderRadius),
    }));

    const insertedUsers = await db
      .insert(users)
      .values(riderPlans.map((p) => ({ email: p.email, passwordHash: dummyHash, role: 'rider' as const, name: p.name })))
      .returning();

    const insertedRiders = await db
      .insert(riders)
      .values(
        insertedUsers.map((u, i) => ({
          userId: u.id,
          name: riderPlans[i].name,
          capacity: input.rider_capacity,
          activeLoad: 0,
          isOnline: true,
          lastPingAt: now,
          lastLat: riderPlans[i].pt.lat,
          lastLng: riderPlans[i].pt.lng,
          lastSpeedKmh: 26,
        })),
      )
      .returning();

    for (let i = 0; i < insertedRiders.length; i++) {
      const rider = insertedRiders[i];
      const u = insertedUsers[i];
      const pt = riderPlans[i].pt;

      redisPipeline.geoadd(REDIS_KEYS.RIDERS_GEO, pt.lng, pt.lat, rider.id);
      redisPipeline.set(`${REDIS_KEYS.RIDER_HEARTBEAT_PREFIX}${rider.id}`, String(nowMs), 'EX', heartbeatTtlSec);
      redisPipeline.zadd(REDIS_KEYS.RIDERS_LAST_SEEN, nowMs, rider.id);
      redisPipeline.hset(`${REDIS_KEYS.RIDER_META_PREFIX}${rider.id}`, {
        lat: String(pt.lat),
        lng: String(pt.lng),
        speed_kmh: '26',
        is_online: '1',
        capacity: String(rider.capacity),
        active_load: '0',
        updated_at: now.toISOString(),
      });
      redisPipeline.expire(`${REDIS_KEYS.RIDER_META_PREFIX}${rider.id}`, Math.max(300, heartbeatTtlSec * 3));
      redisPipeline.set(`${REDIS_KEYS.RIDER_PG_SYNC_PREFIX}${rider.id}`, '1', 'EX', config.PG_LOCATION_SYNC_INTERVAL_SEC);

      const token = buildToken(fastify, {
        sub: u.id,
        role: 'rider',
        actorId: rider.id,
        email: u.email,
        name: u.name,
      });

      resultRiders.push({
        id: rider.id,
        token,
        capacity: rider.capacity,
      });
    }

    await redisPipeline.exec();
    for (const r of resultRiders.slice(0, Math.min(resultRiders.length, 100))) {
      await recordRiderInZone(input.near.lat, input.near.lng, r.id);
    }
  }

  // Seed Restaurants (batch insert)
  if (input.restaurants > 0) {
    const restRadius = input.restaurants <= 3 ? 0.25 : spreadKm * 0.85;
    const restPlans = Array.from({ length: input.restaurants }, (_, i) => ({
      email: `eval-rest-${runTag}-${i}@tomato.test`,
      name: `${RESTAURANT_NAMES[i % RESTAURANT_NAMES.length]} ${i + 1}`,
      pt: randomNearbyPoint(input.near, restRadius),
    }));

    const insertedUsers = await db
      .insert(users)
      .values(restPlans.map((p) => ({ email: p.email, passwordHash: dummyHash, role: 'restaurant' as const, name: p.name })))
      .returning();

    const insertedRests = await db
      .insert(restaurants)
      .values(
        insertedUsers.map((u, i) => ({
          userId: u.id,
          name: restPlans[i].name,
          lat: restPlans[i].pt.lat,
          lng: restPlans[i].pt.lng,
        })),
      )
      .returning();

    for (let i = 0; i < insertedRests.length; i++) {
      const restaurant = insertedRests[i];
      const u = insertedUsers[i];
      const token = buildToken(fastify, {
        sub: u.id,
        role: 'restaurant',
        actorId: restaurant.id,
        email: u.email,
        name: u.name,
      });
      resultRestaurants.push({ id: restaurant.id, token });
    }
  }

  // Seed Customers (batch insert)
  if (input.customers > 0) {
    const custPlans = Array.from({ length: input.customers }, (_, i) => ({
      email: `eval-cust-${runTag}-${i}@tomato.test`,
      name: `Customer ${runTag}-${i + 1}`,
    }));

    const insertedUsers = await db
      .insert(users)
      .values(custPlans.map((p) => ({ email: p.email, passwordHash: dummyHash, role: 'customer' as const, name: p.name })))
      .returning();

    for (const user of insertedUsers) {
      const token = buildToken(fastify, {
        sub: user.id,
        role: 'customer',
        actorId: user.id,
        email: user.email,
        name: user.name,
      });
      resultCustomers.push({ id: user.id, token });
    }
  }

  await recordAuditEvent({
    category: 'SYSTEM',
    event_type: 'EVAL_ACTORS_SEEDED',
    severity: 'info',
    message: `Provisioned ${input.riders} riders, ${input.restaurants} restaurants, ${input.customers} customers near (${input.near.lat.toFixed(4)}, ${input.near.lng.toFixed(4)})`,
    metadata: {
      riders: input.riders,
      restaurants: input.restaurants,
      customers: input.customers,
      rider_capacity: input.rider_capacity,
    },
  });

  return {
    riders: resultRiders,
    restaurants: resultRestaurants,
    customers: resultCustomers,
  };
}

export async function ensureAdminToken(fastify: FastifyInstance): Promise<string> {
  const email = 'ops-admin@tomato.local';
  let [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  if (!user) {
    const hash = await bcrypt.hash('tomato-admin-2026', 6);
    [user] = await db
      .insert(users)
      .values({
        email,
        passwordHash: hash,
        role: 'admin',
        name: 'Tomato Ops Command',
      })
      .returning();
  }

  return buildToken(fastify, {
    sub: user.id,
    role: 'admin',
    actorId: user.id,
    email: user.email,
    name: user.name,
  });
}
