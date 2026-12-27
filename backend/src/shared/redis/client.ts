import { Redis } from 'ioredis';
import { config } from '../config.js';
import { logger } from '../logger.js';

function createRedisClient(name: string, maxRetriesPerRequest: number | null = 3): Redis {
  const client = new Redis(config.REDIS_URL, {
    maxRetriesPerRequest,
    enableReadyCheck: true,
    retryStrategy(times) {
      return Math.min(times * 100, 2000);
    },
  });

  client.on('error', (err) => {
    if (config.NODE_ENV !== 'test') {
      logger.error({ err, client: name }, 'Redis error');
    }
  });

  return client;
}

export const redis = createRedisClient('main', 3);

/**
 * BullMQ requires maxRetriesPerRequest: null on its Redis connections.
 */
export function createBullRedisConnection(): Redis {
  return createRedisClient('bullmq', null);
}

/**
 * Dedicated subscriber factory for SSE connections / Pub/Sub fan-out.
 */
export function createSubscriberClient(): Redis {
  return createRedisClient('subscriber', null);
}

export async function closeRedis(): Promise<void> {
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}
