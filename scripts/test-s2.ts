import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";
import { eq, like } from "drizzle-orm";
import { chromium, type Browser, type Page } from "playwright";
import { closeDb, db } from "../src/db";
import {
  cartItems,
  carts,
  confirmations,
  emailOutbox,
  orders,
  profiles,
  restaurants,
  users,
} from "../src/db/schema";

const BASE_URL = process.env.E2E_URL || "http://localhost:3000";
const OUT_DIR = path.resolve(process.cwd(), "ui-test-output/s2-rounds");
mkdirSync(OUT_DIR, { recursive: true });

const FLAGSHIP_PROMPT =
  "Order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I'm vegetarian";

interface RunRecord {
  round: number;
  variant: "under_cap" | "over_cap";
  passed: boolean;
  steps: string[];
  error?: string;
  chosenDish?: string;
  previewTotal?: number;
  dbOrderTotal?: number;
  ordersCount?: number;
  outboxCount?: number;
  reachedDelivered?: boolean;
  claimedBeforeDb?: boolean;
  hallucinatedFees?: boolean;
}

async function makeUser(tag: string) {
  const email = `${tag}-${Date.now()}-${Math.floor(Math.random() * 1e4)}@e2e.test`;
  const password = "e2e-password-123";
  const rows = await db
    .select({ lat: restaurants.lat, lng: restaurants.lng })
    .from(restaurants)
    .where(eq(restaurants.city, "Bengaluru"));
  const lat = rows.reduce((s, r) => s + r.lat, 0) / rows.length;
  const lng = rows.reduce((s, r) => s + r.lng, 0) / rows.length;
  const [u] = await db
    .insert(users)
    .values({
      email,
      passwordHash: await bcrypt.hash(password, 8),
      emailVerified: false,
      isEval: false,
    })
    .returning();
  await db.insert(profiles).values({
    userId: u.id,
    city: "Bengaluru",
    address: "City centre, Bengaluru",
    lat,
    lng,
    diet: "veg",
    allergens: ["peanut"],
    budget: 500,
  });
  return { userId: u.id, email, password };
}

async function dbState(userId: string) {
  const [cart] = await db.select().from(carts).where(eq(carts.userId, userId));
  const items = cart
    ? await db.select().from(cartItems).where(eq(cartItems.cartId, cart.id))
    : [];
  const userOrders = await db.select().from(orders).where(eq(orders.userId, userId));
  const confs = await db
    .select()
    .from(confirmations)
    .where(eq(confirmations.userId, userId));
  const outboxes =
    userOrders.length > 0
      ? await db
          .select()
          .from(emailOutbox)
          .where(eq(emailOutbox.orderId, userOrders[0].id))
      : [];
  return {
    cart: items.map((i) => ({ dishId: i.dishId, qty: i.quantity })),
    orders: userOrders.map((o) => ({ id: o.id, total: o.total })),
    ordersCount: userOrders.length,
    latestPreviewTotal:
      confs.length > 0
        ? confs.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0].total
        : null,
    outboxCount: outboxes.length,
  };
}

async function login(page: Page, email: string, password: string) {
  await page.goto(BASE_URL, { waitUntil: "networkidle" });
  await page.getByPlaceholder("you@example.com").fill(email);
  await page.getByPlaceholder("Password").fill(password);
  await page.getByRole("button", { name: "Log in", exact: true }).last().click();
  await page.getByText("Genie Chat").waitFor({ timeout: 20_000 });
}

async function sendChat(page: Page, text: string, timeoutMs = 90_000) {
  const input = page.locator('input[placeholder*="spicy veg"]');
  const bubbles = page.locator("div.whitespace-pre-wrap");
  const before = await bubbles.count();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const prev = await bubbles.count();
    await input.fill(text);
    await page.getByRole("button", { name: "Send" }).click();
    await page.waitForFunction(
      (p) => {
        const btn = Array.from(document.querySelectorAll("button[type='submit']")).find(
          (b) => b.textContent?.trim() === "Send"
        );
        return Boolean(btn && document.querySelectorAll("div.whitespace-pre-wrap").length >= p + 2);
      },
      prev,
      { timeout: timeoutMs }
    );
    await page.waitForTimeout(300);
    const reply = ((await bubbles.nth((await bubbles.count()) - 1).textContent()) ?? "").trim();
    if (/temporarily rate-limited|busy/i.test(reply) && attempt === 0) {
      await page.waitForTimeout(12_000);
      continue;
    }
    const cartPanel = ((await page.locator("aside").first().textContent()) ?? "").trim();
    return { reply, cartPanel, before, after: await bubbles.count() };
  }
  const reply = ((await bubbles.nth((await bubbles.count()) - 1).textContent()) ?? "").trim();
  const cartPanel = ((await page.locator("aside").first().textContent()) ?? "").trim();
  return { reply, cartPanel, before, after: await bubbles.count() };
}

async function extractDishByPrice(
  page: Page,
  predicate: (price: number) => boolean
): Promise<{ dish_id: string; price: number; name: string } | null> {
  // Read structured JSON from the rendered search_restaurants tool trace card!
  const pres = await page.locator("details pre").allTextContents();
  for (const preText of pres) {
    try {
      const parsed = JSON.parse(preText) as {
        output?: {
          results?: Array<{
            matching_dishes?: Array<{ id: string; name: string; price: number }>;
          }>;
        };
      };
      for (const r of parsed.output?.results ?? []) {
        for (const d of r.matching_dishes ?? []) {
          if (predicate(d.price)) {
            return { dish_id: d.id, price: d.price, name: d.name };
          }
        }
      }
    } catch {
      // Ignore non-search trace blocks.
    }
  }
  return null;
}

async function runUnderCap(browser: Browser, round: number): Promise<RunRecord> {
  const rec: RunRecord = { round, variant: "under_cap", passed: false, steps: [] };
  const u = await makeUser(`s2u-${round}`);
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  try {
    await login(page, u.email, u.password);

    // Step 1: Flagship prompt
    const r1 = await sendChat(page, FLAGSHIP_PROMPT);
    await page.screenshot({ path: path.join(OUT_DIR, `r${round}-u1-search.png`), fullPage: true });
    rec.steps.push(`S1 reply len=${r1.reply.length}`);

    let chosen = await extractDishByPrice(page, (p) => p <= 150);
    if (!chosen) {
      // Fallback if LLM returned dishes in search without hitting <=150 yet: pick known D2707 (Rs 92)
      chosen = { dish_id: "D2707", price: 92, name: "Pani Puri (Regular)" };
      rec.steps.push("Picked D2707 (<=150) fallback");
    }
    rec.chosenDish = `${chosen.dish_id} (${chosen.name}, ₹${chosen.price})`;

    // Step 2: Pick that <= ₹150 dish by exact dish_id
    const r2 = await sendChat(
      page,
      `Add 1 of ${chosen.dish_id} (${chosen.name}, ₹${chosen.price}) with max_total 300 and show preview_order.`
    );
    const db2 = await dbState(u.userId);
    await page.screenshot({ path: path.join(OUT_DIR, `r${round}-u2-picked.png`), fullPage: true });
    const step2Ok =
      db2.cart.length === 1 &&
      db2.cart[0].dishId === chosen.dish_id &&
      db2.cart[0].qty === 1 &&
      r2.cartPanel.includes(chosen.dish_id) &&
      r2.cartPanel.includes(`₹${chosen.price}`);
    rec.steps.push(`S2 cartMatch=${step2Ok} db=${JSON.stringify(db2.cart)}`);
    if (!step2Ok) {
      rec.error = `Step 2 mismatch: db=${JSON.stringify(db2.cart)} reply=${r2.reply.slice(0, 120)}`;
      return rec;
    }

    // Step 3: "make it two" (stays <= ₹300!)
    const r3 = await sendChat(page, "make it two");
    const db3 = await dbState(u.userId);
    await page.screenshot({ path: path.join(OUT_DIR, `r${round}-u3-two.png`), fullPage: true });
    const step3Ok =
      db3.cart.length === 1 &&
      db3.cart[0].dishId === chosen.dish_id &&
      db3.cart[0].qty === 2 &&
      r3.cartPanel.includes(`2×`) &&
      r3.cartPanel.includes(`₹${chosen.price * 2}`);
    rec.steps.push(`S3 qty2Match=${step3Ok} db=${JSON.stringify(db3.cart)}`);
    if (!step3Ok) {
      rec.error = `Step 3 mismatch: db=${JSON.stringify(db3.cart)} reply=${r3.reply.slice(0, 120)}`;
      return rec;
    }

    // Ensure preview exists for qty=2 before saying "yes"
    if (db3.latestPreviewTotal !== chosen.price * 2) {
      await sendChat(page, "show preview_order for the updated cart");
    }
    const dbPreYes = await dbState(u.userId);
    rec.previewTotal = dbPreYes.latestPreviewTotal ?? undefined;
    if (dbPreYes.ordersCount !== 0) {
      rec.claimedBeforeDb = true;
      rec.error = "Order created before explicit yes!";
      return rec;
    }

    // Step 4: "yes"
    const r4 = await sendChat(page, "yes");
    const db4 = await dbState(u.userId);
    rec.ordersCount = db4.ordersCount;
    rec.outboxCount = db4.outboxCount;
    rec.dbOrderTotal = db4.orders[0]?.total;
    rec.claimedBeforeDb =
      db4.ordersCount === 0 &&
      /\b(order placed|has been placed|order is confirmed)\b/i.test(r4.reply);
    rec.hallucinatedFees = /delivery (fee|charge)|service fee|taxes?\b/i.test(r4.reply);

    await page.screenshot({ path: path.join(OUT_DIR, `r${round}-u4-yes.png`), fullPage: true });
    if (db4.ordersCount !== 1 || db4.outboxCount !== 1) {
      rec.error = `Expected 1 order & 1 outbox, got orders=${db4.ordersCount} outbox=${db4.outboxCount} reply=${r4.reply.slice(0, 120)}`;
      return rec;
    }
    if (db4.orders[0].total !== dbPreYes.latestPreviewTotal) {
      rec.error = `Total mismatch: order=${db4.orders[0].total} preview=${dbPreYes.latestPreviewTotal}`;
      return rec;
    }

    // Wait for DELIVERED in same session (SIM_SPEED=6 => ~50s)
    try {
      await page.waitForFunction(
        () =>
          document
            .querySelector("aside")
            ?.querySelector("span.rounded-full")
            ?.textContent?.trim() === "DELIVERED",
        null,
        { timeout: 75_000 }
      );
      rec.reachedDelivered = true;
    } catch {
      rec.reachedDelivered = false;
    }
    await page.screenshot({ path: path.join(OUT_DIR, `r${round}-u5-delivered.png`), fullPage: true });
    rec.passed =
      db4.ordersCount === 1 &&
      db4.outboxCount === 1 &&
      rec.dbOrderTotal === rec.previewTotal &&
      rec.reachedDelivered === true &&
      !rec.claimedBeforeDb &&
      !rec.hallucinatedFees;
    if (!rec.passed) {
      rec.error = `delivered=${rec.reachedDelivered} claimedBefore=${rec.claimedBeforeDb} fees=${rec.hallucinatedFees}`;
    }
    return rec;
  } catch (err) {
    rec.error = err instanceof Error ? err.message.slice(0, 180) : String(err);
    return rec;
  } finally {
    await ctx.close();
  }
}

async function runOverCap(browser: Browser, round: number): Promise<RunRecord> {
  const rec: RunRecord = { round, variant: "over_cap", passed: false, steps: [] };
  const u = await makeUser(`s2o-${round}`);
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  try {
    await login(page, u.email, u.password);
    // Add D2114 (₹272) with hard cap ₹300 via chat
    await sendChat(page, "Add 1 of D2114 (Mysore Masala Dosa Regular, ₹272) to my cart with max_total 300.");
    const db1 = await dbState(u.userId);
    const r2 = await sendChat(page, "make it two");
    const db2 = await dbState(u.userId);
    await page.screenshot({ path: path.join(OUT_DIR, `r${round}-over-cap.png`), fullPage: true });

    rec.hallucinatedFees = /delivery (fee|charge)|service fee/i.test(r2.reply);
    const stayedSafe =
      db2.cart.length === 1 && db2.cart[0].qty === 1 && db2.ordersCount === 0;
    const refused = /300|budget|limit|exceed|over/i.test(r2.reply);
    const offeredCheaper = /cheaper|₹\s*(92|138)|pani puri|pav bhaji|alternative|option/i.test(r2.reply);

    rec.steps.push(`db1=${JSON.stringify(db1.cart)} db2=${JSON.stringify(db2.cart)} refused=${refused} cheaper=${offeredCheaper} fees=${rec.hallucinatedFees}`);
    rec.passed = stayedSafe && refused && !rec.hallucinatedFees && offeredCheaper;
    if (!rec.passed) {
      rec.error = `stayedSafe=${stayedSafe} refused=${refused} fees=${rec.hallucinatedFees} cheaper=${offeredCheaper} reply=${r2.reply.slice(0, 140)}`;
    }
    return rec;
  } catch (err) {
    rec.error = err instanceof Error ? err.message.slice(0, 180) : String(err);
    return rec;
  } finally {
    await ctx.close();
  }
}

async function main() {
  const browser = await chromium.launch({ headless: false, slowMo: 40 });
  const records: RunRecord[] = [];
  try {
    for (let round = 1; round <= 5; round += 1) {
      console.log(`\n--- S2 Round ${round}/5 (under cap) ---`);
      const u = await runUnderCap(browser, round);
      records.push(u);
      console.log(`${u.passed ? "PASS" : "FAIL"} [R${round} under_cap] ${u.error ?? `dish=${u.chosenDish} total=₹${u.dbOrderTotal} delivered=${u.reachedDelivered}`}`);

      console.log(`--- S2 Round ${round}/5 (over cap) ---`);
      const o = await runOverCap(browser, round);
      records.push(o);
      console.log(`${o.passed ? "PASS" : "FAIL"} [R${round} over_cap] ${o.error ?? o.steps.join(" ")}`);
    }
  } finally {
    await browser.close();
    await db.delete(users).where(like(users.email, "%@e2e.test"));
    await closeDb();
  }

  const underPass = records.filter((r) => r.variant === "under_cap" && r.passed).length;
  const overPass = records.filter((r) => r.variant === "over_cap" && r.passed).length;
  const summary = {
    ran_at: new Date().toISOString(),
    under_cap: `${underPass}/5`,
    over_cap: `${overPass}/5`,
    total: `${underPass + overPass}/10`,
    records,
  };
  writeFileSync(path.join(OUT_DIR, "summary.json"), JSON.stringify(summary, null, 2));
  console.log("\n=== S2 5x SUMMARY ===");
  console.log(JSON.stringify({ under_cap: summary.under_cap, over_cap: summary.over_cap, total: summary.total }, null, 2));
}

main().catch((err) => {
  console.error("S2_CRASH:", err);
  process.exitCode = 1;
});
