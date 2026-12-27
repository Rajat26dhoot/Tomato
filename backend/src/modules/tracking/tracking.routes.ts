import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../shared/db/client.js';
import { orders, riders } from '../../shared/db/schema.js';
import { createSubscriberClient, redis } from '../../shared/redis/client.js';
import { REDIS_KEYS } from '../../shared/geo/constants.js';
import { Errors } from '../../shared/errors.js';
import { authenticateQueryOrHeader, requireRoles } from '../auth/auth.service.js';

export async function trackingRoutes(fastify: FastifyInstance) {
  // Exact mandatory contract: GET /api/orders/:id/track (SSE)
  fastify.get(
    '/api/orders/:id/track',
    {
      preHandler: [authenticateQueryOrHeader],
      schema: {
        tags: ['Tracking (SSE)'],
        summary: 'Live Server-Sent Events tracking stream for an order',
        description:
          'Auth via Authorization: Bearer <token> or ?token=<jwt>. Emits initial snapshot, Redis Pub/Sub updates, and 15s keep-alive heartbeats.',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
        querystring: {
          type: 'object',
          properties: { token: { type: 'string', description: 'Optional JWT when Authorization header is omitted' } },
        },
      },
    },
    async (request, reply) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);

      const [order] = await db.select().from(orders).where(eq(orders.id, id)).limit(1);
      if (!order) {
        throw Errors.notFound('Order', id);
      }

      const user = request.user;
      const isAllowed =
        user.role === 'admin' ||
        (user.role === 'customer' && order.customerId === user.sub) ||
        (user.role === 'restaurant' && order.restaurantId === user.actorId) ||
        (user.role === 'rider' && order.assignedRiderId === user.actorId);

      if (!isAllowed) {
        throw Errors.forbidden('You do not have permission to track this order');
      }

      let riderLocation: { lat: number; lng: number } | null = null;
      let liveEtaSeconds = order.etaSeconds;
      if (order.assignedRiderId) {
        const [meta, liveRaw] = await Promise.all([
          redis.hgetall(`${REDIS_KEYS.RIDER_META_PREFIX}${order.assignedRiderId}`),
          redis.get(`${REDIS_KEYS.ORDER_LIVE_PREFIX}${order.id}`),
        ]);
        if (meta.lat && meta.lng) {
          riderLocation = { lat: Number(meta.lat), lng: Number(meta.lng) };
        } else {
          const [r] = await db
            .select({ lastLat: riders.lastLat, lastLng: riders.lastLng })
            .from(riders)
            .where(eq(riders.id, order.assignedRiderId))
            .limit(1);
          if (r?.lastLat != null && r?.lastLng != null) {
            riderLocation = { lat: r.lastLat, lng: r.lastLng };
          }
        }
        if (liveRaw) {
          try {
            const parsed = JSON.parse(liveRaw) as { eta_seconds?: number };
            if (typeof parsed.eta_seconds === 'number') liveEtaSeconds = parsed.eta_seconds;
          } catch {
            // ignore
          }
        }
      }

      const initialSnapshot = {
        order_id: order.id,
        status: order.status,
        payment_status: order.paymentStatus,
        rider_id: order.assignedRiderId,
        rider_location: riderLocation,
        pickup_location: { lat: order.pickupLat, lng: order.pickupLng },
        dropoff_location: { lat: order.dropoffLat, lng: order.dropoffLng },
        batch_id: order.batchId,
        eta_seconds: liveEtaSeconds,
        updated_at: order.updatedAt.toISOString(),
      };

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': request.headers.origin || '*',
        'Access-Control-Allow-Credentials': 'true',
      });
      raw.flushHeaders?.();

      const writeEvent = (eventName: string, data: unknown) => {
        if (raw.writableEnded) return;
        raw.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      // Send initial snapshot immediately
      writeEvent('snapshot', initialSnapshot);
      // Also emit unnamed message event for simple EventSource.onmessage listeners
      if (!raw.writableEnded) {
        raw.write(`data: ${JSON.stringify(initialSnapshot)}\n\n`);
      }

      const sub = createSubscriberClient();
      const channel = `${REDIS_KEYS.ORDER_TRACK_CHANNEL_PREFIX}${id}`;

      const cleanup = () => {
        clearInterval(keepAlive);
        sub.unsubscribe(channel).catch(() => {});
        sub.quit().catch(() => sub.disconnect());
        if (!raw.writableEnded) {
          raw.end();
        }
      };

      sub.on('message', (ch, message) => {
        if (ch !== channel || raw.writableEnded) return;
        try {
          const parsed = JSON.parse(message);
          writeEvent('update', parsed);
          if (!raw.writableEnded) {
            raw.write(`data: ${message}\n\n`);
          }
        } catch {
          // ignore malformed payload
        }
      });

      await sub.subscribe(channel);

      // 15s keep-alive heartbeat
      const keepAlive = setInterval(() => {
        if (raw.writableEnded) {
          cleanup();
          return;
        }
        raw.write(`: heartbeat ${new Date().toISOString()}\n\n`);
      }, 15_000);

      request.raw.on('close', cleanup);
      request.raw.on('error', cleanup);
    },
  );

  // Ops Command Center live multiplexed SSE stream (audit events, rider pings, offer vectors)
  fastify.get(
    '/api/ops/stream',
    {
      preHandler: [authenticateQueryOrHeader, requireRoles('admin')],
      schema: {
        tags: ['Ops Command Center'],
        summary: 'Real-time SSE stream of ops audit logs, rider locations, and dispatch events',
      },
    },
    async (request, reply) => {
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': request.headers.origin || '*',
        'Access-Control-Allow-Credentials': 'true',
      });
      raw.flushHeaders?.();

      raw.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: new Date().toISOString() })}\n\n`);

      const sub = createSubscriberClient();
      const channel = REDIS_KEYS.OPS_EVENTS_CHANNEL;

      const cleanup = () => {
        clearInterval(keepAlive);
        sub.unsubscribe(channel).catch(() => {});
        sub.quit().catch(() => sub.disconnect());
        if (!raw.writableEnded) raw.end();
      };

      sub.on('message', (ch, message) => {
        if (ch !== channel || raw.writableEnded) return;
        raw.write(`data: ${message}\n\n`);
      });

      await sub.subscribe(channel);

      const keepAlive = setInterval(() => {
        if (raw.writableEnded) {
          cleanup();
          return;
        }
        raw.write(`: heartbeat ${new Date().toISOString()}\n\n`);
      }, 15_000);

      request.raw.on('close', cleanup);
      request.raw.on('error', cleanup);
    },
  );
}
