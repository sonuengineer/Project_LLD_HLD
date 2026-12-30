-- Notification retention (S6-13): the worker's hourly pass deletes in-app notifications older than a week, in
-- bounded batches, oldest first. This index finds them without walking the whole table.
CREATE INDEX inbox_created ON notifications.inbox (created_at);
