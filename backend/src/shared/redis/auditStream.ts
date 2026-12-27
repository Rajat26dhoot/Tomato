import { db } from '../db/client.js';
import { auditLogs } from '../db/schema.js';
import { redis } from './client.js';
import { REDIS_KEYS } from '../geo/constants.js';
import { logger } from '../logger.js';

export type AuditCategory =
  | 'ORDER'
  | 'PAYMENT'
  | 'DISPATCH'
  | 'RACE_GUARD'
  | 'LOCATION'
  | 'SWEEPER'
  | 'SUPPORT'
  | 'SIMULATOR'
  | 'SURGE'
  | 'SYSTEM';

export type AuditSeverity = 'info' | 'warn' | 'error' | 'success';

export interface AuditEventPayload {
  id?: string;
  category: AuditCategory;
  event_type: string;
  severity: AuditSeverity;
  order_id?: string | null;
  rider_id?: string | null;
  message: string;
  metadata?: Record<string, unknown>;
  created_at?: string;
}

export async function recordAuditEvent(event: AuditEventPayload, persist = true): Promise<void> {
  const timestamp = event.created_at ?? new Date().toISOString();
  const payload = {
    category: event.category,
    event_type: event.event_type,
    severity: event.severity,
    order_id: event.order_id ?? null,
    rider_id: event.rider_id ?? null,
    message: event.message,
    metadata: event.metadata ?? {},
    created_at: timestamp,
  };

  try {
    if (persist) {
      const [inserted] = await db
        .insert(auditLogs)
        .values({
          category: payload.category,
          eventType: payload.event_type,
          severity: payload.severity,
          orderId: payload.order_id,
          riderId: payload.rider_id,
          message: payload.message,
          metadata: payload.metadata,
        })
        .returning({ id: auditLogs.id });
      if (inserted) {
        (payload as AuditEventPayload).id = inserted.id;
      }
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to persist audit event');
  }

  try {
    await redis.publish(
      REDIS_KEYS.OPS_EVENTS_CHANNEL,
      JSON.stringify({ type: 'audit', data: payload }),
    );
  } catch {
    // Non-fatal
  }
}

export async function publishOrderTrackEvent(
  orderId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    const msg = JSON.stringify(payload);
    await redis.publish(`${REDIS_KEYS.ORDER_TRACK_CHANNEL_PREFIX}${orderId}`, msg);
    await redis.publish(
      REDIS_KEYS.OPS_EVENTS_CHANNEL,
      JSON.stringify({ type: 'order_track', data: payload }),
    );
  } catch (err) {
    logger.warn({ err, orderId }, 'Failed to publish order tracking event');
  }
}

export async function recordDispatchLatencyMs(latencyMs: number): Promise<void> {
  try {
    const pipeline = redis.pipeline();
    pipeline.lpush(REDIS_KEYS.METRICS_DISPATCH_LATENCIES, String(Math.round(latencyMs)));
    pipeline.ltrim(REDIS_KEYS.METRICS_DISPATCH_LATENCIES, 0, 499);
    await pipeline.exec();
  } catch {
    // Non-fatal
  }
}

export async function incrementMetric(key: string): Promise<void> {
  try {
    await redis.incr(key);
  } catch {
    // Non-fatal
  }
}
