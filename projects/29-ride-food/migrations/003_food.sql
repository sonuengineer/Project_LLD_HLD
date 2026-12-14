-- food: restaurants, menus, orders. Money is BIGINT minor units. Every hot table carries city_id (LIST partitioning
-- by city arrives in stage 5).
CREATE SCHEMA IF NOT EXISTS food;

CREATE TABLE food.restaurants (
  id                   TEXT             PRIMARY KEY,
  city_id              TEXT             NOT NULL,
  name                 TEXT             NOT NULL,
  cuisines             TEXT[]           NOT NULL,
  lat                  DOUBLE PRECISION NOT NULL,
  lng                  DOUBLE PRECISION NOT NULL,
  is_open              BOOLEAN          NOT NULL DEFAULT true,
  prep_minutes_default INT              NOT NULL CHECK (prep_minutes_default BETWEEN 5 AND 60),
  rating10             INT              NOT NULL CHECK (rating10 BETWEEN 10 AND 50),
  rating_count         INT              NOT NULL CHECK (rating_count >= 0),
  image_key            TEXT             NOT NULL,
  tagline              TEXT             NOT NULL,
  is_sandbox           BOOLEAN          NOT NULL DEFAULT false,
  owner_account_id     UUID
);
CREATE INDEX restaurants_city ON food.restaurants (city_id);

CREATE TABLE food.menu_sections (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES food.restaurants (id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  sort          INT  NOT NULL
);
CREATE INDEX menu_sections_restaurant ON food.menu_sections (restaurant_id);

CREATE TABLE food.menu_items (
  id            TEXT    PRIMARY KEY,
  restaurant_id TEXT    NOT NULL REFERENCES food.restaurants (id) ON DELETE CASCADE,
  section_id    TEXT    NOT NULL REFERENCES food.menu_sections (id) ON DELETE CASCADE,
  name          TEXT    NOT NULL,
  description   TEXT    NOT NULL,
  price         BIGINT  NOT NULL CHECK (price >= 0),
  is_available  BOOLEAN NOT NULL DEFAULT true,
  image_key     TEXT    NOT NULL,
  tags          TEXT[]  NOT NULL DEFAULT '{}',
  sort          INT     NOT NULL,
  version       INT     NOT NULL DEFAULT 1
);
CREATE INDEX menu_items_restaurant ON food.menu_items (restaurant_id);

CREATE TABLE food.option_groups (
  id          TEXT PRIMARY KEY,
  item_id     TEXT NOT NULL REFERENCES food.menu_items (id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  min_choices INT  NOT NULL CHECK (min_choices >= 0),
  max_choices INT  NOT NULL,
  sort        INT  NOT NULL,
  CHECK (max_choices >= min_choices AND max_choices >= 1)
);
CREATE INDEX option_groups_item ON food.option_groups (item_id);

CREATE TABLE food.option_choices (
  id          TEXT   PRIMARY KEY,
  group_id    TEXT   NOT NULL REFERENCES food.option_groups (id) ON DELETE CASCADE,
  name        TEXT   NOT NULL,
  price_delta BIGINT NOT NULL CHECK (price_delta >= 0),
  sort        INT    NOT NULL
);
CREATE INDEX option_choices_group ON food.option_choices (group_id);

CREATE TABLE food.orders (
  id              UUID        PRIMARY KEY,
  city_id         TEXT        NOT NULL,
  eater_id        UUID        NOT NULL,
  restaurant_id   TEXT        NOT NULL REFERENCES food.restaurants (id),
  restaurant_name TEXT        NOT NULL,
  state           TEXT        NOT NULL CHECK (state IN ('PLACED', 'AUTHORISED', 'PAYMENT_FAILED', 'ACCEPTED', 'PREPARING',
                                                         'READY', 'PICKED_UP', 'DELIVERED', 'REJECTED', 'CANCELLED')),
  version         INT         NOT NULL CHECK (version >= 1),
  payment_state   TEXT        NOT NULL CHECK (payment_state IN ('NONE', 'AUTHORISED', 'DECLINED', 'CAPTURED', 'VOIDED', 'ATTENTION')),
  payment_id      TEXT,
  payment_method  TEXT        NOT NULL,
  items_json      JSONB       NOT NULL, -- the priced snapshot: what the eater agreed to pay for
  subtotal        BIGINT      NOT NULL CHECK (subtotal >= 0),
  delivery_fee    BIGINT      NOT NULL CHECK (delivery_fee >= 0),
  busy_fee        BIGINT      NOT NULL CHECK (busy_fee >= 0),
  total           BIGINT      NOT NULL,
  currency        TEXT        NOT NULL,
  dropoff         JSONB       NOT NULL,
  prep_minutes    INT,
  courier_name    TEXT,
  close_reason    TEXT,
  idempotency_key TEXT        NOT NULL,
  placed_at       TIMESTAMPTZ NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL,
  ready_by        TIMESTAMPTZ,
  delivered_at    TIMESTAMPTZ,
  CHECK (total = subtotal + delivery_fee + busy_fee),
  -- the last line of defence for idempotency: one order per (eater, key) whatever happens to the key store
  UNIQUE (eater_id, idempotency_key)
);
CREATE INDEX orders_eater ON food.orders (eater_id, placed_at DESC);
CREATE INDEX orders_restaurant ON food.orders (restaurant_id, placed_at DESC);
CREATE INDEX orders_work ON food.orders (updated_at)
  WHERE state IN ('PLACED', 'AUTHORISED', 'READY', 'PICKED_UP') OR payment_state = 'AUTHORISED';

CREATE TABLE food.order_events (
  order_id   UUID        NOT NULL REFERENCES food.orders (id) ON DELETE CASCADE,
  seq        INT         NOT NULL,
  from_state TEXT,
  to_state   TEXT        NOT NULL,
  at         TIMESTAMPTZ NOT NULL,
  actor      TEXT        NOT NULL CHECK (actor IN ('eater', 'kitchen', 'system', 'courier')),
  PRIMARY KEY (order_id, seq)
);
