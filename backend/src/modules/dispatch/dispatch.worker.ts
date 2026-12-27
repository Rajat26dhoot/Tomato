import { Worker, type Job } from 'bullmq';
import { createBullRedisConnection } from '../../shared/redis/client.js';
import { logger } from '../../shared/logger.js';
import { DISPATCH_QUEUE_NAME, type DispatchJobData } from './dispatch.queue.js';
import { processDispatchOrder, processOfferTimeout } from './dispatch.service.js';

let workerInstance: Worker<DispatchJobData> | null = null;

export function startDispatchWorker(): Worker<DispatchJobData> {
  if (workerInstance) return workerInstance;

  workerInstance = new Worker<DispatchJobData>(
    DISPATCH_QUEUE_NAME,
    async (job: Job<DispatchJobData>) => {
      const data = job.data;
      if (data.type === 'dispatch-order') {
        return processDispatchOrder(
          data.orderId,
          data.radiusIndex ?? 0,
          data.attemptNo ?? 1,
          data.triggeredAt ?? Date.now(),
        );
      }
      if (data.type === 'offer-timeout') {
        return processOfferTimeout(
          data.offerId,
          data.orderId,
          data.riderId,
          data.attemptNo,
          data.radiusIndex,
        );
      }
      return { status: 'UNKNOWN_JOB_TYPE' };
    },
    {
      connection: createBullRedisConnection(),
      concurrency: 16,
    },
  );

  workerInstance.on('failed', (job, err) => {
    logger.warn({ err, jobId: job?.id, name: job?.name }, 'Dispatch worker job failed');
  });

  workerInstance.on('error', (err) => {
    logger.error({ err }, 'Dispatch worker error');
  });

  logger.info({ queue: DISPATCH_QUEUE_NAME, concurrency: 16 }, 'Started BullMQ dispatch worker');
  return workerInstance;
}

export async function stopDispatchWorker(): Promise<void> {
  if (workerInstance) {
    await workerInstance.close();
    workerInstance = null;
  }
}
