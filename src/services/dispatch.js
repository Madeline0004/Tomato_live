import { query, tx } from '../db.js';
import { redis, enqueueDispatch, enqueueExpiry, bestEffort } from '../redis.js';
import { config } from '../config.js';
import { fail } from '../errors.js';
import { nearbyRiders, activeKey, pruneOffline } from './geo.js';
import { publish } from './orders.js';

/** Offer a READY order to the nearest online rider with a free slot. Safe to run in parallel. */
export async function dispatchOrder(orderId) {
  const { rows: [target] } = await query(
    `SELECT u.lat, u.lng FROM orders o JOIN users u ON u.id = o.restaurant_id
     WHERE o.id=$1 AND o.status='READY' AND o.rider_id IS NULL`, [orderId]);
  if (!target) return null;
  const nearby = await nearbyRiders(target.lat, target.lng);
  if (!nearby.length) return null;

  const offer = await tx(async (c) => {
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    if (o.status !== 'READY' || o.rider_id) return null;
    const pending = await c.query("SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'", [orderId]);
    if (pending.rowCount) return null;
    const recent = await c.query(
      'SELECT rider_id FROM offers WHERE order_id=$1 AND expires_at > now() - make_interval(secs => $2)',
      [orderId, config.reofferCooldownSec]);
    const skip = new Set(recent.rows.map((r) => r.rider_id));

    for (const riderId of nearby) {
      if (skip.has(riderId)) continue;
      // Atomic check-and-reserve: concurrent dispatchers queue on the rider row and re-check the condition.
      const reserved = await c.query(
        "UPDATE users SET load = load + 1 WHERE id=$1 AND role='rider' AND load < capacity", [riderId]);
      if (!reserved.rowCount) continue;
      const { rows: [created] } = await c.query(
        `INSERT INTO offers (order_id, rider_id, expires_at)
         VALUES ($1,$2, clock_timestamp() + make_interval(secs => $3)) RETURNING id, rider_id`,
        [orderId, riderId, config.offerTtlSec]);
      return created;
    }
    return null;
  });

  if (offer) await enqueueExpiry(offer.id, config.offerTtlSec * 1000);
  return offer;
}

// Caller must hold the order lock.
async function release(c, offer) {
  const res = await c.query("UPDATE offers SET status='EXPIRED' WHERE id=$1 AND status='PENDING'", [offer.id]);
  if (res.rowCount) await c.query('UPDATE users SET load = load - 1 WHERE id=$1', [offer.rider_id]);
}

export async function expireOffer(offerId) {
  const orderId = await tx(async (c) => {
    const { rows: [found] } = await c.query('SELECT order_id FROM offers WHERE id=$1', [offerId]);
    if (!found) return null;
    await c.query('SELECT 1 FROM orders WHERE id=$1 FOR UPDATE', [found.order_id]);
    const { rows: [offer] } = await c.query(
      "SELECT * FROM offers WHERE id=$1 AND status='PENDING' AND expires_at <= clock_timestamp()", [offerId]);
    if (!offer) return null;
    await release(c, offer);
    return offer.order_id;
  });
  if (orderId) await enqueueDispatch(orderId);
}

export async function acceptOffer(riderId, offerId) {
  const result = await tx(async (c) => {
    const { rows: [found] } = await c.query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId]);
    if (!found) fail(404, 'NOT_FOUND', 'Offer not found');
    const { rows: [order] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [found.order_id]);
    const { rows: [offer] } = await c.query(
      'SELECT *, expires_at <= clock_timestamp() AS late FROM offers WHERE id=$1', [offerId]);

    if (offer.status === 'ACCEPTED') return { order }; // retry of a successful accept
    if (offer.status === 'PENDING' && offer.late) {
      await release(c, offer);
      return { expired: offer.order_id }; // commit the release, then reject
    }
    if (offer.status !== 'PENDING') {
      fail(409, offer.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_CANCELLED', 'This offer is no longer open');
    }
    if (order.status !== 'READY' || order.rider_id) fail(409, 'ORDER_UNAVAILABLE', 'Order is no longer available');

    await c.query("UPDATE offers SET status='ACCEPTED' WHERE id=$1", [offerId]);
    const { rows: [updated] } = await c.query(
      'UPDATE orders SET rider_id=$2, assigned_at=now() WHERE id=$1 RETURNING *', [order.id, riderId]);
    return { order: updated };
  });

  if (result.expired) {
    await bestEffort(enqueueDispatch(result.expired));
    fail(409, 'OFFER_EXPIRED', 'This offer has expired');
  }
  await bestEffort(redis.sadd(activeKey(riderId), result.order.id));
  await publish(result.order.id, 'status', { status: result.order.status, rider_id: riderId });
  return result.order;
}

/** Safety net for lost jobs, restarts and "no rider was free". */
export async function sweep() {
  await pruneOffline();
  const due = await query("SELECT id FROM offers WHERE status='PENDING' AND expires_at <= now() LIMIT 200");
  for (const { id } of due.rows) await expireOffer(id);
  const waiting = await query(
    `SELECT id FROM orders o WHERE status='READY' AND rider_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING')
     ORDER BY ready_at LIMIT 500`);
  for (const { id } of waiting.rows) await enqueueDispatch(id);
}
