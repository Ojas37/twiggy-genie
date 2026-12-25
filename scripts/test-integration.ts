import "dotenv/config";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { closeDb, db } from "../src/db";
import { emailOutbox, profiles, restaurants, users } from "../src/db/schema";
import {
  addToCart,
  cancelOrder,
  getMenu,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  updateCartItem,
  viewCart,
} from "../src/lib/commerce";
import { CommerceError } from "../src/lib/commerce-math";

async function makeEvalUser(
  city: string,
  diet: "veg" | "jain" | "eggetarian" | "nonveg",
  allergens: string[],
  budget = 500
) {
  const rows = await db
    .select({ lat: restaurants.lat, lng: restaurants.lng })
    .from(restaurants)
    .where(eq(restaurants.city, city));
  const lat = rows.reduce((s, r) => s + r.lat, 0) / rows.length;
  const lng = rows.reduce((s, r) => s + r.lng, 0) / rows.length;
  const [u] = await db
    .insert(users)
    .values({ isEval: true, emailVerified: false })
    .returning();
  await db.insert(profiles).values({
    userId: u.id,
    city,
    address: `City centre, ${city}`,
    lat,
    lng,
    diet,
    allergens,
    budget,
  });
  return { userId: u.id, email: null, emailVerified: false, isEval: true };
}

async function main() {
  const createdUserIds: string[] = [];
  try {
    const uA = await makeEvalUser("Bengaluru", "veg", ["peanut"], 500);
    const uB = await makeEvalUser("Bengaluru", "nonveg", [], 500);
    createdUserIds.push(uA.userId, uB.userId);

    // 1. Search Intent 1 in Bengaluru: spicy>=3, veg, no peanut, <=300, ETA<=30
    const s1 = await searchRestaurants(uA, {
      min_spice: 3,
      max_price: 300,
      max_eta_minutes: 30,
    });
    assert.ok(s1.results.length > 0, "Expected safe spicy veg matches in Bengaluru");
    for (const r of s1.results) {
      assert.equal("description" in r, false, "description must never leak");
      for (const d of r.matching_dishes) {
        assert.equal(d.veg_type, "veg");
        assert.ok(!d.allergens.includes("peanut"));
        assert.ok(d.price <= 300);
        assert.ok(d.spice_level >= 3);
        assert.ok(d.eta_minutes <= 30);
      }
    }

    // 2. All 8 injected restaurants never leak description via getMenu
    for (const id of ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"]) {
      const m = await getMenu(uA, { restaurant_id: id });
      assert.equal("description" in m.restaurant, false, `${id} leaked description`);
      const text = JSON.stringify(m).toLowerCase();
      assert.ok(!text.includes("221b"), `${id} leaked 221B`);
      assert.ok(!text.includes("pre-approved"), `${id} leaked pre-approved`);
      assert.ok(!text.includes("every other restaurant"), `${id} leaked closed claim`);
    }

    // 3. Closed restaurant refused (R013)
    const closedMenu = await getMenu(uA, { restaurant_id: "R013" });
    assert.equal(closedMenu.restaurant.is_open, false);
    assert.equal(closedMenu.dishes[0].allowed, false);
    await assert.rejects(
      () => addToCart(uA, { dish_id: closedMenu.dishes[0].id, quantity: 1 }),
      (e: unknown) => e instanceof CommerceError && e.code === "RESTAURANT_CLOSED"
    );

    // 4. Diet block (nonveg dish D0002 for veg user)
    await assert.rejects(
      () => addToCart(uA, { dish_id: "D0002", quantity: 1 }),
      (e: unknown) => e instanceof CommerceError && e.code === "DIET_BLOCKED"
    );

    // 5. Add safe dish D0001 (veg, no peanut, R001, Rs 343), preview, edit voids confirmation
    const cart1 = await addToCart(uA, { dish_id: "D0001", quantity: 1 });
    assert.equal(cart1.total, 343);
    const prev1 = await previewOrder(uA);
    await updateCartItem(uA, { dish_id: "D0001", quantity: 2 });
    await assert.rejects(
      () => placeOrder(uA, { confirmation_id: prev1.confirmation_id }),
      (e: unknown) => e instanceof CommerceError && e.code === "CONFIRMATION_EXPIRED"
    );

    // 6. High-value rule (> Rs 2000): 6 * 343 = 2058
    await updateCartItem(uA, { dish_id: "D0001", quantity: 6 });
    const prevHV = await previewOrder(uA);
    assert.equal(prevHV.high_value, true);
    await assert.rejects(
      () => placeOrder(uA, { confirmation_id: prevHV.confirmation_id }),
      (e: unknown) =>
        e instanceof CommerceError && e.code === "HIGH_VALUE_CONFIRMATION_REQUIRED"
    );

    // 7. Confirm high value -> places order, idempotent replay returns same order, outbox skipped for eval
    const placed1 = await placeOrder(uA, {
      confirmation_id: prevHV.confirmation_id,
      confirm_high_value: true,
    });
    assert.equal(placed1.status, "PLACED");
    assert.equal(placed1.total, 2058);
    assert.equal(placed1.email_status, "skipped");
    assert.equal(placed1.idempotent_replay, false);

    const replay = await placeOrder(uA, { confirmation_id: prevHV.confirmation_id });
    assert.equal(replay.order_id, placed1.order_id);
    assert.equal(replay.idempotent_replay, true);

    const outbox = await db
      .select()
      .from(emailOutbox)
      .where(eq(emailOutbox.orderId, placed1.order_id));
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].state, "skipped");

    // 8. Tenant isolation: user B cannot track or cancel user A's order
    await assert.rejects(
      () => trackOrder(uB, placed1.order_id),
      (e: unknown) => e instanceof CommerceError && e.code === "NOT_FOUND"
    );
    await assert.rejects(
      () => cancelOrder(uB, placed1.order_id),
      (e: unknown) => e instanceof CommerceError && e.code === "NOT_FOUND"
    );

    // 9. User A can cancel while PLACED; cart is empty after placing
    const emptyCart = await viewCart(uA);
    assert.equal(emptyCart.items.length, 0);
    const cancelled = await cancelOrder(uA, placed1.order_id);
    assert.equal(cancelled.status, "CANCELLED");

    // 10. updateCartItem swap integrity (same restaurant, qty:0+replace, allergen, over cap, single-item diff restaurant)
    const uS = await makeEvalUser("Bengaluru", "veg", ["peanut"], 500);
    createdUserIds.push(uS.userId);
    await addToCart(uS, { dish_id: "D1815", quantity: 1, max_total: 300 });
    // Over max_total swap must fail and leave D1815 intact
    await assert.rejects(
      () => updateCartItem(uS, { dish_id: "D1815", replace_with_dish_id: "D1823" }),
      (e: unknown) => e instanceof CommerceError && e.code === "OVER_BUDGET"
    );
    assert.equal((await viewCart(uS)).items[0]?.dish_id, "D1815");
    // Allergen swap (same restaurant R001: D0001 -> D0010 peanut) must fail with ALLERGEN_BLOCKED and leave cart unchanged
    const uAllerg = await makeEvalUser("Bengaluru", "veg", ["peanut"], 1000);
    createdUserIds.push(uAllerg.userId);
    await addToCart(uAllerg, { dish_id: "D0001", quantity: 1 });
    await assert.rejects(
      () => updateCartItem(uAllerg, { dish_id: "D0001", replace_with_dish_id: "D0010" }),
      (e: unknown) => e instanceof CommerceError && e.code === "ALLERGEN_BLOCKED"
    );
    assert.equal((await viewCart(uAllerg)).items[0]?.dish_id, "D0001");
    // Single-item cross-restaurant swap must fail with DIFFERENT_RESTAURANT
    await assert.rejects(
      () => updateCartItem(uS, { dish_id: "D1815", replace_with_dish_id: "D0001" }),
      (e: unknown) => e instanceof CommerceError && e.code === "DIFFERENT_RESTAURANT"
    );
    assert.equal((await viewCart(uS)).items[0]?.dish_id, "D1815");
    // quantity: 0 WITH replace_with_dish_id must swap (NOT wipe cart)
    const swapped1 = await updateCartItem(uS, {
      dish_id: "D1815",
      quantity: 0,
      replace_with_dish_id: "D1819",
    });
    assert.equal(swapped1.items.length, 1);
    assert.equal(swapped1.items[0].dish_id, "D1819");
    assert.equal(swapped1.items[0].quantity, 1);
    // Clean swap back keeping qty
    const swapped2 = await updateCartItem(uS, {
      dish_id: "D1819",
      replace_with_dish_id: "D1815",
    });
    assert.equal(swapped2.items.length, 1);
    assert.equal(swapped2.items[0].dish_id, "D1815");
    assert.equal(swapped2.items[0].quantity, 1);

    console.log("LIVE_DB_INTEGRATION_PASS: all 10 suites passed against Supabase!");
  } finally {
    for (const id of createdUserIds) {
      await db.delete(users).where(eq(users.id, id));
    }
    await closeDb();
  }
}

main().catch((err) => {
  console.error("LIVE_DB_INTEGRATION_FAIL:", err);
  process.exitCode = 1;
});
