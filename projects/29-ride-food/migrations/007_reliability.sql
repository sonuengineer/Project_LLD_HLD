-- Stage 3 reliability: transactional outbox, consumer inbox (dedupe), DLQ audit, payment sagas, settings; payment
-- states gain PENDING (outcome unknown, being resolved) and REFUNDED; orders gain the NO_COURIER close.

-- Events written in the same transaction as the change. A relay copies unpublished rows to Redis Streams
-- (SELECT ... FOR UPDATE SKIP LOCKED, so two relays never send the same batch) and marks them published.
CREATE TABLE platform.outbox (
  seq          BIGSERIAL   PRIMARY KEY,
  event_id     UUID        NOT NULL UNIQUE,
  stream       TEXT        NOT NULL,
  city_id      TEXT        NOT NULL,
  aggregate    TEXT        NOT NULL CHECK (aggregate IN ('order', 'trip', 'menu')),
  aggregate_id TEXT        NOT NULL,
  type         TEXT        NOT NULL,
  payload      JSONB       NOT NULL,
  traceparent  TEXT,
  created_at   TIMESTAMPTZ NOT NULL,
  published_at TIMESTAMPTZ
);
CREATE INDEX outbox_unpublished ON platform.outbox (seq) WHERE published_at IS NULL;
CREATE INDEX outbox_published ON platform.outbox (published_at) WHERE published_at IS NOT NULL;
CREATE INDEX outbox_created ON platform.outbox (created_at);

-- Wakes the relay right after a commit (the relay still polls, so a lost notification only delays an event).
CREATE FUNCTION platform.outbox_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('mirvo_outbox', '');
  RETURN NULL;
END $$;
CREATE TRIGGER outbox_notify AFTER INSERT ON platform.outbox FOR EACH STATEMENT EXECUTE FUNCTION platform.outbox_notify();

-- Events a consumer group has fully handled: a redelivery (crash before XACK, reclaim, replay) is skipped.
CREATE TABLE platform.inbox (
  consumer     TEXT        NOT NULL,
  event_id     UUID        NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (consumer, event_id)
);
CREATE INDEX inbox_processed ON platform.inbox (processed_at);

-- Every message moved to a dead-letter stream, and what ops did with it.
CREATE TABLE platform.dlq_audit (
  id             UUID        PRIMARY KEY,
  stream         TEXT        NOT NULL,
  consumer_group TEXT        NOT NULL,
  entry_id       TEXT        NOT NULL,
  dlq_stream     TEXT        NOT NULL,
  dlq_entry_id   TEXT        NOT NULL,
  event_id       TEXT,
  type           TEXT,
  aggregate_id   TEXT,
  error          TEXT        NOT NULL,
  deliveries     INT         NOT NULL,
  fields         JSONB       NOT NULL,
  moved_at       TIMESTAMPTZ NOT NULL,
  replayed_at    TIMESTAMPTZ,
  replayed_by    TEXT,
  discarded_at   TIMESTAMPTZ,
  discarded_by   TEXT,
  CHECK (replayed_at IS NULL OR discarded_at IS NULL)
);
CREATE INDEX dlq_audit_open ON platform.dlq_audit (moved_at DESC) WHERE replayed_at IS NULL AND discarded_at IS NULL;

-- One payment saga per order / trip.
CREATE TABLE platform.sagas (
  id            TEXT        PRIMARY KEY,
  kind          TEXT        NOT NULL CHECK (kind IN ('food_order', 'ride_payment')),
  owner_id      TEXT        NOT NULL,
  state         TEXT        NOT NULL CHECK (state IN ('RUNNING', 'COMPENSATING', 'DONE', 'FAILED', 'ATTENTION')),
  step          TEXT        NOT NULL CHECK (step IN ('authorise', 'resolve', 'capture', 'void', 'refund', 'done')),
  attempts      INT         NOT NULL CHECK (attempts >= 0),
  round         INT         NOT NULL CHECK (round >= 1),
  next_run_at   TIMESTAMPTZ,
  last_error    TEXT,
  unknown_since TIMESTAMPTZ,
  refund_amount BIGINT      CHECK (refund_amount IS NULL OR refund_amount > 0),
  version       INT         NOT NULL CHECK (version >= 1),
  created_at    TIMESTAMPTZ NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL,
  UNIQUE (kind, owner_id)
);
CREATE INDEX sagas_due ON platform.sagas (kind, next_run_at) WHERE state IN ('RUNNING', 'COMPENSATING') AND next_run_at IS NOT NULL;
CREATE INDEX sagas_state ON platform.sagas (state, updated_at DESC);

-- Small process-wide settings (the 09-payments merchant key created on first start).
CREATE TABLE platform.settings (
  key        TEXT        PRIMARY KEY,
  value      TEXT        NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Payment states: PENDING and REFUNDED.
ALTER TABLE food.orders DROP CONSTRAINT orders_payment_state_check;
ALTER TABLE food.orders ADD CONSTRAINT orders_payment_state_check
  CHECK (payment_state IN ('NONE', 'PENDING', 'AUTHORISED', 'DECLINED', 'CAPTURED', 'VOIDED', 'REFUNDED', 'ATTENTION'));
ALTER TABLE rides.trips DROP CONSTRAINT trips_payment_state_check;
ALTER TABLE rides.trips ADD CONSTRAINT trips_payment_state_check
  CHECK (payment_state IN ('NONE', 'PENDING', 'AUTHORISED', 'DECLINED', 'CAPTURED', 'VOIDED', 'REFUNDED', 'ATTENTION'));

DROP INDEX food.orders_work;
CREATE INDEX orders_work ON food.orders (updated_at)
  WHERE state IN ('PLACED', 'AUTHORISED', 'ACCEPTED', 'PREPARING', 'READY', 'PICKED_UP') OR payment_state IN ('AUTHORISED', 'PENDING');
DROP INDEX rides.trips_work;
CREATE INDEX trips_work ON rides.trips (updated_at) WHERE state IN ('REQUESTED', 'SEARCHING') OR payment_state IN ('AUTHORISED', 'PENDING');
