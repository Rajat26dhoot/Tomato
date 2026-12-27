import {
  pgTable,
  uuid,
  text,
  integer,
  boolean,
  doublePrecision,
  numeric,
  timestamp,
  jsonb,
  primaryKey,
  check,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  role: text('role').$type<'customer' | 'restaurant' | 'rider' | 'admin'>().notNull(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  name: text('name').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const restaurants = pgTable(
  'restaurants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    lat: doublePrecision('lat').notNull(),
    lng: doublePrecision('lng').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_restaurants_user_id').on(table.userId)],
);

export const riders = pgTable(
  'riders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull().default('Rider'),
    capacity: integer('capacity').notNull().default(2),
    activeLoad: integer('active_load').notNull().default(0),
    isOnline: boolean('is_online').notNull().default(false),
    lastPingAt: timestamp('last_ping_at', { withTimezone: true }),
    lastLat: doublePrecision('last_lat'),
    lastLng: doublePrecision('last_lng'),
    lastSpeedKmh: doublePrecision('last_speed_kmh').default(26),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_riders_user_id').on(table.userId),
    index('idx_riders_online').on(table.isOnline),
    check('chk_riders_active_load_bounds', sql`${table.activeLoad} >= 0 AND ${table.activeLoad} <= ${table.capacity}`),
    check('chk_riders_capacity_positive', sql`${table.capacity} >= 1`),
  ],
);

export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
export type PaymentStatus = 'PENDING' | 'PAID';
export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'DECLINED' | 'SUPERSEDED';

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => users.id),
    restaurantId: uuid('restaurant_id')
      .notNull()
      .references(() => restaurants.id),
    assignedRiderId: uuid('assigned_rider_id').references(() => riders.id),
    status: text('status').$type<OrderStatus>().notNull().default('PLACED'),
    paymentStatus: text('payment_status').$type<PaymentStatus>().notNull().default('PENDING'),
    total: numeric('total', { precision: 12, scale: 2 }).notNull(),
    items: jsonb('items').$type<Array<{ name: string; qty: number; price: number }>>().notNull().default([]),
    pickupLat: doublePrecision('pickup_lat').notNull(),
    pickupLng: doublePrecision('pickup_lng').notNull(),
    dropoffLat: doublePrecision('dropoff_lat').notNull(),
    dropoffLng: doublePrecision('dropoff_lng').notNull(),
    batchId: uuid('batch_id'),
    etaSeconds: integer('eta_seconds'),
    surgeMultiplier: numeric('surge_multiplier', { precision: 4, scale: 2 }).notNull().default('1.00'),
    version: integer('version').notNull().default(1),
    readyAt: timestamp('ready_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_orders_status').on(table.status),
    index('idx_orders_customer_id').on(table.customerId),
    index('idx_orders_restaurant_id').on(table.restaurantId),
    index('idx_orders_assigned_rider_id').on(table.assignedRiderId),
    index('idx_orders_batch_id').on(table.batchId),
    index('idx_orders_created_at').on(table.createdAt),
  ],
);

export const orderEvents = pgTable(
  'order_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    actorId: text('actor_id').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_order_events_order_id').on(table.orderId, table.createdAt)],
);

export const dispatchOffers = pgTable(
  'dispatch_offers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    riderId: uuid('rider_id')
      .notNull()
      .references(() => riders.id, { onDelete: 'cascade' }),
    status: text('status').$type<OfferStatus>().notNull().default('PENDING'),
    attemptNo: integer('attempt_no').notNull().default(1),
    radiusKm: doublePrecision('radius_km').notNull().default(3),
    distanceKm: doublePrecision('distance_km'),
    batchCandidate: boolean('batch_candidate').notNull().default(false),
    batchId: uuid('batch_id'),
    score: doublePrecision('score'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_dispatch_offers_order_id').on(table.orderId),
    index('idx_dispatch_offers_rider_status').on(table.riderId, table.status),
    index('idx_dispatch_offers_expires_at').on(table.expiresAt),
    uniqueIndex('uq_dispatch_offers_order_accepted')
      .on(table.orderId)
      .where(sql`${table.status} = 'ACCEPTED'`),
  ],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    actorId: text('actor_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBody: jsonb('response_body').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.actorId, table.idempotencyKey] })],
);

export const webhookEvents = pgTable('webhook_events', {
  eventId: text('event_id').primaryKey(),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
});

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    category: text('category').notNull(),
    eventType: text('event_type').notNull(),
    severity: text('severity').$type<'info' | 'warn' | 'error' | 'success'>().notNull().default('info'),
    orderId: uuid('order_id'),
    riderId: uuid('rider_id'),
    message: text('message').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_audit_logs_created_at').on(table.createdAt)],
);
