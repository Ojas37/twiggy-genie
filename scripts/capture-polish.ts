import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import { chromium, type Page } from "playwright";
import { closeDb, db } from "../src/db";
import {
  apiTokens,
  chats,
  confirmations,
  messages,
  orderItems,
  orders,
  profiles,
  restaurants,
  users,
} from "../src/db/schema";
import { hashApiToken } from "../src/lib/auth";
import { addToCart } from "../src/lib/commerce";

const STAGE = process.env.POLISH_STAGE || "before";
const BASE_URL = process.env.E2E_URL || "http://localhost:3000";
const OUT_DIR = path.resolve(process.cwd(), "ui-test-output/polish");
mkdirSync(OUT_DIR, { recursive: true });

const VIEWPORTS = [
  { name: "1440x900", width: 1440, height: 900 },
  { name: "1024x768", width: 1024, height: 768 },
  { name: "375x812", width: 375, height: 812 },
];

async function checkMetrics(page: Page, screen: string, vp: string) {
  const m = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth > window.innerWidth,
    scrollW: document.documentElement.scrollWidth,
    innerW: window.innerWidth,
  }));
  return { screen, vp, ...m };
}

async function login(page: Page, email: string, password: string) {
  await page.goto(BASE_URL, { waitUntil: "networkidle" });
  await page.getByPlaceholder("you@example.com").fill(email);
  await page.getByPlaceholder("Password").fill(password);
  await page.getByRole("button", { name: "Log in", exact: true }).last().click();
  await page.getByText("Genie Chat").waitFor({ timeout: 20_000 });
  await page.waitForTimeout(400);
}

async function main() {
  const consoleIssues: string[] = [];
  const metrics: Array<{ screen: string; vp: string; overflowX: boolean; scrollW: number; innerW: number }> = [];
  const createdUserIds: string[] = [];
  const browser = await chromium.launch({ headless: true });

  const rests = await db
    .select({ lat: restaurants.lat, lng: restaurants.lng })
    .from(restaurants)
    .where(eq(restaurants.city, "Bengaluru"));
  const lat = rests.reduce((s, r) => s + r.lat, 0) / rests.length;
  const lng = rests.reduce((s, r) => s + r.lng, 0) / rests.length;
  const password = "polish-password-123";
  const passwordHash = await bcrypt.hash(password, 8);

  const createSeededUser = async (tag: string) => {
    const email = `${tag}-${Date.now()}-${Math.floor(Math.random() * 1e4)}@polish.test`;
    const [u] = await db
      .insert(users)
      .values({ email, passwordHash, emailVerified: true, isEval: false })
      .returning();
    createdUserIds.push(u.id);
    await db.insert(profiles).values({
      userId: u.id,
      city: "Bengaluru",
      address: "12 MG Road, Indiranagar, Bengaluru",
      lat,
      lng,
      diet: "veg",
      allergens: ["peanut"],
      budget: 500,
    });
    return { userId: u.id, email, password };
  };

  try {
    const emptyUser = await createSeededUser("polish-empty");
    const richUser = await createSeededUser("polish-rich");

    // Seed rich conversation (bold markdown, lists, inline code, success & error tool traces)
    const [chat] = await db
      .insert(chats)
      .values({ userId: richUser.userId, title: "Genie Chat" })
      .returning();
    await db.insert(messages).values([
      {
        chatId: chat.id,
        userId: richUser.userId,
        role: "user",
        content: "spicy veg under ₹300, no peanuts",
      },
      {
        chatId: chat.id,
        userId: richUser.userId,
        role: "assistant",
        content:
          "Here are safe **spicy veg** options under ₹300 in Bengaluru (peanut-free):\n\n1. **Kadai Paneer (Regular)** `D1815` — ₹272 · Tadka Cafe 73 · spice 4/5\n2. **Pav Bhaji (Special)** `D2716` — ₹138 · Urban Junction 109 · spice 3/5\n3. **Mysore Masala Dosa (Regular)** `D2114` — ₹272 · Sweet Corner 85 · spice 4/5\n\nReply with the dish number or name to add it.",
        toolCalls: {
          traces: [
            {
              id: "tr-1",
              name: "search_restaurants",
              input: { max_price: 300, min_spice: 3, exclude_allergens: ["peanut"] },
              output: { city: "Bengaluru", count: 3 },
              ok: true,
              duration_ms: 148,
            },
          ],
        },
      },
      {
        chatId: chat.id,
        userId: richUser.userId,
        role: "user",
        content: "Add D1815 to my cart",
      },
      {
        chatId: chat.id,
        userId: richUser.userId,
        role: "assistant",
        content:
          "Added **Kadai Paneer (Regular)** `D1815` × 1 from **Tadka Cafe 73**.\n\n- **Total:** ₹272\n- **ETA:** ~26 min\n- **Safety:** veg · no peanuts\n\nClick **Preview Order** in the cart or ask me to preview when ready.",
        toolCalls: {
          traces: [
            {
              id: "tr-2",
              name: "add_to_cart",
              input: { dish_id: "D1815", quantity: 1, max_total: 300 },
              output: { total: 272, items: [{ dish_id: "D1815", quantity: 1 }] },
              ok: true,
              duration_ms: 214,
            },
            {
              id: "tr-3",
              name: "update_cart_item",
              input: { dish_id: "D1815", replace_with_dish_id: "D1823" },
              output: { error: { code: "OVER_BUDGET", reason: "Projected total ₹409 exceeds the limit of ₹300." } },
              ok: false,
              duration_ms: 189,
            },
          ],
        },
      },
    ]);

    // Add real item to richUser's cart
    await addToCart(
      { userId: richUser.userId, email: richUser.email, emailVerified: true, isEval: false },
      { dish_id: "D1815", quantity: 1 }
    );

    // Seed 2 orders (one active PREPARING ~120s ago at SIM_SPEED=1, one DELIVERED) + 1 token
    const confId1 = `POLISH_CONF_1_${Date.now()}`;
    const confId2 = `POLISH_CONF_2_${Date.now()}`;
    await db.insert(confirmations).values([
      {
        id: confId1,
        userId: richUser.userId,
        cartHash: "polish1",
        total: 272,
        address: "12 MG Road, Indiranagar, Bengaluru",
        expiresAt: new Date(Date.now() + 60_000),
        usedAt: new Date(),
      },
      {
        id: confId2,
        userId: richUser.userId,
        cartHash: "polish2",
        total: 184,
        address: "12 MG Road, Indiranagar, Bengaluru",
        expiresAt: new Date(Date.now() + 60_000),
        usedAt: new Date(),
      },
    ]);
    // At SIM_SPEED=6, PLACED->ACCEPTED is 5s, ACCEPTED->PREPARING is 15s, PREPARING->OUT is 45s.
    const [activeOrd] = await db
      .insert(orders)
      .values({
        userId: richUser.userId,
        restaurantId: "R073",
        total: 272,
        address: "12 MG Road, Indiranagar, Bengaluru",
        etaMinutes: 26,
        placedAt: new Date(Date.now() - 25_000),
        confirmationId: confId1,
      })
      .returning();
    await db.insert(orderItems).values({
      orderId: activeOrd.id,
      dishId: "D1815",
      name: "Kadai Paneer (Regular)",
      price: 272,
      quantity: 1,
    });
    const [pastOrd] = await db
      .insert(orders)
      .values({
        userId: richUser.userId,
        restaurantId: "R109",
        total: 184,
        address: "12 MG Road, Indiranagar, Bengaluru",
        etaMinutes: 24,
        placedAt: new Date(Date.now() - 900_000),
        confirmationId: confId2,
      })
      .returning();
    await db.insert(orderItems).values({
      orderId: pastOrd.id,
      dishId: "D2707",
      name: "Pani Puri (Regular)",
      price: 92,
      quantity: 2,
    });
    await db.insert(apiTokens).values({
      userId: richUser.userId,
      label: "MCP Inspector",
      tokenHash: hashApiToken(`twg_polish_${Date.now()}`),
    });

    for (const vp of VIEWPORTS) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await ctx.newPage();
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleIssues.push(`[${vp.name}] console.error: ${msg.text()}`);
      });
      page.on("pageerror", (err) => {
        consoleIssues.push(`[${vp.name}] pageerror: ${err.message}`);
      });

      // 1. Login
      await page.goto(BASE_URL, { waitUntil: "networkidle" });
      await page.screenshot({ path: path.join(OUT_DIR, `${STAGE}-login-${vp.name}.png`), fullPage: true });
      metrics.push(await checkMetrics(page, "login", vp.name));

      // 2. Sign up
      await page.getByRole("tab", { name: "Sign up" }).click();
      await page.waitForTimeout(150);
      await page.screenshot({ path: path.join(OUT_DIR, `${STAGE}-signup-${vp.name}.png`), fullPage: true });
      metrics.push(await checkMetrics(page, "signup", vp.name));

      // 3. Chat empty
      await login(page, emptyUser.email, emptyUser.password);
      await page.screenshot({ path: path.join(OUT_DIR, `${STAGE}-chat-empty-${vp.name}.png`), fullPage: false });
      metrics.push(await checkMetrics(page, "chat-empty", vp.name));
      await page.getByRole("button", { name: "Log out" }).click();
      await page.getByPlaceholder("you@example.com").waitFor({ timeout: 10_000 });

      // 4. Chat active (conversation + tool trace + cart + preview)
      await login(page, richUser.email, richUser.password);
      if (vp.width < 1024) {
        // Expand mobile cart toggle if present in AFTER pass
        const toggle = page.getByTestId("mobile-cart-toggle");
        if ((await toggle.count()) > 0 && (await toggle.isVisible())) {
          await toggle.click();
          await page.waitForTimeout(200);
        }
      }
      const prevBtn = page.getByRole("button", { name: "Preview Order" });
      if ((await prevBtn.count()) > 0 && (await prevBtn.isVisible())) {
        await prevBtn.click();
        await page.getByText(/Ready to place/i).waitFor({ timeout: 10_000 }).catch(() => {});
        await page.waitForTimeout(300);
      }
      await page.screenshot({ path: path.join(OUT_DIR, `${STAGE}-chat-active-${vp.name}.png`), fullPage: vp.width < 1024 });
      metrics.push(await checkMetrics(page, "chat-active", vp.name));

      // 5. Orders
      await page.getByRole("button", { name: /^orders$/i }).click();
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(OUT_DIR, `${STAGE}-orders-${vp.name}.png`), fullPage: true });
      metrics.push(await checkMetrics(page, "orders", vp.name));

      // 6. Tracker (click Track live on the active order)
      const trackBtns = page.getByRole("button", { name: "Track live" });
      if ((await trackBtns.count()) > 0) {
        await trackBtns.first().click();
        await page.getByTestId("chat-live-order").waitFor({ timeout: 10_000 }).catch(() => {});
        await page.waitForTimeout(300);
      }
      await page.screenshot({ path: path.join(OUT_DIR, `${STAGE}-tracker-${vp.name}.png`), fullPage: vp.width < 1024 });
      metrics.push(await checkMetrics(page, "tracker", vp.name));

      // 7. Settings
      await page.getByRole("button", { name: /^settings$/i }).click();
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(OUT_DIR, `${STAGE}-settings-${vp.name}.png`), fullPage: true });
      metrics.push(await checkMetrics(page, "settings", vp.name));

      await ctx.close();
    }
  } finally {
    await browser.close();
    for (const id of createdUserIds) {
      await db.delete(users).where(eq(users.id, id));
    }
    await closeDb();
  }

  const overflows = metrics.filter((m) => m.overflowX);
  const report = { stage: STAGE, totalScreenshots: metrics.length, consoleIssues, overflows, metrics };
  writeFileSync(path.join(OUT_DIR, `report-${STAGE}.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ stage: STAGE, totalScreenshots: metrics.length, consoleIssuesCount: consoleIssues.length, overflows }, null, 2));
}

main().catch((err) => {
  console.error("CAPTURE_ERR:", err);
  process.exitCode = 1;
});
