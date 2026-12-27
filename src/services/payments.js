import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { tx } from '../db.js';
import { config } from '../config.js';
import { fail } from '../errors.js';
import { publish } from './orders.js';

export function verifySignature(header, rawBody) {
  const parts = Object.fromEntries((header || '').split(',').map((p) => p.trim().split('=')));
  const t = Number(parts.t);
  if (!t || !/^[0-9a-f]{64}$/i.test(parts.v1 || '')) fail(401, 'INVALID_SIGNATURE', 'Missing or malformed signature');
  if (Math.abs(Date.now() / 1000 - t) > config.webhookToleranceSec) fail(401, 'STALE_SIGNATURE', 'Timestamp outside tolerance');
  const expected = createHmac('sha256', config.webhookSecret).update(`${parts.t}.`).update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(parts.v1, 'hex'))) fail(401, 'INVALID_SIGNATURE', 'Signature mismatch');
}

const eventSchema = z.object({
  id: z.string().min(1),
  type: z.string(),
  data: z.object({ order_id: z.string().uuid(), amount: z.number().nonnegative() }),
});

export async function handleEvent(body) {
  if (body?.type !== 'payment.succeeded') return { received: true, ignored: true };
  const { id, data } = eventSchema.parse(body);
  const result = await tx(async (c) => {
    const { rows: [order] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [data.order_id]);
    if (!order) fail(404, 'NOT_FOUND', 'Order not found');
    const seen = await c.query('SELECT 1 FROM payment_events WHERE id=$1', [id]);
    if (seen.rowCount) return { received: true, duplicate: true };
    if (Math.round(data.amount * 100) !== Math.round(Number(order.total) * 100)) {
      fail(400, 'AMOUNT_MISMATCH', 'Amount does not match the order total');
    }
    await c.query('INSERT INTO payment_events (id, order_id, amount) VALUES ($1,$2,$3)', [id, order.id, data.amount]);
    // A payment for a cancelled order is recorded (for refunding) but does not revive it.
    await c.query('UPDATE orders SET paid_at = COALESCE(paid_at, now()) WHERE id=$1', [order.id]);
    return { received: true, duplicate: false };
  });
  if (!result.duplicate) await publish(data.order_id, 'payment', { payment_status: 'PAID' });
  return result;
}
