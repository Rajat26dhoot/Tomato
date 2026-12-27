import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Errors } from '../../shared/errors.js';
import { authenticate, requireRoles } from '../auth/auth.service.js';
import {
  createOrderIdempotent,
  getOrderById,
  getOrderTimeline,
  listOrders,
  transitionOrderStatus,
} from './orders.service.js';

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z
    .array(
      z.object({
        name: z.string().min(1),
        qty: z.number().int().positive(),
        price: z.number().nonnegative(),
      }),
    )
    .optional(),
  total: z.number().positive().optional(),
  dropoff_location: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
  dropoff_lat: z.number().min(-90).max(90).optional(),
  dropoff_lng: z.number().min(-180).max(180).optional(),
  pickup_location: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
});

const statusTransitionSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
});

export async function ordersRoutes(fastify: FastifyInstance) {
  fastify.post(
    '/api/orders',
    {
      preHandler: [authenticate, requireRoles('customer', 'admin')],
      schema: {
        tags: ['Orders'],
        summary: 'Create an order (requires Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        headers: {
          type: 'object',
          properties: {
            'idempotency-key': { type: 'string', description: 'Unique idempotency key per order' },
          },
        },
        body: {
          type: 'object',
          required: ['restaurant_id'],
          properties: {
            restaurant_id: { type: 'string', format: 'uuid' },
            total: { type: 'number', exclusiveMinimum: 0 },
            items: {
              type: 'array',
              items: {
                type: 'object',
                required: ['name', 'qty', 'price'],
                properties: {
                  name: { type: 'string' },
                  qty: { type: 'integer', minimum: 1 },
                  price: { type: 'number', minimum: 0 },
                },
              },
            },
            dropoff_location: {
              type: 'object',
              properties: { lat: { type: 'number' }, lng: { type: 'number' } },
            },
            pickup_location: {
              type: 'object',
              properties: { lat: { type: 'number' }, lng: { type: 'number' } },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const idempotencyKey = request.headers['idempotency-key'];
      if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
        throw Errors.badRequest(
          'MISSING_IDEMPOTENCY_KEY',
          'Idempotency-Key header is required for order creation',
        );
      }

      const body = createOrderSchema.parse(request.body);
      const result = await createOrderIdempotent(request.user, idempotencyKey.trim(), body);

      if (result.replayed) {
        reply.header('X-Idempotency-Replayed', 'true');
      }
      return reply.status(result.statusCode).send(result.body);
    },
  );

  fastify.get(
    '/api/orders',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'List orders (for dashboards and sandboxes)',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const query = request.query as { limit?: string; status?: string };
      const limit = Math.min(200, Math.max(1, Number(query.limit ?? 50)));
      const status = query.status as
        | 'PLACED'
        | 'ACCEPTED'
        | 'READY'
        | 'PICKED_UP'
        | 'DELIVERED'
        | 'CANCELLED'
        | undefined;
      const orders = await listOrders(limit, status, request.user);
      return { orders };
    },
  );

  fastify.get(
    '/api/orders/:id',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Get order details by ID',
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
      return getOrderById(id, request.user);
    },
  );

  fastify.post(
    '/api/orders/:id/status',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Transition order status through the strict state machine',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', format: 'uuid' } },
        },
        body: {
          type: 'object',
          required: ['status'],
          properties: {
            status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] },
          },
        },
      },
    },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const body = statusTransitionSchema.parse(request.body);
      return transitionOrderStatus(id, body.status, request.user);
    },
  );

  fastify.get(
    '/api/orders/:id/timeline',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Get full audit timeline for an order',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const timeline = await getOrderTimeline(id);
      return { order_id: id, timeline };
    },
  );
}
