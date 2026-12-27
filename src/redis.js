import Redis from 'ioredis';
import { Queue } from 'bullmq';
import { config } from './config.js';

// BullMQ needs maxRetriesPerRequest: null on its blocking connections.
export const newRedis = () => new Redis(config.redisUrl, { maxRetriesPerRequest: null });
export const redis = newRedis();

export const QUEUE = 'dispatch';
export const queue = new Queue(QUEUE, {
  connection: redis,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
});

// jobId de-duplicates repeated requests to dispatch the same order.
export const enqueueDispatch = (orderId) => queue.add('dispatch', { orderId }, { jobId: `dispatch-${orderId}` });
export const enqueueExpiry = (offerId, delay) => queue.add('expire', { offerId }, { delay, jobId: `expire-${offerId}` });

// After a commit, queue/publish failures must not turn a successful request into a 500.
// The worker's sweeper recovers any lost job.
export const bestEffort = (promise) => promise.catch((e) => console.error('redis side effect failed:', e.message));
