import { Queue } from 'bullmq';
import { config } from '../../shared/config.js';
import { createBullRedisConnection } from '../../shared/redis/client.js';
import { logger } from '../../shared/logger.js';

export const DISPATCH_QUEUE_NAME =
  config.NODE_ENV === 'test' ? 'tomato-dispatch-test' : 'tomato-dispatch';

export type DispatchJobData =
  | {
      type: 'dispatch-order';
      orderId: string;
      radiusIndex?: number;
      attemptNo?: number;
      triggeredAt?: number;
    }
  | {
      type: 'offer-timeout';
      offerId: string;
      orderId: string;
      riderId: string;
      attemptNo: number;
      radiusIndex: number;
    };

let dispatchQueueInstance: Queue<DispatchJobData> | null = null;

export function getDispatchQueue(): Queue<DispatchJobData> {
  if (!dispatchQueueInstance) {
    dispatchQueueInstance = new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
      connection: createBullRedisConnection(),
      defaultJobOptions: {
        removeOnComplete: 500,
        removeOnFail: 500,
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 300,
        },
      },
    });
  }
  return dispatchQueueInstance;
}

export async function enqueueDispatchOrder(
  orderId: string,
  options: { radiusIndex?: number; attemptNo?: number; delayMs?: number; priority?: number; triggeredAt?: number } = {},
) {
  const queue = getDispatchQueue();
  const radiusIndex = options.radiusIndex ?? 0;
  const attemptNo = options.attemptNo ?? 1;
  const triggeredAt = options.triggeredAt ?? Date.now();
  const jobId = `dispatch-${orderId}-a${attemptNo}-r${radiusIndex}-${Date.now()}`;

  await queue.add(
    'dispatch-order',
    {
      type: 'dispatch-order',
      orderId,
      radiusIndex,
      attemptNo,
      triggeredAt,
    },
    {
      jobId,
      delay: options.delayMs ?? 0,
      // Lower number = higher priority in BullMQ
      priority: options.priority ?? 10,
    },
  );
}

export async function scheduleOfferTimeout(
  offerId: string,
  orderId: string,
  riderId: string,
  attemptNo: number,
  radiusIndex: number,
  timeoutMs: number,
) {
  const queue = getDispatchQueue();
  const jobId = `timeout-${offerId}`;
  await queue.add(
    'offer-timeout',
    {
      type: 'offer-timeout',
      offerId,
      orderId,
      riderId,
      attemptNo,
      radiusIndex,
    },
    {
      jobId,
      delay: timeoutMs,
      removeOnComplete: true,
    },
  );
}

export async function cancelOfferTimeout(offerId: string) {
  try {
    const queue = getDispatchQueue();
    const job = await queue.getJob(`timeout-${offerId}`);
    if (job) {
      await job.remove();
    }
  } catch (err) {
    logger.debug({ err, offerId }, 'Could not remove timeout job (likely already processed)');
  }
}

export async function closeDispatchQueue(): Promise<void> {
  if (dispatchQueueInstance) {
    await dispatchQueueInstance.close();
    dispatchQueueInstance = null;
  }
}
