import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../shared/db/client.js';
import { riders } from '../../shared/db/schema.js';
import { Errors } from '../../shared/errors.js';
import { authenticate } from '../auth/auth.service.js';
import { redis } from '../../shared/redis/client.js';
import { REDIS_KEYS } from '../../shared/geo/constants.js';
import { ingestRiderLocation } from './locations.service.js';

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  speed_kmh: z.number().min(0).max(150).optional(),
});

export async function locationsRoutes(fastify: FastifyInstance) {
  fastify.post(
    '/api/riders/:id/location',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Locations'],
        summary: 'Ingest rider GPS ping into Redis GEO + heartbeat TTL + ETA recalculation',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
        body: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', minimum: -90, maximum: 90 },
            lng: { type: 'number', minimum: -180, maximum: 180 },
            speed_kmh: { type: 'number', minimum: 0, maximum: 150 },
          },
        },
      },
    },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const isMatchingRider = request.user.role === 'rider' && request.user.actorId === id;
      if (!isMatchingRider && request.user.role !== 'admin') {
        throw Errors.forbidden('Only the matching rider or an admin can update this location');
      }

      const body = locationSchema.parse(request.body);
      return ingestRiderLocation(id, body);
    },
  );

  fastify.get(
    '/api/riders/:id',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Locations'],
        summary: 'Get rider profile and live status',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const [rider] = await db.select().from(riders).where(eq(riders.id, id)).limit(1);
      if (!rider) throw Errors.notFound('Rider', id);
      const meta = await redis.hgetall(`${REDIS_KEYS.RIDER_META_PREFIX}${id}`);
      return {
        id: rider.id,
        name: rider.name,
        capacity: rider.capacity,
        active_load: rider.activeLoad,
        is_online: meta.is_online ? meta.is_online === '1' : rider.isOnline,
        lat: meta.lat ? Number(meta.lat) : rider.lastLat,
        lng: meta.lng ? Number(meta.lng) : rider.lastLng,
        speed_kmh: meta.speed_kmh ? Number(meta.speed_kmh) : rider.lastSpeedKmh,
        last_ping_at: meta.updated_at || (rider.lastPingAt?.toISOString() ?? null),
      };
    },
  );
}
