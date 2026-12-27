import { pathToFileURL } from 'node:url';
import { Worker } from 'bullmq';
import { newRedis, QUEUE } from './redis.js';
import { dispatchOrder, expireOffer, sweep } from './services/dispatch.js';
import { migrate } from './db.js';

export function startWorker() {
  const worker = new Worker(
    QUEUE,
    (job) => (job.name === 'dispatch' ? dispatchOrder(job.data.orderId) : expireOffer(job.data.offerId)),
    { connection: newRedis(), concurrency: 20 });
  worker.on('failed', (job, err) => console.error(`job ${job?.name} failed:`, err.message));
  setInterval(() => sweep().catch((e) => console.error('sweep failed:', e.message)), 2000);
  return worker;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await migrate();
  startWorker();
  console.log('dispatch worker running');
}
