-- Stage 3: the in-app inbox. One row per (recipient, notification); the unique dedupe key (21-notification's
-- "<notificationId>:<channel>") makes a redelivered or replayed event harmless.
CREATE SCHEMA IF NOT EXISTS notifications;

CREATE TABLE notifications.inbox (
  id         UUID        PRIMARY KEY,
  seq        BIGSERIAL   NOT NULL UNIQUE,
  recipient  TEXT        NOT NULL,
  dedupe_key TEXT        NOT NULL,
  type_id    TEXT        NOT NULL,
  title      TEXT,
  body       TEXT        NOT NULL,
  link       TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  read_at    TIMESTAMPTZ,
  UNIQUE (recipient, dedupe_key)
);
CREATE INDEX inbox_recipient ON notifications.inbox (recipient, seq DESC);
CREATE INDEX inbox_unread ON notifications.inbox (recipient) WHERE read_at IS NULL;
