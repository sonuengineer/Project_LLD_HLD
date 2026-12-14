-- food: the courier is now a real dispatched worker (stage 2), not a generated name.
ALTER TABLE food.orders ADD COLUMN courier_id UUID;
ALTER TABLE food.orders ADD CONSTRAINT orders_courier_named CHECK (courier_id IS NULL OR courier_name IS NOT NULL);
CREATE INDEX orders_courier ON food.orders (courier_id, placed_at DESC) WHERE courier_id IS NOT NULL;
-- the workflow also looks at accepted orders (to make sure each has a delivery job)
DROP INDEX food.orders_work;
CREATE INDEX orders_work ON food.orders (updated_at)
  WHERE state IN ('PLACED', 'AUTHORISED', 'ACCEPTED', 'PREPARING', 'READY', 'PICKED_UP') OR payment_state = 'AUTHORISED';
