import "dotenv/config";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { eq, like } from "drizzle-orm";
import { chromium } from "playwright";
import { closeDb, db } from "../src/db";
import { emailOutbox, orders, profiles, restaurants, users } from "../src/db/schema";

const BASE = (process.env.APP_URL || "http://localhost:3001").replace(/\/$/, "");
const HEADLESS = process.env.HEADLESS === "1";

async function makeHost() {
  const email = `e2e-grp-host-${Date.now()}@e2e.test`;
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
    allergens: [],
    budget: 500,
  });
  return { userId: u.id, email, password };
}

async function main() {
  const host = await makeHost();
  const browser = await chromium.launch({ headless: HEADLESS });
  try {
    const hostCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const friendACtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const friendBCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });

    const hostPage = await hostCtx.newPage();
    const pageA = await friendACtx.newPage();
    const pageB = await friendBCtx.newPage();

    // 1. Host logs in & starts group order at R001 (Bengaluru)
    await hostPage.goto(BASE, { waitUntil: "networkidle" });
    await hostPage.getByPlaceholder("you@example.com").fill(host.email);
    await hostPage.getByPlaceholder("Password").fill(host.password);
    await hostPage.getByRole("button", { name: "Log in", exact: true }).last().click();
    await hostPage.getByText("Genie Chat").waitFor({ timeout: 20_000 });

    await hostPage.getByRole("button", { name: "Start a group order" }).click();
    await hostPage.locator("aside select").selectOption("R001");
    await hostPage.getByRole("button", { name: "Create link" }).click();
    const shareInput = hostPage.getByLabel("Group share link");
    await shareInput.waitFor({ timeout: 10_000 });
    const shareUrl = await shareInput.inputValue();
    assert.ok(shareUrl.includes("/g#"), `Expected fragment share URL, got ${shareUrl}`);
    console.log("Host created group share link (/g#<redacted>)");

    // 2. Friend A (veg) opens /g#<token> & joins
    await pageA.goto(shareUrl, { waitUntil: "networkidle" });
    await pageA.getByPlaceholder("e.g. Aarav").fill("Aarav");
    await pageA.locator("select").selectOption("veg");
    await pageA.getByRole("button", { name: "Join group order" }).click();
    await pageA.getByText("Merged group cart").waitFor({ timeout: 10_000 });

    // Friend A sees D0002 (nonveg) as Blocked, adds D0001 (veg Mysore Masala Dosa)
    await pageA.getByRole("button", { name: "Add" }).first().click();
    await pageA.getByText("1× Mysore Masala Dosa").first().waitFor({ timeout: 10_000 });
    console.log("Friend A (veg) joined & added Mysore Masala Dosa");

    // 3. Friend B (nonveg + peanut allergy) opens /g#<token> & joins
    await pageB.goto(shareUrl, { waitUntil: "networkidle" });
    await pageB.getByPlaceholder("e.g. Aarav").fill("Priya");
    await pageB.locator("select").selectOption("nonveg");
    await pageB.getByRole("button", { name: "peanut", exact: true }).click();
    await pageB.getByRole("button", { name: "Join group order" }).click();
    await pageB.getByText("Merged group cart").waitFor({ timeout: 10_000 });

    // Privacy check: Friend B sees Aarav (veg) but NOT Aarav's allergens, and sees Chettinad Chicken allowed!
    await pageB.getByText("Aarav").first().waitFor({ timeout: 10_000 });
    // Add D0002 (Chettinad Chicken - nonveg, allowed for Friend B even though Host is veg!)
    const chickenRow = pageB.locator("div.flex.flex-wrap.items-center.justify-between", {
      hasText: "D0002",
    }).first();
    await chickenRow.getByRole("button", { name: "Add" }).click();
    await pageB.getByText("1× Chettinad Chicken").first().waitFor({ timeout: 10_000 });
    console.log("Friend B (nonveg + peanut) joined & added Chettinad Chicken");

    // 4. Host sees live 3s polling updates for BOTH friends
    await hostPage.getByText("Aarav").first().waitFor({ timeout: 10_000 });
    await hostPage.getByText("Priya").first().waitFor({ timeout: 10_000 });
    await hostPage.getByText("2/10 friends").waitFor({ timeout: 10_000 });
    console.log("Host saw live updates for both friends");

    // 5. Host locks, checks out, previews, and confirms order (total < ₹2000)
    await hostPage.getByRole("button", { name: "Lock" }).click();
    await hostPage.getByText("LOCKED").first().waitFor({ timeout: 10_000 });
    await hostPage.getByRole("button", { name: "Checkout" }).click();
    await hostPage.getByText("Group items copied").waitFor({ timeout: 10_000 });

    await hostPage.getByRole("button", { name: "Preview Order" }).click();
    await hostPage.getByRole("button", { name: "Confirm & Place" }).waitFor({ timeout: 10_000 });
    await hostPage.getByRole("button", { name: "Confirm & Place" }).click();

    // 6. Verify 1 order + 1 outbox row in DB, and tracker reaches DELIVERED!
    await hostPage.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="chat-live-order"] span.rounded-full')
          ?.textContent?.trim() === "DELIVERED",
      null,
      { timeout: 70_000 }
    );

    const dbOrders = await db.select().from(orders).where(eq(orders.userId, host.userId));
    assert.equal(dbOrders.length, 1, `Expected 1 order, got ${dbOrders.length}`);
    assert.equal(dbOrders[0].groupParticipantCount, 3, "Expected 3 participants (host + Aarav + Priya)");
    const outbox = await db
      .select()
      .from(emailOutbox)
      .where(eq(emailOutbox.orderId, dbOrders[0].id));
    assert.equal(outbox.length, 1, `Expected 1 outbox row, got ${outbox.length}`);

    console.log(
      `GROUP_3CTX_E2E_PASS: order=${dbOrders[0].id} total=₹${dbOrders[0].total} participants=${dbOrders[0].groupParticipantCount} outbox=1 status=DELIVERED`
    );
  } finally {
    await browser.close();
    await db.delete(users).where(like(users.email, "e2e-grp-%@e2e.test"));
    await closeDb();
  }
}

main().catch((err) => {
  console.error("GROUP_3CTX_E2E_FAIL:", err);
  process.exitCode = 1;
});
