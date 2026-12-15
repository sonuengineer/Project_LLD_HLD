-- Stage 4 (Mirvo Ops): alerts for operators, the order attention flag (courier lost contact after pickup, PLAN
-- S3-25), and indexes for the ops console's "recent trips / orders" reads.

-- One open alert per (kind, subject): raising it again while it is open is a no-op; it is resolved by the system
-- (courier back online, order delivered) or by an operator.
CREATE TABLE platform.alerts (
  id           UUID        PRIMARY KEY,
  kind         TEXT        NOT NULL,
  severity     TEXT        NOT NULL CHECK (severity IN ('critical', 'warning', 'info')),
  subject_kind TEXT        NOT NULL CHECK (subject_kind IN ('order', 'trip')),
  subject_id   TEXT        NOT NULL,
  city_id      TEXT        NOT NULL,
  title        TEXT        NOT NULL,
  detail       TEXT        NOT NULL,
  raised_at    TIMESTAMPTZ NOT NULL,
  resolved_at  TIMESTAMPTZ,
  resolved_by  TEXT
);
CREATE UNIQUE INDEX alerts_one_open ON platform.alerts (kind, subject_id) WHERE resolved_at IS NULL;
CREATE INDEX alerts_recent ON platform.alerts (raised_at DESC);

-- Set while the courier holding the food has lost contact; the order keeps its state (PICKED_UP).
ALTER TABLE food.orders ADD COLUMN attention_since TIMESTAMPTZ;

CREATE INDEX orders_placed ON food.orders (placed_at DESC);
CREATE INDEX trips_requested ON rides.trips (requested_at DESC);
