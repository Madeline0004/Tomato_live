import { newRedis } from '../redis.js';
import { query } from '../db.js';
import { snapshot, eta } from './orders.js';
import { position } from './geo.js';

const streams = new Map(); // order id -> Set of SSE responses on this instance
const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

// One Redis subscriber per instance, not per client. Any instance can serve any customer.
export function startTracking() {
  const sub = newRedis();
  sub.subscribe('order-events');
  sub.on('message', (_channel, raw) => {
    const { orderId, event, data } = JSON.parse(raw);
    for (const res of streams.get(orderId) ?? []) send(res, event, { order_id: orderId, ...data });
  });
}

async function current(orderId) {
  const { rows: [o] } = await query('SELECT * FROM orders WHERE id=$1', [orderId]);
  return snapshot(o);
}

/** ETA for a single location ping. */
export async function liveEta(orderId) {
  const { rows: [o] } = await query(
    'SELECT o.*, r.lat AS r_lat, r.lng AS r_lng FROM orders o JOIN users r ON r.id=o.restaurant_id WHERE o.id=$1', [orderId]);
  if (!o?.rider_id) return null;
  return eta(o, { lat: o.r_lat, lng: o.r_lng }, await position(o.rider_id));
}

export async function stream(req, res, orderId) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (!streams.has(orderId)) streams.set(orderId, new Set());
  streams.get(orderId).add(res);
  let timer;
  res.on('close', () => {
    clearInterval(timer);
    const set = streams.get(orderId);
    set?.delete(res);
    if (set && !set.size) streams.delete(orderId);
  });
  const push = () => current(orderId).then((s) => send(res, 'snapshot', s)).catch((e) => console.error(e.message));
  await push();
  // Periodic snapshot: keeps proxies open and repairs any missed event.
  if (!res.destroyed) timer = setInterval(push, 10000);
}
