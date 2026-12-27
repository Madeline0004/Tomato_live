CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,
  lng           double precision,
  capacity      int NOT NULL DEFAULT 1 CHECK (capacity > 0),
  -- reserved slots: active orders + pending offers
  load          int NOT NULL DEFAULT 0,
  CONSTRAINT rider_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id   uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES users(id),
  rider_id      uuid REFERENCES users(id),
  status        text NOT NULL DEFAULT 'PLACED'
                CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  items         jsonb NOT NULL DEFAULT '[]',
  total         numeric(12,2) NOT NULL CHECK (total >= 0),
  drop_lat      double precision,
  drop_lng      double precision,
  paid_at       timestamptz,
  delay_reason  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  accepted_at   timestamptz,
  ready_at      timestamptz,
  assigned_at   timestamptz,
  picked_up_at  timestamptz,
  delivered_at  timestamptz,
  cancelled_at  timestamptz
);
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE IF NOT EXISTS idempotency_keys (
  customer_id  uuid NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  order_id     uuid,
  PRIMARY KEY (customer_id, key)
);

CREATE TABLE IF NOT EXISTS offers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders(id),
  rider_id   uuid NOT NULL REFERENCES users(id),
  status     text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
-- The database itself refuses a second live offer or a second winner for an order.
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS one_accepted_offer ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_by_rider ON offers (rider_id, status);

CREATE TABLE IF NOT EXISTS payment_events (
  id          text PRIMARY KEY,
  order_id    uuid NOT NULL,
  amount      numeric(12,2) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
