import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { config } from './shared/config.js';
import { unifiedErrorHandler, sendError } from './shared/errors.js';
import { slidingWindowRateLimiter } from './shared/redis/rateLimiter.js';
import { pool } from './shared/db/client.js';
import { redis } from './shared/redis/client.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { ordersRoutes } from './modules/orders/orders.routes.js';
import { paymentsRoutes } from './modules/payments/payments.routes.js';
import { locationsRoutes } from './modules/locations/locations.routes.js';
import { dispatchRoutes } from './modules/dispatch/dispatch.routes.js';
import { trackingRoutes } from './modules/tracking/tracking.routes.js';
import { supportRoutes } from './modules/support/support.routes.js';

export async function buildApp(): Promise<FastifyInstance> {
  const fastify = Fastify({
    logger: config.NODE_ENV === 'test' ? false : {
      level: config.LOG_LEVEL,
      transport:
        config.NODE_ENV === 'development'
          ? {
              target: 'pino-pretty',
              options: {
                colorize: true,
                translateTime: 'HH:MM:ss.l',
                ignore: 'pid,hostname',
              },
            }
          : undefined,
    },
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
  });

  await fastify.register(cors, {
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Signature'],
    exposedHeaders: ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset', 'X-Idempotency-Replayed'],
  });

  await fastify.register(jwt, {
    secret: config.JWT_SECRET,
  });

  await fastify.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Tomato Delivery Dispatch API',
        description:
          'High-throughput real-time food delivery dispatch platform handling 50,000 orders/day with ACID offer acceptance, HMAC-SHA256 webhooks, Redis GEO tracking, BullMQ timeout cascades, 2-order route batching, surge-aware scoring, SSE streaming, and grounded AI support.',
        version: '1.0.0',
      },
      servers: [{ url: `http://localhost:${config.PORT}`, description: 'Local API Server' }],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
  });

  await fastify.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });

  // Global unified error handler
  fastify.setErrorHandler(unifiedErrorHandler);

  // Unified 404 format
  fastify.setNotFoundHandler((request, reply) => {
    return sendError(
      reply,
      404,
      'ROUTE_NOT_FOUND',
      `Route ${request.method} ${request.url} not found`,
    );
  });

  // Global Redis sliding-window rate limiter
  fastify.addHook('onRequest', slidingWindowRateLimiter);

  // Health check
  fastify.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Service health check (Postgres + Redis)',
      },
    },
    async (_request, reply) => {
      try {
        await pool.query('SELECT 1');
        const pong = await redis.ping();
        return {
          status: 'ok',
          service: 'tomato-backend',
          postgres: 'up',
          redis: pong === 'PONG' ? 'up' : 'degraded',
          eval_hooks: config.ENABLE_EVAL_HOOKS,
          timestamp: new Date().toISOString(),
        };
      } catch (err) {
        return sendError(reply, 503, 'DEPENDENCY_UNAVAILABLE', 'Database or Redis unavailable', {
          reason: err instanceof Error ? err.message : 'unknown',
        });
      }
    },
  );

  // Register domain modules
  await fastify.register(authRoutes);
  await fastify.register(ordersRoutes);
  await fastify.register(paymentsRoutes);
  await fastify.register(locationsRoutes);
  await fastify.register(dispatchRoutes);
  await fastify.register(trackingRoutes);
  await fastify.register(supportRoutes);

  return fastify;
}
