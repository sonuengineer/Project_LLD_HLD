-- identity: guest accounts and sessions. Only the SHA-256 of a session token is stored.
CREATE SCHEMA IF NOT EXISTS identity;

CREATE TABLE identity.accounts (
  id            UUID        PRIMARY KEY,
  role          TEXT        NOT NULL CHECK (role IN ('rider', 'driver', 'eater', 'courier', 'restaurant', 'ops')),
  display_name  TEXT        NOT NULL,
  is_guest      BOOLEAN     NOT NULL,
  -- the restaurant a kitchen guest operates; no FK on purpose: identity does not reach into food's schema
  restaurant_id TEXT,
  created_at    TIMESTAMPTZ NOT NULL,
  expires_at    TIMESTAMPTZ,
  CHECK ((role = 'restaurant') = (restaurant_id IS NOT NULL))
);

CREATE TABLE identity.sessions (
  token_hash  TEXT        PRIMARY KEY,
  account_id  UUID        NOT NULL REFERENCES identity.accounts (id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX sessions_expires ON identity.sessions (expires_at);
CREATE INDEX sessions_account ON identity.sessions (account_id);
