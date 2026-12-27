import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../shared/db/client.js';
import { riders } from '../../shared/db/schema.js';
import { Errors } from '../../shared/errors.js';
import { authenticate } from '../auth/auth.service.js';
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
      return {
        id: rider.id,
        name: rider.name,
        capacity: rider.capacity,
        active_load: rider.activeLoad,
        is_online: rider.isOnline,
        lat: rider.lastLat,
        lng: rider.lastLng,
        speed_kmh: rider.lastSpeedKmh,
        last_ping_at: rider.lastPingAt?.toISOString() ?? null,
      };
    },
  );
}
