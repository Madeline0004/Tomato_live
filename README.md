# Tomato Live: order dispatch and live tracking backend

Node.js (Express), PostgreSQL, Redis (GEO, pub/sub, BullMQ). One deployable.

## Run locally
With Docker:

    docker compose up -d db redis
    cp .env.example .env
    npm install
    npm run dev                      # http://localhost:3000/docs

Or everything in containers: `docker compose --profile full up --build`.

## Test
With the server running and `EVAL_ENABLED=true`:

    npm test

The late-accept test waits for a real expiry (30 s). To shorten it, set `OFFER_TTL_SECONDS=8`
for **both** the server and the tests. Do not leave that on your deployment: the brief says 30.

## Deploy (Render)
1. Push to a public GitHub repo.
2. In Render: New > Blueprint > pick the repo (`render.yaml` creates app, Postgres, Redis).
3. Enter `ADMIN_EMAIL`, `ADMIN_PASSWORD` and optionally `ANTHROPIC_API_KEY`.
4. Check `/health` and `/docs`, then run `BASE_URL=https://your-app.onrender.com npm test`.

Free instances sleep when idle, so open `/health` shortly before reviewing.

## Architecture

    HTTP API ──> PostgreSQL (orders, offers, payments: source of truth)
       │ ──────> Redis GEO (rider positions)
       │ ──────> BullMQ queue ──> dispatch worker (never inside the request)
       └ <────── Redis pub/sub ──> SSE gateway ──> customer

| File | What it does |
|---|---|
| `src/routes/api.js` | All endpoints and input validation |
| `src/services/orders.js` | State machine, idempotent create, ETA |
| `src/services/dispatch.js` | Offers, expiry, accept, sweeper (**read this first**) |
| `src/services/geo.js` | Rider locations |
| `src/services/tracking.js` | SSE |
| `src/services/payments.js` | Webhook signature and idempotency |
| `src/services/support.js` | AI support and delay classification |
| `src/schema.sql` | Tables and constraints |

## API

| Endpoint | Who |
|---|---|
| `POST /api/auth/register`, `/login` | public (admin is seeded from env) |
| `POST /api/orders` + `Idempotency-Key` | customer |
| `GET /api/orders/:id` | the order's customer, restaurant, rider, or admin |
| `POST /api/orders/:id/status` `{"status"}` | see rules below |
| `GET /api/orders/:id/track` (SSE, `Bearer` or `?token=`) | customer, admin |
| `POST /api/riders/:id/location` `{"lat","lng"}` | that rider |
| `GET /api/riders/:id/offers` | that rider |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider |
| `POST /api/payments/webhook` | signed |
| `POST /api/support/ask` `{"order_id","question"}` | customer, admin |
| `GET /api/ops/delays` | admin |
| `POST /api/eval/actors` | only if `EVAL_ENABLED=true` |

Create order body: `{"restaurant_id","items":[{"name","quantity","price"}],"delivery_location":{"lat","lng"}}`.
Errors are always `{"error":{"code","message","details?"}}`.

State rules: PLACED → ACCEPTED (restaurant, only after payment) → READY (restaurant) →
PICKED_UP (assigned rider) → DELIVERED (assigned rider). Customer or restaurant can cancel
PLACED/ACCEPTED; only admin can cancel READY; nothing is cancelled after pickup.

## Walkthrough questions

### 1. How do you prevent double assignment?
- Dispatch and accept both lock the order row (`SELECT ... FOR UPDATE`), so they run one at a time per order.
- Dispatch does nothing if the order already has a rider or a pending offer.
- Unique partial indexes allow at most one PENDING and one ACCEPTED offer per order, so the database refuses even buggy code.
- Capacity: a slot is reserved when the offer is **made**, with
  `UPDATE users SET load = load + 1 WHERE id = $1 AND load < capacity`. Two workers on the same rider queue
  on that row and the second re-checks the condition. A CHECK constraint backs it up.
- Lock order is always order, then rider, which avoids deadlocks between these paths.
- The queue may deliver a job twice; all of the above makes that harmless.

### 2. What if a rider accepts after the timeout?
Accept compares `expires_at` with the database clock inside the locked transaction. It does not
depend on the expiry job having run. A late accept marks the offer EXPIRED, frees the slot,
queues a new dispatch and returns `409 OFFER_EXPIRED`. If the order has already moved on, the old
offer is already EXPIRED and the answer is the same. A repeated accept of a won offer returns 200.
Riders who missed an offer are skipped for that order for 120 s.

### 3. How do location writes scale?
- A ping touches only Redis (auth is a stateless JWT): one MULTI with GEOADD, ZADD, SET and SMEMBERS.
  Postgres is read afterwards only for riders carrying an order, to compute the ETA.
- Only the latest position is kept, so memory grows with riders, not pings.
- Estimate (assumed fleet, not measured): 5,000 online riders at one ping per 5 s is 1,000 pings/s,
  well within one Redis instance. 50,000 orders/day averages under 1 order/s.
- Riders silent for 60 s are filtered out at search time and pruned by the sweeper.
- Next steps if needed: split GEO keys by city zone and shard them, run more API instances
  (SSE already fans out through pub/sub), run the worker separately (`RUN_WORKER=false` + `npm run worker`),
  and cache restaurant data to take the ETA reads off Postgres.

## Failure handling
- A lost queue job or a restart: a sweeper every 2 s expires overdue offers and re-queues waiting orders.
- No rider free: the order stays READY and is retried.
- Redis restart: positions return with the next pings. The rider-to-order map is lost, so live
  `location` events stop for orders in progress, but the 10 s `snapshot` events still carry position.

## AI support
The model can only call two read-only tools bound to the caller's order. If there is no API key,
the call fails, it skips the status tool, or it names a different status, a template built from
database facts is returned. `status`, `eta_seconds` and `delay_reason` in the response always come
from code, never from the model. Delay reasons are rule-based so they are reproducible.

## Assumptions and limits
- Payment does not auto-accept; the restaurant accepts, and is blocked until paid.
- Order, location and status request bodies are my design where the brief did not show them.
- Without `delivery_location`, the drop point defaults to the restaurant.
- ETA is straight-line distance at 20 km/h.
- No refunds, no offer decline endpoint, no push of offers (riders poll).
- `?token=` can appear in proxy logs; a short-lived tracking token would be better.
