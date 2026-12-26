-- Contract migration for Group Orders.
-- Run ONLY immediately after the new group-orders code is deployed and /api/health + normal order are verified.
-- Allows two participants (or host + friend) with different constraints to order the same dish_id.

DROP INDEX IF EXISTS "cart_items_cart_dish_uidx";
