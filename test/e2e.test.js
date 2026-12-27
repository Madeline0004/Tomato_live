// Runs against a live server: BASE_URL (default localhost:3000) with EVAL_ENABLED=true.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, { token, body, raw, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: raw ?? (body && JSON.stringify(body)),
  });
  return { status: res.status, body: await res.json() };
}

// Each scenario gets its own spot on the map so leftover riders cannot interfere.
async function world(riders, capacity) {
  const near = { lat: 10 + Math.random() * 40, lng: 60 + Math.random() * 40 };
  const { body } = await call('POST', '/api/eval/actors', { body: { riders, restaurants: 1, customers: 1, near, rider_capacity: capacity } });
  return { near, riders: body.riders, restaurant: body.restaurants[0], customer: body.customers[0] };
}
const ping = (w, r) => call('POST', `/api/riders/${r.id}/location`, { token: r.token, body: w.near });
const create = (w, key = randomUUID()) => call('POST', '/api/orders', {
  token: w.customer.token, headers: { 'Idempotency-Key': key },
  body: { restaurant_id: w.restaurant.id, items: [{ name: 'Paneer roll', quantity: 2, price: 120 }] },
});
const status = (w, id, s, token = w.restaurant.token) => call('POST', `/api/orders/${id}/status`, { token, body: { status: s } });
function pay(order, id = randomUUID(), secret = SECRET) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return call('POST', '/api/payments/webhook', { raw, headers: { 'X-Signature': `t=${t},v1=${v1}` } });
}
async function readyOrder(w) {
  const { body } = await create(w);
  await pay(body);
  await status(w, body.id, 'ACCEPTED');
  await status(w, body.id, 'READY');
  return body;
}
const offers = async (r) => (await call('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers;
async function waitForOffers(rider, count = 1) {
  for (let i = 0; i < 40; i++) {
    const list = await offers(rider);
    if (list.length >= count) return list;
    await sleep(250);
  }
  return offers(rider);
}
const accept = (r, offerId) => call('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, { token: r.token });

test('parallel creates with one key make one order', async () => {
  const w = await world(0, 1);
  const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 10 }, () => create(w, key)));
  assert.ok(results.every((r) => r.status === 201));
  assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
});

test('payment gate, signature, duplicates and state machine', async () => {
  const w = await world(0, 1);
  const { body: order } = await create(w);
  assert.equal((await status(w, order.id, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await pay(order, randomUUID(), 'wrong')).status, 401);
  const eventId = randomUUID();
  const both = await Promise.all([pay(order, eventId), pay(order, eventId)]);
  assert.deepEqual(both.map((r) => r.body.duplicate).sort(), [false, true]);
  assert.equal((await status(w, order.id, 'READY')).status, 409);
  assert.equal((await status(w, order.id, 'ACCEPTED')).status, 200);
});

test('full delivery flow with live tracking and support', async () => {
  const w = await world(1, 1);
  const [rider] = w.riders;
  await ping(w, rider);
  const order = await readyOrder(w);
  const [offer] = await waitForOffers(rider);
  assert.equal((await accept(rider, offer.offer_id)).status, 200);

  const abort = new AbortController();
  const res = await fetch(`${BASE}/api/orders/${order.id}/track`, {
    headers: { authorization: `Bearer ${w.customer.token}` }, signal: abort.signal });
  const reader = res.body.getReader();
  let seen = '';
  const until = async (text) => { while (!seen.includes(text)) seen += new TextDecoder().decode((await reader.read()).value); };
  await until('event: snapshot');
  await ping(w, rider);
  await until('event: location');
  assert.match(seen, /eta_seconds/);
  abort.abort();

  const support = await call('POST', '/api/support/ask', { token: w.customer.token, body: { order_id: order.id, question: 'where is my order?' } });
  assert.equal(support.body.status, 'READY');
  assert.equal((await status(w, order.id, 'PICKED_UP', rider.token)).status, 200);
  assert.equal((await status(w, order.id, 'DELIVERED', rider.token)).body.status, 'DELIVERED');
});

test('parallel dispatch never exceeds capacity', async () => {
  const w = await world(1, 2);
  const [rider] = w.riders;
  await ping(w, rider);
  await Promise.all(Array.from({ length: 6 }, () => readyOrder(w)));
  await waitForOffers(rider, 2);
  await sleep(3000);
  const open = await offers(rider);
  assert.equal(open.length, 2);
  const results = await Promise.all(open.flatMap((o) => [accept(rider, o.offer_id), accept(rider, o.offer_id)]));
  assert.ok(results.every((r) => r.status === 200));
  await sleep(3000);
  assert.equal((await offers(rider)).length, 0);
});

// Waits for a real expiry. Run server and tests with OFFER_TTL_SECONDS=8 to keep it short.
test('late accept is rejected and the order moves to the next rider', async () => {
  const ttl = Number(process.env.OFFER_TTL_SECONDS || 30);
  const w = await world(2, 1);
  await Promise.all(w.riders.map((r) => ping(w, r)));
  await readyOrder(w);
  let first;
  for (let i = 0; i < 40 && !first; i++) {
    for (const r of w.riders) {
      const [o] = await offers(r);
      if (o) first = { rider: r, offer: o };
    }
    await sleep(100);
  }
  await sleep((ttl + 1) * 1000);
  const late = await accept(first.rider, first.offer.offer_id);
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  const other = w.riders.find((r) => r.id !== first.rider.id);
  const [next] = await waitForOffers(other);
  assert.equal((await accept(other, next.offer_id)).status, 200);
});
