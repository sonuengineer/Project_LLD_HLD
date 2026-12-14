-- dispatch: workers (drivers and couriers), jobs being matched, offers, and the workers' earnings.
-- The conditional UPDATEs in the store are the truth for assignment; the partial unique indexes below make the
-- classic bugs impossible to write even if the code had one: two open offers for a job, two open offers for a
-- worker, two accepted offers for a job, two active jobs for a worker.
CREATE SCHEMA IF NOT EXISTS dispatch;

CREATE TABLE dispatch.workers (
  account_id       UUID        PRIMARY KEY,
  kind             TEXT        NOT NULL CHECK (kind IN ('driver', 'courier')),
  city_id          TEXT        NOT NULL,
  display_name     TEXT        NOT NULL,
  vehicle          JSONB       NOT NULL,
  state            TEXT        NOT NULL CHECK (state IN ('OFFLINE', 'IDLE', 'OFFERED', 'ASSIGNED')),
  version          INT         NOT NULL CHECK (version >= 1),
  current_job_id   UUID,
  current_offer_id UUID,
  cooldown_until   TIMESTAMPTZ NOT NULL DEFAULT 'epoch',
  updated_at       TIMESTAMPTZ NOT NULL,
  CHECK ((state = 'ASSIGNED') = (current_job_id IS NOT NULL)),
  CHECK ((state = 'OFFERED') = (current_offer_id IS NOT NULL))
);
CREATE INDEX workers_state ON dispatch.workers (state);

CREATE TABLE dispatch.jobs (
  id            UUID        PRIMARY KEY, -- the owner's id (trip or order)
  kind          TEXT        NOT NULL CHECK (kind IN ('ride', 'delivery')),
  city_id       TEXT        NOT NULL,
  state         TEXT        NOT NULL CHECK (state IN ('SEARCHING', 'OFFERING', 'ASSIGNED', 'DONE', 'FAILED', 'CANCELLED')),
  version       INT         NOT NULL CHECK (version >= 1),
  pickup        JSONB       NOT NULL,
  dropoff       JSONB       NOT NULL,
  payout        BIGINT      NOT NULL CHECK (payout >= 0),
  title         TEXT        NOT NULL,
  radius_m      INT         NOT NULL CHECK (radius_m > 0),
  not_before    TIMESTAMPTZ NOT NULL,
  give_up_at    TIMESTAMPTZ,
  offer_id      UUID,
  worker_id     UUID,
  excluded      UUID[]      NOT NULL DEFAULT '{}',
  acknowledged  BOOLEAN     NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL,
  CHECK ((state = 'OFFERING') = (offer_id IS NOT NULL)),
  CHECK (state NOT IN ('ASSIGNED', 'DONE') OR worker_id IS NOT NULL)
);
CREATE INDEX jobs_active ON dispatch.jobs (state, created_at) WHERE state IN ('SEARCHING', 'OFFERING', 'ASSIGNED');
-- never two active jobs for one worker
CREATE UNIQUE INDEX jobs_one_assigned_per_worker ON dispatch.jobs (worker_id) WHERE state = 'ASSIGNED';

CREATE TABLE dispatch.offers (
  id          UUID        PRIMARY KEY,
  job_id      UUID        NOT NULL REFERENCES dispatch.jobs (id) ON DELETE CASCADE,
  job_kind    TEXT        NOT NULL,
  city_id     TEXT        NOT NULL,
  worker_id   UUID        NOT NULL,
  state       TEXT        NOT NULL CHECK (state IN ('OFFERED', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'CANCELLED')),
  created_at  TIMESTAMPTZ NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  decided_at  TIMESTAMPTZ
);
CREATE UNIQUE INDEX offers_one_open_per_job ON dispatch.offers (job_id) WHERE state = 'OFFERED';
CREATE UNIQUE INDEX offers_one_open_per_worker ON dispatch.offers (worker_id) WHERE state = 'OFFERED';
CREATE UNIQUE INDEX offers_one_accepted_per_job ON dispatch.offers (job_id) WHERE state = 'ACCEPTED';
CREATE INDEX offers_open_deadline ON dispatch.offers (expires_at) WHERE state = 'OFFERED';

-- Driver / courier earnings: a read model of what each completed job paid out (not a ledger; money lives with the
-- payment provider). One row per job.
CREATE TABLE dispatch.earnings (
  id          UUID        PRIMARY KEY,
  account_id  UUID        NOT NULL,
  city_id     TEXT        NOT NULL,
  owner_kind  TEXT        NOT NULL CHECK (owner_kind IN ('trip', 'order')),
  owner_id    UUID        NOT NULL,
  title       TEXT        NOT NULL,
  amount      BIGINT      NOT NULL CHECK (amount >= 0),
  created_at  TIMESTAMPTZ NOT NULL,
  UNIQUE (owner_kind, owner_id)
);
CREATE INDEX earnings_account ON dispatch.earnings (account_id, created_at DESC);
