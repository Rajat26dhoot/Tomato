import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Errors } from '../../shared/errors.js';
import { authenticate, requireRoles } from '../auth/auth.service.js';
import {
  acceptOfferAtomic,
  declineOffer,
  getActiveOffersForRider,
  getDetailedOffersForRider,
  getOpsSnapshot,
} from './dispatch.service.js';
import { citySimulator } from './simulator.service.js';

export async function dispatchRoutes(fastify: FastifyInstance) {
  // Exact mandatory contract: GET /api/riders/:id/offers
  fastify.get(
    '/api/riders/:id/offers',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Dispatch'],
        summary: 'Get active (PENDING and unexpired) dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
      },
    },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const isMatchingRider = request.user.role === 'rider' && request.user.actorId === id;
      if (!isMatchingRider && request.user.role !== 'admin') {
        throw Errors.forbidden('Only the matching rider or admin can view these offers');
      }
      return getActiveOffersForRider(id);
    },
  );

  // Detailed offers for the interactive Rider App Sandbox
  fastify.get(
    '/api/riders/:id/offers/detailed',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Dispatch'],
        summary: 'Get active offers with rich metadata (UI sandbox)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const isMatchingRider = request.user.role === 'rider' && request.user.actorId === id;
      if (!isMatchingRider && request.user.role !== 'admin') {
        throw Errors.forbidden('Only the matching rider or admin can view these offers');
      }
      return getDetailedOffersForRider(id);
    },
  );

  // Exact mandatory contract: POST /api/riders/:id/offers/:offerId/accept
  fastify.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Dispatch'],
        summary: 'Atomically accept a dispatch offer (ACID SELECT FOR UPDATE)',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id', 'offerId'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            offerId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request) => {
      const { id, offerId } = z
        .object({ id: z.string().uuid(), offerId: z.string().uuid() })
        .parse(request.params);
      const isMatchingRider = request.user.role === 'rider' && request.user.actorId === id;
      if (!isMatchingRider && request.user.role !== 'admin') {
        throw Errors.forbidden('Only the matching rider or admin can accept this offer');
      }
      return acceptOfferAtomic(id, offerId);
    },
  );

  fastify.post(
    '/api/riders/:id/offers/:offerId/decline',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Dispatch'],
        summary: 'Decline an incoming dispatch offer and trigger immediate cascade',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id, offerId } = z
        .object({ id: z.string().uuid(), offerId: z.string().uuid() })
        .parse(request.params);
      const isMatchingRider = request.user.role === 'rider' && request.user.actorId === id;
      if (!isMatchingRider && request.user.role !== 'admin') {
        throw Errors.forbidden('Only the matching rider or admin can decline this offer');
      }
      return declineOffer(id, offerId);
    },
  );

  // Ops Command Center Snapshot & KPIs
  fastify.get(
    '/api/ops/snapshot',
    {
      preHandler: [authenticate, requireRoles('admin')],
      schema: {
        tags: ['Ops Command Center'],
        summary: 'Get real-time city snapshot (KPIs, riders, restaurants, orders, offers, surge, audit logs)',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      return getOpsSnapshot();
    },
  );

  // Embedded City Simulator Controls
  fastify.get(
    '/api/ops/simulator/status',
    {
      preHandler: [authenticate, requireRoles('admin')],
      schema: { tags: ['Simulator'], security: [{ bearerAuth: [] }] },
    },
    async () => citySimulator.getStatus(),
  );

  fastify.post(
    '/api/ops/simulator/start',
    {
      preHandler: [authenticate, requireRoles('admin')],
      schema: {
        tags: ['Simulator'],
        summary: 'Start embedded city load simulator (up to 100 riders / 200 orders)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const schema = z.object({
        riders: z.number().int().min(5).max(100).default(30),
        orders: z.number().int().min(5).max(200).default(50),
        speed: z.number().min(0.5).max(5).default(1.5),
      });
      const body = schema.parse(request.body ?? {});
      return citySimulator.start(fastify, {
        ridersCount: body.riders,
        ordersCount: body.orders,
        speed: body.speed,
      });
    },
  );

  fastify.post(
    '/api/ops/simulator/stop',
    {
      preHandler: [authenticate, requireRoles('admin')],
      schema: { tags: ['Simulator'], security: [{ bearerAuth: [] }] },
    },
    async () => {
      citySimulator.stop();
      return citySimulator.getStatus();
    },
  );

  fastify.post(
    '/api/ops/simulator/speed',
    {
      preHandler: [authenticate, requireRoles('admin')],
      schema: { tags: ['Simulator'], security: [{ bearerAuth: [] }] },
    },
    async (request) => {
      const { speed } = z.object({ speed: z.number().min(0.5).max(5) }).parse(request.body);
      citySimulator.setSpeed(speed);
      return citySimulator.getStatus();
    },
  );

  fastify.post(
    '/api/ops/fault/surge',
    {
      preHandler: [authenticate, requireRoles('admin')],
      schema: {
        tags: ['Simulator'],
        summary: 'Inject a surge spike (2.3x) to visualize surge-aware batching and prioritization',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const body = z
        .object({
          lat: z.number().optional(),
          lng: z.number().optional(),
        })
        .parse(request.body ?? {});
      return citySimulator.injectSurge(
        body.lat !== undefined && body.lng !== undefined ? { lat: body.lat, lng: body.lng } : undefined,
      );
    },
  );

  fastify.post(
    '/api/ops/fault/rider-offline',
    {
      preHandler: [authenticate, requireRoles('admin')],
      schema: {
        tags: ['Simulator'],
        summary: 'Force an active rider offline to observe dispatch self-healing',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      return citySimulator.injectRiderOfflineFault();
    },
  );
}
