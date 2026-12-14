-- rides: trips and their append-only history. Money is BIGINT paise. Every trip carries city_id (partitioning by
-- city arrives in stage 5).
CREATE SCHEMA IF NOT EXISTS rides;

CREATE TABLE rides.trips (
  id                UUID        PRIMARY KEY,
  city_id           TEXT        NOT NULL,
  rider_id          UUID        NOT NULL,
  rider_name        TEXT        NOT NULL,
  product           TEXT        NOT NULL CHECK (product IN ('go', 'comfort', 'xl')),
  state             TEXT        NOT NULL CHECK (state IN ('REQUESTED', 'SEARCHING', 'MATCHED', 'ARRIVED', 'ON_TRIP', 'COMPLETED',
                                                          'PAYMENT_FAILED', 'NO_DRIVERS', 'CANCELLED')),
  version           INT         NOT NULL CHECK (version >= 1),
  payment_state     TEXT        NOT NULL CHECK (payment_state IN ('NONE', 'AUTHORISED', 'DECLINED', 'CAPTURED', 'VOIDED', 'ATTENTION')),
  payment_id        TEXT,
  payment_method    TEXT        NOT NULL,
  pickup            JSONB       NOT NULL,
  dropoff           JSONB       NOT NULL,
  quoted_fare       BIGINT      NOT NULL CHECK (quoted_fare > 0),
  quoted_upper      BIGINT      NOT NULL,
  surge10           INT         NOT NULL CHECK (surge10 BETWEEN 10 AND 25),
  quoted_distance_m INT         NOT NULL CHECK (quoted_distance_m >= 0),
  quoted_duration_s INT         NOT NULL CHECK (quoted_duration_s >= 0),
  fare_final        BIGINT,
  driven_m          INT,
  cancel_fee        BIGINT      NOT NULL DEFAULT 0 CHECK (cancel_fee >= 0),
  driver_id         UUID,
  driver_name       TEXT,
  vehicle           JSONB,
  rating            INT         CHECK (rating BETWEEN 1 AND 5),
  close_reason      TEXT,
  idempotency_key   TEXT        NOT NULL,
  requested_at      TIMESTAMPTZ NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL,
  matched_at        TIMESTAMPTZ,
  arrived_at        TIMESTAMPTZ,
  started_at        TIMESTAMPTZ,
  ended_at          TIMESTAMPTZ,
  -- the hold covers the quote; the capture can never exceed the hold
  CHECK (quoted_upper >= quoted_fare),
  CHECK (fare_final IS NULL OR fare_final <= quoted_upper),
  CHECK (cancel_fee <= quoted_upper),
  CHECK (state NOT IN ('MATCHED', 'ARRIVED', 'ON_TRIP', 'COMPLETED') OR driver_id IS NOT NULL),
  UNIQUE (rider_id, idempotency_key)
);
-- one active trip per rider
CREATE UNIQUE INDEX trips_one_active_per_rider ON rides.trips (rider_id) WHERE state IN ('REQUESTED', 'SEARCHING', 'MATCHED', 'ARRIVED', 'ON_TRIP');
-- one active trip per driver (dispatch guarantees it; this is the backstop on the rides side)
CREATE UNIQUE INDEX trips_one_active_per_driver ON rides.trips (driver_id) WHERE state IN ('MATCHED', 'ARRIVED', 'ON_TRIP');
CREATE INDEX trips_rider ON rides.trips (rider_id, requested_at DESC);
CREATE INDEX trips_driver ON rides.trips (driver_id, requested_at DESC);
CREATE INDEX trips_work ON rides.trips (updated_at) WHERE state IN ('REQUESTED', 'SEARCHING') OR payment_state = 'AUTHORISED';

CREATE TABLE rides.trip_events (
  trip_id    UUID        NOT NULL REFERENCES rides.trips (id) ON DELETE CASCADE,
  seq        INT         NOT NULL,
  from_state TEXT,
  to_state   TEXT        NOT NULL,
  at         TIMESTAMPTZ NOT NULL,
  actor      TEXT        NOT NULL CHECK (actor IN ('rider', 'driver', 'system')),
  PRIMARY KEY (trip_id, seq)
);
