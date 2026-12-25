import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";
import { eq, like } from "drizzle-orm";
import { chromium, type Page } from "playwright";
import { closeDb, db } from "../src/db";
import { cartItems, carts, dishes, profiles, restaurants, users } from "../src/db/schema";

const BASE_URL = process.env.E2E_URL || "http://localhost:3000";
const RUNS = Number(process.env.REPRO_RUNS || 5);
const PACE_MS = Number(process.env.REPRO_PACE_MS || 0);
const OUT_DIR = path.resolve(process.cwd(), "ui-test-output/swap-repro");
const TAG = process.env.REPRO_TAG || "before";
mkdirSync(OUT_DIR, { recursive: true });

interface TraceEvent {
  name: string;
  input: unknown;
  output: unknown;
  ok?: boolean;
  isError: boolean;
}

interface TurnCapture {
  turn: number;
  prompt: string;
  chatText: string;
  traces: TraceEvent[];
  dbCart: Array<{ dishId: string; name: string; qty: number; price: number; spice: number }>;
  uiCartText: string;
  statusEvents: string[];
  errorEvents: string[];
  rateLimited: boolean;
}

interface AttemptResult {
  attempt: number;
  rateLimited: boolean;
  chatClaim: string;
  toolResult: string;
  dbCartSummary: string;
  uiPanelSummary: string;
  match: boolean;
  disagreementReason?: string;
  turns: TurnCapture[];
}

const RATE_LIMIT_RE =
  /429|rate.?limit|quota|temporarily rate-limited|too many requests|service is temporarily|rpd|tpm|itpm/i;

async function makeUser(tag: string) {
  const email = `${tag}-${Date.now()}-${Math.floor(Math.random() * 1e4)}@swap.test`;
  const password = "swap-password-123";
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

async function getDbCart(userId: string) {
  const [cart] = await db.select().from(carts).where(eq(carts.userId, userId));
  if (!cart) return [];
  const rows = await db
    .select({
      dishId: cartItems.dishId,
      qty: cartItems.quantity,
      name: dishes.name,
      price: dishes.price,
      spice: dishes.spiceLevel,
    })
    .from(cartItems)
    .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
    .where(eq(cartItems.cartId, cart.id))
    .orderBy(dishes.id);
  return rows;
}

async function login(page: Page, email: string, password: string) {
  await page.goto(BASE_URL, { waitUntil: "networkidle" });
  await page.getByPlaceholder("you@example.com").fill(email);
  await page.getByPlaceholder("Password").fill(password);
  await page.getByRole("button", { name: "Log in", exact: true }).last().click();
  await page.getByText("Genie Chat").waitFor({ timeout: 20_000 });
}

async function sendTurn(
  page: Page,
  userId: string,
  turn: number,
  prompt: string,
  timeoutMs = 95_000
): Promise<TurnCapture> {
  const input = page.locator('input[placeholder*="spicy veg"]');
  const bubbles = page.locator("div.whitespace-pre-wrap");
  const prevBubbles = await bubbles.count();

  const traceMap = new Map<string, TraceEvent>();
  const statusEvents: string[] = [];
  const errorEvents: string[] = [];
  let httpStatus = 200;

  const handler = async (res: import("playwright").Response) => {
    if (!res.url().includes("/api/chat") || res.request().method() !== "POST") return;
    httpStatus = res.status();
    try {
      const body = await res.text();
      if (res.status() >= 400) {
        errorEvents.push(`HTTP ${res.status()}: ${body.slice(0, 200)}`);
        return;
      }
      for (const line of body.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const ev = JSON.parse(trimmed) as {
            type?: string;
            id?: string;
            name?: string;
            input?: unknown;
            output?: unknown;
            ok?: boolean;
            message?: string;
          };
          if (ev.type === "status" && ev.message) statusEvents.push(ev.message);
          if (ev.type === "error" && ev.message) errorEvents.push(ev.message);
          if (ev.type === "tool_call" && ev.id && ev.name) {
            traceMap.set(ev.id, {
              name: ev.name,
              input: ev.input,
              output: null,
              isError: false,
            });
          }
          if (ev.type === "tool_result" && ev.id) {
            const existing = traceMap.get(ev.id) ?? {
              name: ev.name ?? "unknown",
              input: null,
              output: null,
              isError: false,
            };
            existing.output = ev.output;
            existing.ok = ev.ok;
            existing.isError = ev.ok === false;
            traceMap.set(ev.id, existing);
          }
        } catch {
          // ignore partial
        }
      }
    } catch (e) {
      errorEvents.push(e instanceof Error ? e.message : String(e));
    }
  };

  page.on("response", handler);
  try {
    await input.fill(prompt);
    await page.getByRole("button", { name: "Send" }).click();
    await page.waitForFunction(
      (p) => {
        const btn = Array.from(document.querySelectorAll("button[type='submit']")).find(
          (b) => b.textContent?.trim() === "Send"
        );
        return Boolean(btn && document.querySelectorAll("div.whitespace-pre-wrap").length >= p + 2);
      },
      prevBubbles,
      { timeout: timeoutMs }
    );
    await page.waitForTimeout(600);
  } finally {
    page.off("response", handler);
  }

  const chatText = ((await bubbles.nth((await bubbles.count()) - 1).textContent()) ?? "").trim();
  const uiCartText = ((await page.locator("aside").first().textContent()) ?? "").trim().replace(/\s+/g, " ");
  const dbCart = await getDbCart(userId);
  const traces = [...traceMap.values()];
  const rateLimited =
    httpStatus === 429 ||
    errorEvents.some((e) => RATE_LIMIT_RE.test(e)) ||
    RATE_LIMIT_RE.test(chatText);

  return {
    turn,
    prompt,
    chatText,
    traces,
    dbCart,
    uiCartText,
    statusEvents,
    errorEvents,
    rateLimited,
  };
}

function summarizeCart(rows: TurnCapture["dbCart"]) {
  if (rows.length === 0) return "EMPTY";
  return rows.map((r) => `${r.dishId}×${r.qty} ₹${r.price} sp=${r.spice}`).join(", ");
}

function summarizeUiCart(text: string) {
  const m = text.match(/D\d{4}/g) ?? [];
  const price = text.match(/₹\d+/g) ?? [];
  return m.length ? `${m.join(",")} ${price.join(",")}` : text.slice(0, 80);
}

function extractClaimedDishIds(text: string): string[] {
  return [...new Set(text.match(/\bD\d{4}\b/g) ?? [])];
}

function checkTurnAgreement(turn: TurnCapture): { ok: boolean; reason?: string } {
  const dbIds = turn.dbCart.map((r) => r.dishId);
  const uiIds = [...new Set(turn.uiCartText.match(/D\d{4}/g) ?? [])];

  // DB vs UI panel must always agree
  const dbSet = new Set(dbIds);
  const uiSet = new Set(uiIds);
  if (dbSet.size !== uiSet.size || [...dbSet].some((id) => !uiSet.has(id))) {
    return {
      ok: false,
      reason: `DB vs UI mismatch: db=[${dbIds.join(",")}] ui=[${uiIds.join(",")}]`,
    };
  }

  // On any turn, check if chat claims replaced/swapped/updated to a specific dish_id
  if (
    /\b(replaced|swapped|updated|changed|badal diya|your cart now has|now in your cart)\b/i.test(
      turn.chatText
    ) &&
    !/\b(no matching change|couldn'?t|can'?t|cannot|not applied|nahi hua)\b/i.test(
      turn.chatText
    )
  ) {
    const claimedIds = extractClaimedDishIds(turn.chatText);
    const claimedTarget = claimedIds.find((id) => id !== "D1815") ?? claimedIds[0];
    if (claimedTarget && !dbSet.has(claimedTarget)) {
      return {
        ok: false,
        reason: `Chat claimed ${claimedTarget} but DB=[${dbIds.join(",")}]`,
      };
    }
    const okSwap = turn.traces.some(
      (t) => (t.name === "update_cart_item" || t.name === "add_to_cart") && !t.isError
    );
    if (!okSwap && /\b(replaced|swapped|updated|badal diya)\b/i.test(turn.chatText)) {
      return {
        ok: false,
        reason: `Chat claimed cart mutation without successful mutating tool call`,
      };
    }
  }

  return { ok: true };
}

async function runAttempt(attempt: number): Promise<AttemptResult> {
  const browser = await chromium.launch({ headless: false, slowMo: 30 });
  const u = await makeUser(`swap-${TAG}-${attempt}`);
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const turns: TurnCapture[] = [];

  try {
    await login(page, u.email, u.password);

    const prompts = [
      "spicy veg under ₹300, no peanuts",
      "Add 1 of D1815 (Kadai Paneer Regular, ₹272) to my cart.",
      "can you make it less spicy?",
      "2",
    ];

    for (let i = 0; i < prompts.length; i += 1) {
      const t = await sendTurn(page, u.userId, i + 1, prompts[i]);
      turns.push(t);
      console.log(`\n[Attempt ${attempt} · Turn ${i + 1}] prompt=${JSON.stringify(prompts[i])}`);
      console.log(`  (a) chat: ${t.chatText.replace(/\n+/g, " | ").slice(0, 260)}`);
      console.log(
        `  (b) traces: ${JSON.stringify(
          t.traces.map((tr) => ({
            name: tr.name,
            input: tr.input,
            isError: tr.isError,
            err: (tr.output as { error?: unknown })?.error ?? undefined,
            items: (tr.output as { items?: Array<{ dish_id: string; price: number; spice_level: number }> })?.items?.map(
              (it) => `${it.dish_id} ₹${it.price} sp=${it.spice_level}`
            ),
          }))
        )}`
      );
      console.log(`  (c) DB cart: ${summarizeCart(t.dbCart)}`);
      console.log(`  (d) UI panel: ${summarizeUiCart(t.uiCartText)}`);
      if (t.statusEvents.length) console.log(`  [status]: ${t.statusEvents.join(" ; ")}`);
      if (t.errorEvents.length) console.log(`  [errors]: ${t.errorEvents.join(" ; ")}`);
      await page.screenshot({
        path: path.join(OUT_DIR, `${TAG}-a${attempt}-t${i + 1}.png`),
        fullPage: true,
      });
    }

    const last = turns[turns.length - 1];
    const anyRL = turns.some((t) => t.rateLimited);
    let disagreementReason: string | undefined;
    for (const t of turns) {
      const chk = checkTurnAgreement(t);
      if (!chk.ok) {
        disagreementReason = `T${t.turn}: ${chk.reason}`;
        break;
      }
    }

    const toolSummary = last.traces
      .map((tr) =>
        tr.isError
          ? `${tr.name}:ERR(${(tr.output as { error?: { code?: string } })?.error?.code ?? "ERR"})`
          : `${tr.name}:ok`
      )
      .join(", ") || "none";

    return {
      attempt,
      rateLimited: anyRL,
      chatClaim: last.chatText.replace(/\n+/g, " ").slice(0, 120),
      toolResult: toolSummary,
      dbCartSummary: summarizeCart(last.dbCart),
      uiPanelSummary: summarizeUiCart(last.uiCartText),
      match: !disagreementReason && !anyRL,
      disagreementReason,
      turns,
    };
  } finally {
    await ctx.close();
    await browser.close();
    await db.delete(users).where(eq(users.id, u.userId));
  }
}

async function main() {
  const results: AttemptResult[] = [];
  try {
    for (let i = 1; i <= RUNS; i += 1) {
      if (i > 1 && PACE_MS > 0) {
        console.log(`\nWaiting ${PACE_MS / 1000}s before attempt ${i}...`);
        await new Promise((r) => setTimeout(r, PACE_MS));
      }
      results.push(await runAttempt(i));
    }
  } finally {
    await db.delete(users).where(like(users.email, "%@swap.test"));
    await closeDb();
  }

  const rlCount = results.filter((r) => r.rateLimited).length;
  const disagreeCount = results.filter((r) => !r.rateLimited && !r.match).length;
  const passCount = results.filter((r) => r.match).length;
  const summary = {
    tag: TAG,
    runs: RUNS,
    pass: passCount,
    disagreements: disagreeCount,
    rateLimited: rlCount,
    results,
  };
  writeFileSync(path.join(OUT_DIR, `summary-${TAG}.json`), JSON.stringify(summary, null, 2));
  console.log("\n=== SWAP REPRO SUMMARY ===");
  console.log("| attempt | chat claim | tool result | DB cart | UI panel | match |");
  console.log("|---|---|---|---|---|---|");
  for (const r of results) {
    const status = r.rateLimited ? "RATE_LIMIT" : r.match ? "YES" : `NO (${r.disagreementReason})`;
    console.log(
      `| ${r.attempt} | ${r.chatClaim.slice(0, 55).replace(/\|/g, "/")} | ${r.toolResult} | ${r.dbCartSummary} | ${r.uiPanelSummary} | ${status} |`
    );
  }
  console.log(
    JSON.stringify({ tag: TAG, pass: `${passCount}/${RUNS}`, disagreements: disagreeCount, rateLimited: rlCount })
  );
}

main().catch((err) => {
  console.error("REPRO_CRASH:", err);
  process.exitCode = 1;
});
