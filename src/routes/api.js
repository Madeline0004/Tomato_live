import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { query } from '../db.js';
import { auth, sign, assertSelf } from '../auth.js';
import { fail, wrap } from '../errors.js';
import { config } from '../config.js';
import { createOrder, changeStatus, getOrder, orderJson, publish } from '../services/orders.js';
import { acceptOffer } from '../services/dispatch.js';
import { recordPing } from '../services/geo.js';
import { verifySignature, handleEvent } from '../services/payments.js';
import { answer, delayReason } from '../services/support.js';
import { stream, liveEta } from '../services/tracking.js';

export const api = Router();
const uuid = z.string().uuid();
const point = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) });

// ---- auth
const credentials = z.object({ email: z.string().email(), password: z.string().min(8).max(72) });
const registration = credentials.extend({
  role: z.enum(['customer', 'restaurant', 'rider']), // admin cannot self-register
  name: z.string().min(1).max(100),
  location: point.optional(),
  capacity: z.number().int().min(1).max(10).default(1),
}).refine((b) => b.role !== 'restaurant' || b.location, { message: 'location is required', path: ['location'] });

api.post('/auth/register', wrap(async (req, res) => {
  const b = registration.parse(req.body);
  const { rows: [user] } = await query(
    `INSERT INTO users (role,name,email,password_hash,lat,lng,capacity) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (email) DO NOTHING RETURNING id, role`,
    [b.role, b.name, b.email.toLowerCase(), await bcrypt.hash(b.password, 10), b.location?.lat, b.location?.lng, b.capacity]);
  if (!user) fail(409, 'EMAIL_TAKEN', 'Email already registered');
  res.status(201).json({ id: user.id, role: user.role, token: sign(user) });
}));

api.post('/auth/login', wrap(async (req, res) => {
  const b = credentials.parse(req.body);
  const { rows: [user] } = await query('SELECT * FROM users WHERE email=$1', [b.email.toLowerCase()]);
  if (!user || !(await bcrypt.compare(b.password, user.password_hash))) fail(401, 'BAD_CREDENTIALS', 'Wrong email or password');
  res.json({ id: user.id, role: user.role, token: sign(user) });
}));

// ---- orders
const orderBody = z.object({
  restaurant_id: uuid,
  items: z.array(z.object({
    name: z.string().default('item'),
    quantity: z.number().int().positive().default(1),
    price: z.number().nonnegative().default(0),
  })).max(100).default([]),
  total: z.number().nonnegative().max(1e9).optional(),
  delivery_location: point.optional(),
}).refine((b) => b.items.length || b.total !== undefined, { message: 'Provide items or total', path: ['items'] });

api.post('/orders', auth('customer'), wrap(async (req, res) => {
  const key = req.get('Idempotency-Key');
  if (!key || key.length > 200) fail(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (max 200 chars)');
  const { order, replayed } = await createOrder(req.user.id, key, orderBody.parse(req.body));
  if (replayed) res.set('Idempotent-Replayed', 'true');
  res.status(201).json(orderJson(order));
}));

api.get('/orders/:id', auth(), wrap(async (req, res) => {
  res.json(orderJson(await getOrder(req.params.id, req.user)));
}));

const statusBody = z.object({ status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']) });
api.post('/orders/:id/status', auth(), wrap(async (req, res) => {
  const { status } = statusBody.parse(req.body);
  res.json(orderJson(await changeStatus(req.params.id, status, req.user)));
}));

api.get('/orders/:id/track', auth('customer', 'admin'), wrap(async (req, res) => {
  const order = await getOrder(req.params.id, req.user);
  await stream(req, res, order.id);
}));

// ---- riders
api.post('/riders/:id/location', auth('rider', 'admin'), wrap(async (req, res) => {
  assertSelf(req, req.params.id);
  const { lat, lng } = point.parse(req.body);
  const { at, orderIds } = await recordPing(req.params.id, lat, lng);
  res.json({ ok: true, at });
  // Fan out to watching customers after responding.
  for (const orderId of orderIds) {
    liveEta(orderId)
      .then((eta_seconds) => publish(orderId, 'location', { rider_location: { lat, lng, at }, eta_seconds }))
      .catch((e) => console.error('location fan-out failed:', e.message));
  }
}));

api.get('/riders/:id/offers', auth('rider', 'admin'), wrap(async (req, res) => {
  assertSelf(req, req.params.id);
  const { rows } = await query(
    `SELECT id AS offer_id, order_id, expires_at FROM offers
     WHERE rider_id=$1 AND status='PENDING' AND expires_at > now() ORDER BY created_at`, [req.params.id]);
  res.json({ offers: rows });
}));

api.post('/riders/:id/offers/:offerId/accept', auth('rider', 'admin'), wrap(async (req, res) => {
  assertSelf(req, req.params.id);
  res.json(orderJson(await acceptOffer(req.params.id, uuid.parse(req.params.offerId))));
}));

// ---- payments
api.post('/payments/webhook', wrap(async (req, res) => {
  verifySignature(req.get('X-Signature'), req.rawBody ?? Buffer.alloc(0));
  res.json(await handleEvent(req.body));
}));

// ---- AI support and ops
api.post('/support/ask', auth('customer', 'admin'), wrap(async (req, res) => {
  const b = z.object({ order_id: uuid.optional(), question: z.string().min(1).max(500) }).parse(req.body);
  let order;
  if (b.order_id) order = await getOrder(b.order_id, req.user);
  else {
    ({ rows: [order] } = await query('SELECT * FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1', [req.user.id]));
    if (!order) fail(404, 'NOT_FOUND', 'You have no orders');
  }
  res.json(await answer(order, b.question));
}));

api.get('/ops/delays', auth('admin'), wrap(async (_req, res) => {
  const { rows } = await query(
    "SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 200");
  const orders = [];
  for (const o of rows) orders.push({ order_id: o.id, status: o.status, delay_reason: await delayReason(o) });
  res.json({ orders });
}));

// ---- test hook
const actors = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(500).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: point,
  rider_capacity: z.number().int().min(1).max(10).default(1),
});

api.post('/eval/actors', wrap(async (req, res) => {
  if (!config.evalEnabled) fail(404, 'NOT_FOUND', 'Route not found');
  const b = actors.parse(req.body);
  const make = async (role, count) => {
    const out = [];
    for (let i = 0; i < count; i++) {
      const fixed = role === 'restaurant';
      const { rows: [u] } = await query(
        'INSERT INTO users (role,name,lat,lng,capacity) VALUES ($1,$2,$3,$4,$5) RETURNING id, role, capacity',
        [role, `eval-${role}-${i}`, fixed ? b.near.lat : null, fixed ? b.near.lng : null,
          role === 'rider' ? b.rider_capacity : 1]);
      out.push({ id: u.id, token: sign(u), ...(role === 'rider' && { capacity: u.capacity }) });
    }
    return out;
  };
  res.json({
    riders: await make('rider', b.riders),
    restaurants: await make('restaurant', b.restaurants),
    customers: await make('customer', b.customers),
  });
}));
