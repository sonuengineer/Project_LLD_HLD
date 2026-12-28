-- Guest retention (PLAN 7.3, S6-10): the worker's hourly pass deletes guest accounts a day after they expired, in
-- bounded batches. This partial index finds them without scanning the table.
CREATE INDEX accounts_guest_expires ON identity.accounts (expires_at) WHERE is_guest;
