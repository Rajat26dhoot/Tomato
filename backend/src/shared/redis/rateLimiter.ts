import type { FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { redis } from './client.js';
import { config } from '../config.js';
import { REDIS_KEYS } from '../geo/constants.js';
import { sendError } from '../errors.js';

interface RateLimitRule {
  limit: number;
  windowSeconds: number;
  bucket: string;
}

function resolveRule(request: FastifyRequest): RateLimitRule | null {
  const url = request.url.split('?')[0];

  // Exempt health, OpenAPI docs, SSE streams, and eval hooks (when enabled)
  if (
    url === '/health' ||
    url.startsWith('/docs') ||
    url === '/api/ops/stream' ||
    url.endsWith('/track')
  ) {
    return null;
  }

  if (config.ENABLE_EVAL_HOOKS && url.startsWith('/api/eval/')) {
    return null;
  }

  // Exempt payment webhooks from user rate limiting (protected by HMAC)
  if (url === '/api/payments/webhook') {
    return { limit: 1000, windowSeconds: 60, bucket: 'webhook' };
  }

  // Generous burst limit for rider location pings (5s pings * 100 riders + tests)
  if (url.startsWith('/api/riders/') && url.endsWith('/location')) {
    return { limit: 2000, windowSeconds: 60, bucket: 'location' };
  }

  // Ops polling & simulator endpoints
  if (url.startsWith('/api/ops/')) {
    return { limit: 600, windowSeconds: 60, bucket: 'ops' };
  }

  // Default API limit (generous for automated tests & high-throughput bursts)
  return { limit: 600, windowSeconds: 60, bucket: 'default' };
}

export async function slidingWindowRateLimiter(request: FastifyRequest, reply: FastifyReply) {
  const rule = resolveRule(request);
  if (!rule) return;

  const user = (request as FastifyRequest & { user?: { sub?: string } }).user;
  const identifier = user?.sub || request.ip || 'anonymous';
  const key = `${REDIS_KEYS.RATE_LIMIT_PREFIX}${rule.bucket}:${identifier}`;

  const now = Date.now();
  const windowMs = rule.windowSeconds * 1000;
  const windowStart = now - windowMs;
  const member = `${now}:${randomUUID().slice(0, 8)}`;

  try {
    const pipeline = redis.pipeline();
    pipeline.zremrangebyscore(key, 0, windowStart);
    pipeline.zadd(key, now, member);
    pipeline.zcard(key);
    pipeline.expire(key, rule.windowSeconds + 1);
    const results = await pipeline.exec();

    const currentCount = Number(results?.[2]?.[1] ?? 1);
    const remaining = Math.max(0, rule.limit - currentCount);
    const resetUnix = Math.ceil((now + windowMs) / 1000);

    reply.header('X-RateLimit-Limit', String(rule.limit));
    reply.header('X-RateLimit-Remaining', String(remaining));
    reply.header('X-RateLimit-Reset', String(resetUnix));

    if (currentCount > rule.limit) {
      reply.header('Retry-After', String(rule.windowSeconds));
      return sendError(
        reply,
        429,
        'RATE_LIMIT_EXCEEDED',
        `Rate limit of ${rule.limit} requests per ${rule.windowSeconds}s exceeded`,
        {
          limit: rule.limit,
          window_seconds: rule.windowSeconds,
          retry_after: rule.windowSeconds,
        },
      );
    }
  } catch {
    // Fail open if Redis hiccups transiently
  }
}
