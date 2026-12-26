# Group Orders Live Migration Checklist (Expand / Contract)

**DO NOT run this until `feat/group-orders` is explicitly approved for merge.**

## Preconditions
- Confirm `v1.0-core` tag points to the currently live production commit on `main`.
- Confirm all tests pass on `DATABASE_URL_DEV` (both `v1.0-core` on `0004a` only, and new code on `0004a + 0004b`).
- Export a quick backup / confirm Supabase point-in-time snapshot is healthy.

## Exact Live Steps (Zero Downtime)
1. **Verify rollback tag:**
   ```bash
   git checkout v1.0-core   # verify this matches current Vercel prod commit
   ```
2. **Apply `0004a_expand.sql` (additive only):**
   Run `drizzle/0004a_expand.sql` against production `DATABASE_URL` (Supabase SQL Editor or `psql`).
   - Adds `group_orders`, `group_participants`, `group_items`.
   - Adds nullable/defaulted columns on `cart_items`, `carts`, `orders`, `order_items`.
   - **Creates** new unique index `cart_items_cart_dish_owner_uidx (cart_id, dish_id, owner_key)`.
   - **Does NOT drop** old unique index `cart_items_cart_dish_uidx (cart_id, dish_id)`.
3. **Deploy new code (`feat/group-orders` merged to `main`):**
   Wait for Vercel production deploy to turn Ready.
4. **Smoke-check before contracting:**
   - `GET https://twiggy-genie-ten-omega.vercel.app/api/health` → `200 {"ok": true, "db": "ok"}`.
   - Place & cancel one normal (non-group) order via `/mcp` or web chat.
5. **Apply `0004b_contract.sql`:**
   Run `drizzle/0004b_contract.sql` against production `DATABASE_URL`.
   - **Drops** old unique index `cart_items_cart_dish_uidx (cart_id, dish_id)`.
   - Enables two participants (or host + friend) with different constraints to order the same `dish_id`.
6. **Verify live after contract:**
   - Place one group order end-to-end (host + veg friend + peanut-allergic nonveg friend, same dish allowed).
   - Run `APP_URL=https://twiggy-genie-ten-omega.vercel.app pnpm exec tsx scripts/judge-sim.ts` → `60/60`.

## Rollback Plan
- **Before `0004b` is applied:** Simply redeploy the **`v1.0-core`** tag on Vercel. `0004a` is strictly additive and keeps `cart_items_cart_dish_uidx (cart_id, dish_id)`, so `v1.0-core` continues running with zero DB rollback needed.
- **After `0004b` is applied:**
  1. Run [`scripts/rollback-group-orders.sql`](./rollback-group-orders.sql) against the database (deletes active `cart_items` where `owner_key <> 'host'`, clears `carts.group_order_id`, resets empty carts, and recreates `cart_items_cart_dish_uidx (cart_id, dish_id)`). Historical `orders`/`order_items` remain intact.
  2. Redeploy the **`v1.0-core`** tag on Vercel.
  3. Verify `GET /api/health` and run `scripts/judge-sim.ts` (`60/60`).
