import { createHash } from 'node:crypto';
import { query, tx } from '../db.js';
import { redis, enqueueDispatch, bestEffort } from '../redis.js';
import { fail } from '../errors.js';
import { activeKey, position, km } from './geo.js';
import { config } from '../config.js';

export const orderJson = (o) => ({
  id: o.id,
  status: o.status,
  total: Number(o.total),
  customer_id: o.customer_id,
  restaurant_id: o.restaurant_id,
  rider_id: o.rider_id,
  payment_status: o.paid_at ? 'PAID' : 'PENDING',
  items: o.items,
  delivery_location: o.drop_lat == null ? null : { lat: o.drop_lat, lng: o.drop_lng },
  created_at: o.created_at,
});

export const publish = (orderId, event, data) =>
  bestEffort(redis.publish('order-events', JSON.stringify({ orderId, event, data })));

export async function getOrder(id, user) {
  const { rows: [o] } = await query('SELECT * FROM orders WHERE id = $1', [id]);
  if (!o) fail(404, 'NOT_FOUND', 'Order not found');
  const owner = { customer: o.customer_id, restaurant: o.restaurant_id, rider: o.rider_id };
  if (user.role !== 'admin' && owner[user.role] !== user.id) fail(403, 'FORBIDDEN', 'Not your order');
  return o;
}

export async function createOrder(customerId, key, body) {
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return tx(async (c) => {
    // A concurrent request with the same key blocks here until the first one commits.
    const claim = await c.query(
      'INSERT INTO idempotency_keys (customer_id, key, request_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [customerId, key, hash]);
    if (!claim.rowCount) {
      const { rows: [prev] } = await c.query(
        'SELECT k.request_hash, o.* FROM idempotency_keys k JOIN orders o ON o.id = k.order_id WHERE k.customer_id=$1 AND k.key=$2',
        [customerId, key]);
      if (prev.request_hash !== hash) fail(422, 'IDEMPOTENCY_KEY_REUSED', 'This key was used with a different body');
      return { order: prev, replayed: true };
    }
    const { rows: [rest] } = await c.query("SELECT lat, lng FROM users WHERE id=$1 AND role='restaurant'", [body.restaurant_id]);
    if (!rest) fail(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    const total = body.total ?? body.items.reduce((sum, i) => sum + i.price * i.quantity, 0);
    const drop = body.delivery_location ?? rest;
    const { rows: [order] } = await c.query(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, drop_lat, drop_lng)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [customerId, body.restaurant_id, JSON.stringify(body.items), total.toFixed(2), drop.lat, drop.lng]);
    await c.query('UPDATE idempotency_keys SET order_id=$3 WHERE customer_id=$1 AND key=$2', [customerId, key, order.id]);
    return { order, replayed: false };
  });
}

// from -> to -> roles allowed (admin may do any listed transition)
const TRANSITIONS = {
  PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  ACCEPTED: { READY: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: [] }, // only admin can cancel cooked food
  PICKED_UP: { DELIVERED: ['rider'] },
  DELIVERED: {},
  CANCELLED: {},
};
const STAMP = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at' };

export async function changeStatus(orderId, next, user) {
  const { order, freedRider } = await tx(async (c) => {
    // Lock order first, rider second: the same lock order everywhere, so no deadlocks.
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    if (!o) fail(404, 'NOT_FOUND', 'Order not found');
    const owner = { customer: o.customer_id, restaurant: o.restaurant_id, rider: o.rider_id };
    if (user.role !== 'admin' && owner[user.role] !== user.id) fail(403, 'FORBIDDEN', 'Not your order');
    const allowed = TRANSITIONS[o.status][next];
    if (!allowed) fail(409, 'ILLEGAL_TRANSITION', `Cannot go from ${o.status} to ${next}`);
    if (user.role !== 'admin' && !allowed.includes(user.role)) fail(403, 'FORBIDDEN', `A ${user.role} cannot set ${next}`);
    if (next === 'ACCEPTED' && !o.paid_at) fail(409, 'PAYMENT_REQUIRED', 'Payment has not succeeded yet');
    if (next === 'PICKED_UP' && !o.rider_id) fail(409, 'NO_RIDER', 'No rider assigned');

    const { rows: [updated] } = await c.query(
      `UPDATE orders SET status=$2, ${STAMP[next]}=now() WHERE id=$1 RETURNING *`, [orderId, next]);

    let freed = null;
    if (next === 'CANCELLED') {
      const { rows } = await c.query(
        "UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='PENDING' RETURNING rider_id", [orderId]);
      for (const r of rows) await c.query('UPDATE users SET load = load - 1 WHERE id=$1', [r.rider_id]);
    }
    if ((next === 'CANCELLED' || next === 'DELIVERED') && o.rider_id) {
      await c.query('UPDATE users SET load = load - 1 WHERE id=$1', [o.rider_id]);
      freed = o.rider_id;
    }
    return { order: updated, freedRider: freed };
  });

  if (freedRider) await bestEffort(redis.srem(activeKey(freedRider), orderId));
  if (next === 'READY') await bestEffort(enqueueDispatch(orderId));
  await publish(orderId, 'status', { status: order.status });
  return order;
}

export function eta(o, restaurant, rider) {
  if (!rider || o.drop_lat == null || restaurant?.lat == null) return null;
  const drop = { lat: o.drop_lat, lng: o.drop_lng };
  const distance = o.status === 'PICKED_UP' ? km(rider, drop) : km(rider, restaurant) + km(restaurant, drop);
  return Math.round((distance / config.riderSpeedKmh) * 3600);
}

/** Current state for tracking and support: status, rider position, ETA. */
export async function snapshot(o) {
  const { rows: [rest] } = await query('SELECT lat, lng FROM users WHERE id=$1', [o.restaurant_id]);
  const rider = o.rider_id && !['DELIVERED', 'CANCELLED'].includes(o.status) ? await position(o.rider_id) : null;
  return {
    order_id: o.id,
    status: o.status,
    rider_id: o.rider_id,
    rider_location: rider,
    eta_seconds: eta(o, rest, rider),
  };
}
