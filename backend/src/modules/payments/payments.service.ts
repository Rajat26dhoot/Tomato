import { createHmac, timingSafeEqual } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../shared/db/client.js';
import { orderEvents, orders, webhookEvents } from '../../shared/db/schema.js';
import { config } from '../../shared/config.js';
import { Errors } from '../../shared/errors.js';
import { publishOrderTrackEvent, recordAuditEvent } from '../../shared/redis/auditStream.js';

const webhookPayloadSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().optional(),
  }),
});

export function computeWebhookSignature(rawBody: Buffer | string, timestampSec?: number): {
  header: string;
  timestamp: number;
  signature: string;
} {
  const t = timestampSec ?? Math.floor(Date.now() / 1000);
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const sig = createHmac('sha256', config.PAYMENT_WEBHOOK_SECRET)
    .update(`${t}.${bodyStr}`)
    .digest('hex');
  return {
    header: `t=${t},v1=${sig}`,
    timestamp: t,
    signature: sig,
  };
}

export function verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): void {
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    throw Errors.unauthorized('Missing X-Signature header', 'INVALID_WEBHOOK_SIGNATURE');
  }

  const parts = signatureHeader.split(',').map((p) => p.trim());
  const timestampPart = parts.find((p) => p.startsWith('t='));
  const v1Part = parts.find((p) => p.startsWith('v1='));

  if (!timestampPart || !v1Part) {
    throw Errors.unauthorized(
      'Malformed X-Signature header. Expected format: t=<unix>,v1=<hex>',
      'INVALID_WEBHOOK_SIGNATURE',
    );
  }

  const timestamp = timestampPart.slice(2);
  const providedSig = v1Part.slice(3);

  if (!/^\d+$/.test(timestamp) || !/^[a-fA-F0-9]{64}$/.test(providedSig)) {
    throw Errors.unauthorized('Invalid timestamp or HMAC digest format', 'INVALID_WEBHOOK_SIGNATURE');
  }

  const timestampNum = Number(timestamp);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(timestampNum) || Math.abs(nowSec - timestampNum) > config.WEBHOOK_TOLERANCE_SECONDS) {
    throw Errors.unauthorized(
      `Webhook timestamp outside ${config.WEBHOOK_TOLERANCE_SECONDS}s tolerance window`,
      'WEBHOOK_TIMESTAMP_EXPIRED',
    );
  }

  const expectedHmac = createHmac('sha256', config.PAYMENT_WEBHOOK_SECRET)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHmac, 'hex');
  const providedBuf = Buffer.from(providedSig, 'hex');

  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    throw Errors.unauthorized('Webhook HMAC-SHA256 signature verification failed', 'INVALID_WEBHOOK_SIGNATURE');
  }
}

export async function processPaymentWebhook(rawBody: Buffer, signatureHeader: string | undefined) {
  try {
    verifyWebhookSignature(rawBody, signatureHeader);
  } catch (err) {
    await recordAuditEvent({
      category: 'PAYMENT',
      event_type: 'WEBHOOK_REJECTED',
      severity: 'warn',
      message: 'Rejected payment webhook with invalid or missing HMAC-SHA256 signature',
    });
    throw err;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw Errors.badRequest('INVALID_JSON', 'Webhook body is not valid JSON');
  }

  const payload = webhookPayloadSchema.parse(parsedJson);

  const outcome = await db.transaction(async (tx) => {
    // Atomic deduplication via ON CONFLICT DO NOTHING on webhook_events.event_id
    const inserted = await tx
      .insert(webhookEvents)
      .values({
        eventId: payload.id,
        eventType: payload.type,
        payload: payload as unknown as Record<string, unknown>,
      })
      .onConflictDoNothing()
      .returning({ eventId: webhookEvents.eventId });

    if (inserted.length === 0) {
      return { duplicate: true, orderUpdated: false, order: null };
    }

    if (payload.type === 'payment.succeeded') {
      const orderLock = await tx.execute(
        sql`SELECT * FROM orders WHERE id = ${payload.data.order_id} FOR UPDATE`,
      );
      if (orderLock.rows.length === 0) {
        return { duplicate: false, orderUpdated: false, order: null, missingOrder: true };
      }

      const row = orderLock.rows[0] as Record<string, unknown>;
      const prevPaymentStatus = row.payment_status as string;

      if (prevPaymentStatus === 'PAID') {
        return { duplicate: false, orderUpdated: false, order: row };
      }

      const [updated] = await tx
        .update(orders)
        .set({
          paymentStatus: 'PAID',
          version: sql`${orders.version} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(orders.id, payload.data.order_id))
        .returning();

      await tx.insert(orderEvents).values({
        orderId: payload.data.order_id,
        fromStatus: updated.status,
        toStatus: updated.status,
        actorId: 'payment_webhook',
        metadata: {
          event: 'PAYMENT_SUCCEEDED',
          webhook_event_id: payload.id,
          amount: payload.data.amount ?? Number(updated.total),
        },
      });

      return {
        duplicate: false,
        orderUpdated: true,
        order: {
          id: updated.id,
          status: updated.status,
          payment_status: updated.paymentStatus,
          eta_seconds: updated.etaSeconds,
          assigned_rider_id: updated.assignedRiderId,
          updated_at: updated.updatedAt.toISOString(),
        },
      };
    }

    return { duplicate: false, orderUpdated: false, order: null };
  });

  if (outcome.duplicate) {
    await recordAuditEvent({
      category: 'PAYMENT',
      event_type: 'WEBHOOK_DUPLICATE_IGNORED',
      severity: 'info',
      order_id: payload.data.order_id,
      message: `Duplicate webhook event ${payload.id} safely ignored (idempotent 200 OK)`,
      metadata: { event_id: payload.id, type: payload.type },
    });
    return { ok: true, duplicate: true, event_id: payload.id };
  }

  if ((outcome as { missingOrder?: boolean }).missingOrder) {
    return { ok: true, duplicate: false, event_id: payload.id, order_found: false };
  }

  if (outcome.orderUpdated && outcome.order) {
    const o = outcome.order as {
      id: string;
      status: string;
      payment_status: string;
      eta_seconds: number | null;
      assigned_rider_id: string | null;
      updated_at: string;
    };

    await recordAuditEvent({
      category: 'PAYMENT',
      event_type: 'PAYMENT_SUCCEEDED',
      severity: 'success',
      order_id: o.id,
      message: `Verified HMAC webhook ${payload.id}: order ${o.id.slice(0, 8)} marked PAID`,
      metadata: { event_id: payload.id, amount: payload.data.amount },
    });

    await publishOrderTrackEvent(o.id, {
      order_id: o.id,
      status: o.status,
      payment_status: 'PAID',
      rider_id: o.assigned_rider_id,
      rider_location: null,
      eta_seconds: o.eta_seconds,
      updated_at: o.updated_at,
    });
  }

  return {
    ok: true,
    duplicate: false,
    event_id: payload.id,
    payment_updated: outcome.orderUpdated,
  };
}
