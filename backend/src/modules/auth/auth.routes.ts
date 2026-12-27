import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../../shared/config.js';
import { Errors } from '../../shared/errors.js';
import {
  authenticate,
  ensureAdminToken,
  loginUser,
  provisionEvalActors,
  registerUser,
} from './auth.service.js';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']).default('customer'),
  name: z.string().min(1).max(120).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(5).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(1000).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
  spread_km: z.number().positive().max(20).optional(),
});

export async function authRoutes(fastify: FastifyInstance) {
  fastify.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Register a new user account',
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email' },
            password: { type: 'string', minLength: 6 },
            role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'], default: 'customer' },
            name: { type: 'string' },
            lat: { type: 'number' },
            lng: { type: 'number' },
            capacity: { type: 'integer', minimum: 1, maximum: 20 },
          },
        },
      },
    },
    async (request, reply) => {
      const body = registerSchema.parse(request.body);
      const res = await registerUser(fastify, body);
      return reply.status(201).send(res);
    },
  );

  fastify.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Authenticate and receive a JWT token',
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email' },
            password: { type: 'string' },
          },
        },
      },
    },
    async (request) => {
      const body = loginSchema.parse(request.body);
      return loginUser(fastify, body.email, body.password);
    },
  );

  fastify.get(
    '/api/auth/me',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Auth'],
        summary: 'Get current authenticated user',
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      return {
        user: request.user,
      };
    },
  );

  fastify.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Eval Hooks'],
        summary: 'Provision test actors (riders, restaurants, customers) with signed JWTs',
        description: 'Enabled when ENABLE_EVAL_HOOKS=true. Seeds riders online in Redis GEO with fresh heartbeat.',
        body: {
          type: 'object',
          required: ['near'],
          properties: {
            riders: { type: 'integer', minimum: 0, maximum: 500, default: 0 },
            restaurants: { type: 'integer', minimum: 0, maximum: 200, default: 0 },
            customers: { type: 'integer', minimum: 0, maximum: 1000, default: 0 },
            near: {
              type: 'object',
              required: ['lat', 'lng'],
              properties: {
                lat: { type: 'number' },
                lng: { type: 'number' },
              },
            },
            rider_capacity: { type: 'integer', minimum: 1, maximum: 20, default: 2 },
            spread_km: { type: 'number' },
          },
        },
      },
    },
    async (request) => {
      if (!config.ENABLE_EVAL_HOOKS) {
        throw Errors.forbidden('Eval hooks are disabled in this environment', 'EVAL_HOOKS_DISABLED');
      }
      const body = evalActorsSchema.parse(request.body);
      return provisionEvalActors(fastify, body);
    },
  );

  fastify.post(
    '/api/eval/admin-token',
    {
      schema: {
        tags: ['Eval Hooks'],
        summary: 'Get an admin JWT token for the Ops Command UI (only when ENABLE_EVAL_HOOKS=true)',
      },
    },
    async () => {
      if (!config.ENABLE_EVAL_HOOKS) {
        throw Errors.forbidden('Eval hooks are disabled', 'EVAL_HOOKS_DISABLED');
      }
      const token = await ensureAdminToken(fastify);
      return { token };
    },
  );
}
