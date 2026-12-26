-- Expand migration for Group Orders (additive only; safe while v1.0-core is live).
-- Does NOT drop the old unique index cart_items_cart_dish_uidx(cart_id, dish_id).
-- Run 0004b_contract.sql ONLY after the new code is deployed and smoke-tested.

CREATE TABLE IF NOT EXISTS "group_orders" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "host_user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "restaurant_id" text NOT NULL REFERENCES "restaurants"("id"),
  "token_hash" text NOT NULL UNIQUE,
  "version" integer NOT NULL DEFAULT 1,
  "expires_at" timestamp with time zone NOT NULL,
  "locked_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "checked_out_order_id" uuid REFERENCES "orders"("id"),
  "participant_count_snapshot" integer,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "group_orders_host_user_id_idx" ON "group_orders" ("host_user_id");

CREATE TABLE IF NOT EXISTS "group_participants" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "group_id" uuid NOT NULL REFERENCES "group_orders"("id") ON DELETE CASCADE,
  "display_name" text NOT NULL,
  "diet" "diet" NOT NULL,
  "allergens" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "session_token_hash" text NOT NULL UNIQUE,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "group_participants_group_id_idx" ON "group_participants" ("group_id");

CREATE TABLE IF NOT EXISTS "group_items" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "group_id" uuid NOT NULL REFERENCES "group_orders"("id") ON DELETE CASCADE,
  "participant_id" uuid REFERENCES "group_participants"("id") ON DELETE CASCADE,
  "owner_key" text NOT NULL,
  "dish_id" text NOT NULL REFERENCES "dishes"("id"),
  "quantity" integer NOT NULL CHECK ("quantity" >= 1 AND "quantity" <= 40),
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "group_items_group_id_idx" ON "group_items" ("group_id");
CREATE INDEX IF NOT EXISTS "group_items_participant_id_idx" ON "group_items" ("participant_id");
CREATE UNIQUE INDEX IF NOT EXISTS "group_items_group_owner_dish_uidx" ON "group_items" ("group_id", "owner_key", "dish_id");

ALTER TABLE "cart_items" ADD COLUMN IF NOT EXISTS "owner_key" text NOT NULL DEFAULT 'host';
ALTER TABLE "cart_items" ADD COLUMN IF NOT EXISTS "owner_name" text;
ALTER TABLE "cart_items" ADD COLUMN IF NOT EXISTS "owner_constraints" jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS "cart_items_cart_dish_owner_uidx" ON "cart_items" ("cart_id", "dish_id", "owner_key");

ALTER TABLE "carts" ADD COLUMN IF NOT EXISTS "group_order_id" uuid REFERENCES "group_orders"("id") ON DELETE SET NULL;

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "group_participant_count" integer;
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "owner_key" text NOT NULL DEFAULT 'host';
ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "owner_name" text;
