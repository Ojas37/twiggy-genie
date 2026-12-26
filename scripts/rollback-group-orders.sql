-- Rollback script to return the database from 0004a + 0004b to v1.0-core compatibility.
-- WARNING: removes non-host friend lines from active carts (orders/order_items remain intact).

BEGIN;

DELETE FROM "cart_items" WHERE "owner_key" <> 'host';

UPDATE "carts"
SET "group_order_id" = NULL
WHERE "group_order_id" IS NOT NULL;

UPDATE "carts" c
SET "restaurant_id" = NULL,
    "session_allergens" = '[]'::jsonb,
    "max_total" = NULL
WHERE NOT EXISTS (
  SELECT 1 FROM "cart_items" ci WHERE ci."cart_id" = c."id"
);

CREATE UNIQUE INDEX IF NOT EXISTS "cart_items_cart_dish_uidx"
  ON "cart_items" ("cart_id", "dish_id");

COMMIT;
