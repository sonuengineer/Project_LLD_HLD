-- platform: cross-cutting tables owned by the gateway layer.
CREATE SCHEMA IF NOT EXISTS platform;

-- Idempotency-Key store (09-payments semantics: replay, 422 on a different body, 409 while in progress).
-- claim_token identifies which request holds an IN_PROGRESS claim, so a stale claim can be retaken safely.
CREATE TABLE platform.idempotency_keys (
  account_id      UUID        NOT NULL,
  key             TEXT        NOT NULL,
  request_hash    TEXT        NOT NULL,
  state           TEXT        NOT NULL CHECK (state IN ('IN_PROGRESS', 'DONE')),
  claim_token     TEXT        NOT NULL,
  claimed_at      TIMESTAMPTZ NOT NULL,
  response_status INT,
  response_body   JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, key),
  CHECK (state = 'IN_PROGRESS' OR response_status IS NOT NULL)
);
CREATE INDEX idempotency_keys_created ON platform.idempotency_keys (created_at);
