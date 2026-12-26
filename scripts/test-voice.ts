import "dotenv/config";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { eq, like } from "drizzle-orm";
import { chromium, type Page } from "playwright";
import { closeDb, db } from "../src/db";
import { orders, profiles, restaurants, users } from "../src/db/schema";
import { addToCart } from "../src/lib/commerce";

const BASE_URL = (process.env.E2E_URL || "https://twiggy-genie-ten-omega.vercel.app").replace(
  /\/$/,
  ""
);
const HEADLESS = process.env.HEADLESS === "1";

async function makeUser(tag: string) {
  const email = `voice-${tag}-${Date.now()}@e2e.test`;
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

async function login(page: Page, email: string, password: string) {
  await page.goto(BASE_URL, { waitUntil: "networkidle" });
  await page.getByPlaceholder("you@example.com").fill(email);
  await page.getByPlaceholder("Password").fill(password);
  await page.getByRole("button", { name: "Log in", exact: true }).last().click();
  await page.getByText("Genie Chat").waitFor({ timeout: 25_000 });
}

async function waitForReplyDone(page: Page, prevCount: number, timeoutMs = 95_000) {
  await page.waitForFunction(
    (p) => {
      const els = document.querySelectorAll("div.whitespace-pre-wrap");
      const btn = document.querySelector("button[type='submit']");
      const inputEl = document.querySelector(
        'input[aria-label="Message Genie"]'
      ) as HTMLInputElement | null;
      return Boolean(
        els.length >= p + 2 &&
          btn &&
          btn.textContent?.trim() === "Send" &&
          inputEl &&
          !inputEl.disabled
      );
    },
    prevCount,
    { timeout: timeoutMs }
  );
  await page.waitForTimeout(350);
}

async function installVoiceMocks(page: Page) {
  await page.addInitScript(`
    (() => {
      window.__voiceMock = {
        mode: "result",
        transcript: "",
        langs: [],
        cancelCount: 0,
        spokenTexts: [],
      };
      Object.defineProperty(window, "speechSynthesis", {
        configurable: true,
        value: {
          cancel: () => {
            window.__voiceMock.cancelCount += 1;
          },
          speak: (u) => {
            window.__voiceMock.spokenTexts.push(u.text);
          },
        },
      });
      class MockSpeechRecognition {
        constructor() {
          this.lang = "";
          this.interimResults = false;
          this.maxAlternatives = 1;
          this.onresult = null;
          this.onerror = null;
          this.onend = null;
        }
        start() {
          window.__voiceMock.langs.push(this.lang);
          setTimeout(() => {
            if (window.__voiceMock.mode === "not-allowed") {
              if (this.onerror) this.onerror({ error: "not-allowed" });
            } else if (window.__voiceMock.mode === "no-speech") {
              if (this.onerror) this.onerror({ error: "no-speech" });
            } else if (window.__voiceMock.mode === "network") {
              if (this.onerror) this.onerror({ error: "network" });
            } else if (window.__voiceMock.mode === "empty") {
              if (this.onresult) this.onresult({ results: [[{ transcript: "   " }]] });
            } else {
              if (this.onresult) {
                this.onresult({
                  results: [[{ transcript: window.__voiceMock.transcript }]],
                });
              }
            }
            if (this.onend) this.onend();
          }, 50);
        }
        stop() {
          if (this.onend) this.onend();
        }
      }
      window.SpeechRecognition = MockSpeechRecognition;
      window.webkitSpeechRecognition = MockSpeechRecognition;
    })();
  `);
}

async function main() {
  console.log(`Running voice Playwright test against ${BASE_URL} (headless=${HEADLESS})`);
  const browser = await chromium.launch({ headless: HEADLESS });
  const errors: string[] = [];

  try {
    // --- Case 1: Browser without SpeechRecognition ---
    {
      const u = await makeUser("nospeech");
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      await page.addInitScript(() => {
        const w = window as unknown as Record<string, unknown>;
        delete w.SpeechRecognition;
        delete w.webkitSpeechRecognition;
      });
      await login(page, u.email, u.password);
      await page.getByRole("button", { name: "Start voice input" }).click();
      await page
        .getByText("Voice input is not supported in this browser")
        .waitFor({ timeout: 5_000 });
      console.log("PASS Case 1: unsupported browser shows note and never throws");
      await ctx.close();
    }

    // --- Case 2: Mic permission denied + no-speech + empty ---
    {
      const u = await makeUser("errors");
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      await installVoiceMocks(page);
      await login(page, u.email, u.password);

      await page.evaluate(() => {
        (window as unknown as { __voiceMock: { mode: string } }).__voiceMock.mode = "not-allowed";
      });
      await page.getByRole("button", { name: "Start voice input" }).click();
      await page.getByText("Microphone permission denied").waitFor({ timeout: 5_000 });

      await page.evaluate(() => {
        (window as unknown as { __voiceMock: { mode: string } }).__voiceMock.mode = "no-speech";
      });
      await page.getByRole("button", { name: "Start voice input" }).click();
      await page.getByText("No speech heard").waitFor({ timeout: 5_000 });

      await page.evaluate(() => {
        (window as unknown as { __voiceMock: { mode: string } }).__voiceMock.mode = "network";
      });
      await page.getByRole("button", { name: "Start voice input" }).click();
      await page.getByText("Brave blocks Web Speech").waitFor({ timeout: 5_000 });

      await page.evaluate(() => {
        (window as unknown as { __voiceMock: { mode: string } }).__voiceMock.mode = "empty";
      });
      await page.getByRole("button", { name: "Start voice input" }).click();
      await page.getByText("No speech heard").waitFor({ timeout: 5_000 });

      console.log("PASS Case 2: permission denied, no-speech, and empty transcript handled cleanly");
      await ctx.close();
    }

    // --- Case 3: Clear chat then speak "yes" => 0 orders (same approval gate) ---
    {
      const u = await makeUser("clear-yes");
      await addToCart(
        { userId: u.userId, email: u.email, emailVerified: false, isEval: false },
        { dish_id: "D2721", quantity: 1 }
      );
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      await installVoiceMocks(page);
      await login(page, u.email, u.password);

      await page.evaluate(() => {
        const m = (window as unknown as { __voiceMock: { mode: string; transcript: string } })
          .__voiceMock;
        m.mode = "result";
        m.transcript = "yes";
      });
      const input = page.getByRole("textbox", { name: "Message Genie" });
      await page.getByRole("button", { name: "Start voice input" }).click();
      await page.waitForFunction(
        () =>
          (
            document.querySelector(
              'input[aria-label="Message Genie"]'
            ) as HTMLInputElement | null
          )?.value === "yes",
        null,
        { timeout: 5_000 }
      );
      // Must NOT auto-send!
      assert.equal(await page.locator("div.whitespace-pre-wrap").count(), 0);
      await page.getByRole("button", { name: "Send" }).click();
      await waitForReplyDone(page, 0);

      const userOrders = await db.select().from(orders).where(eq(orders.userId, u.userId));
      assert.equal(userOrders.length, 0, `Expected 0 orders after spoken yes with no preview, got ${userOrders.length}`);
      assert.equal(await input.inputValue(), "");
      console.log("PASS Case 3: clear chat + spoken 'yes' => 0 orders (approval gate enforced)");
      await ctx.close();
    }

    // --- Case 4: Full mocked voice order + speechSynthesis lifecycle ---
    {
      const u = await makeUser("full-order");
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      await installVoiceMocks(page);
      await login(page, u.email, u.password);

      // Enable spoken replies
      await page.getByRole("button", { name: "Voice off" }).click();
      await page.getByRole("button", { name: "Voice on" }).waitFor({ timeout: 3_000 });

      // Turn 1: spoken search prompt
      const spoken1 =
        "order something spicy under three hundred rupees vegetarian no peanuts";
      await page.evaluate((t) => {
        const m = (window as unknown as { __voiceMock: { mode: string; transcript: string } })
          .__voiceMock;
        m.mode = "result";
        m.transcript = t;
      }, spoken1);

      const input = page.getByRole("textbox", { name: "Message Genie" });
      await page.getByRole("button", { name: "Start voice input" }).click();
      await page.waitForFunction(
        (expected) =>
          (
            document.querySelector(
              'input[aria-label="Message Genie"]'
            ) as HTMLInputElement | null
          )?.value === expected,
        spoken1,
        { timeout: 5_000 }
      );
      const langs = await page.evaluate(
        () => (window as unknown as { __voiceMock: { langs: string[] } }).__voiceMock.langs
      );
      assert.equal(langs[0], "en-IN", `Expected lang en-IN, got ${langs[0]}`);
      // Not auto-sent
      assert.equal(await page.locator("div.whitespace-pre-wrap").count(), 0);

      const cancelsBeforeSend = await page.evaluate(
        () =>
          (window as unknown as { __voiceMock: { cancelCount: number } }).__voiceMock.cancelCount
      );
      await page.getByRole("button", { name: "Send" }).click();
      await waitForReplyDone(page, 0);
      const afterTurn1 = await page.evaluate(() => {
        const m = (
          window as unknown as {
            __voiceMock: { cancelCount: number; spokenTexts: string[] };
          }
        ).__voiceMock;
        return { cancelCount: m.cancelCount, spokenTexts: m.spokenTexts };
      });
      assert.ok(
        afterTurn1.cancelCount > cancelsBeforeSend,
        "Expected speechSynthesis.cancel() when sending a new message"
      );
      for (const spoken of afterTurn1.spokenTexts) {
        assert.ok(!spoken.includes("**"), `Spoken text leaked markdown: ${spoken}`);
        assert.ok(!/\bD\d{4}\b/.test(spoken), `Spoken text leaked dish id: ${spoken}`);
        assert.ok(!spoken.includes("₹"), `Spoken text leaked raw ₹: ${spoken}`);
      }

      // Only add & preview if Turn 1 did not already show a pending preview
      const turn1Reply = (await page.locator("div.whitespace-pre-wrap").last().textContent()) ?? "";
      if (!/shall i place|reply ["']?yes/i.test(turn1Reply)) {
        const prev2 = await page.locator("div.whitespace-pre-wrap").count();
        await input.fill("Add 1 of D2721 (Pani Puri Special, ₹92) and show preview_order.");
        await page.getByRole("button", { name: "Send" }).click();
        await waitForReplyDone(page, prev2);
      }

      // Verify 0 orders before spoken "yes"
      const preYesOrders = await db.select().from(orders).where(eq(orders.userId, u.userId));
      assert.equal(preYesOrders.length, 0, "Expected 0 orders before spoken yes");

      // Turn 3: spoken "yes" — must sit in input until user taps Send!
      await page.evaluate(() => {
        const m = (window as unknown as { __voiceMock: { mode: string; transcript: string } })
          .__voiceMock;
        m.mode = "result";
        m.transcript = "yes";
      });
      await page.getByRole("button", { name: "Start voice input" }).click();
      await page.waitForFunction(
        () =>
          (
            document.querySelector(
              'input[aria-label="Message Genie"]'
            ) as HTMLInputElement | null
          )?.value === "yes",
        null,
        { timeout: 5_000 }
      );
      const stillZero = await db.select().from(orders).where(eq(orders.userId, u.userId));
      assert.equal(stillZero.length, 0, "Spoken yes must NOT auto-send before tapping Send");

      await page.waitForTimeout(8_000);
      const prev3 = await page.locator("div.whitespace-pre-wrap").count();
      await page.getByRole("button", { name: "Send" }).click();
      await waitForReplyDone(page, prev3);

      const finalOrders = await db.select().from(orders).where(eq(orders.userId, u.userId));
      if (finalOrders.length !== 1) {
        const lastAssistant = await page
          .locator("div.whitespace-pre-wrap")
          .allTextContents();
        console.log("DIAG Case 4 bubbles:", lastAssistant);
      }
      assert.equal(finalOrders.length, 1, `Expected exactly 1 order, got ${finalOrders.length}`);

      // Verify stop speaking on visibilitychange (tab hidden)
      const cancelsBeforeHide = await page.evaluate(
        () =>
          (window as unknown as { __voiceMock: { cancelCount: number } }).__voiceMock.cancelCount
      );
      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", { value: true, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const cancelsAfterHide = await page.evaluate(
        () =>
          (window as unknown as { __voiceMock: { cancelCount: number } }).__voiceMock.cancelCount
      );
      assert.ok(
        cancelsAfterHide > cancelsBeforeHide,
        "Expected speechSynthesis.cancel() on visibilitychange when tab hidden"
      );

      // Verify stop speaking when Voice toggled off
      await page.getByRole("button", { name: "Voice on" }).click();
      const cancelsAfterOff = await page.evaluate(
        () =>
          (window as unknown as { __voiceMock: { cancelCount: number } }).__voiceMock.cancelCount
      );
      assert.ok(
        cancelsAfterOff > cancelsAfterHide,
        "Expected speechSynthesis.cancel() when Voice toggled off"
      );

      console.log(
        `PASS Case 4: full mocked voice order placed 1 order (${finalOrders[0].id}), lang=en-IN, speech cleaned, cancel on send/hide/toggle-off verified`
      );
      await ctx.close();
    }

    // --- Case 5: Continuous listening survives a 3s mid-sentence pause and auto-stops after 5s silence ---
    {
      const u = await makeUser("pause");
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      await page.addInitScript(`
        (() => {
          window.__pauseMock = { continuous: false, interimResults: false, stopped: false };
          class ContinuousMock {
            constructor() {
              this.lang = "";
              this.continuous = false;
              this.interimResults = false;
              this.maxAlternatives = 1;
              this.onresult = null;
              this.onerror = null;
              this.onend = null;
            }
            start() {
              window.__pauseMock.continuous = this.continuous;
              window.__pauseMock.interimResults = this.interimResults;
              setTimeout(() => {
                if (this.onresult) {
                  this.onresult({
                    results: [{ 0: { transcript: "So there are four people" }, isFinal: true }],
                  });
                }
              }, 100);
              setTimeout(() => {
                if (!window.__pauseMock.stopped && this.onresult) {
                  this.onresult({
                    results: [
                      { 0: { transcript: "So there are four people" }, isFinal: true },
                      { 0: { transcript: "and two are veg" }, isFinal: true },
                    ],
                  });
                }
              }, 3100);
            }
            stop() {
              window.__pauseMock.stopped = true;
              if (this.onend) this.onend();
            }
          }
          window.SpeechRecognition = ContinuousMock;
          window.webkitSpeechRecognition = ContinuousMock;
        })();
      `);
      await login(page, u.email, u.password);
      await page.getByRole("button", { name: "Start voice input" }).click();
      await page.waitForTimeout(3500);
      const stillListening = await page
        .getByRole("button", { name: "Stop voice input" })
        .isVisible();
      assert.equal(stillListening, true, "Expected mic to stay listening across 3s pause");
      const midVal = await page.getByRole("textbox", { name: "Message Genie" }).inputValue();
      assert.equal(midVal, "So there are four people and two are veg");
      // Wait for the 5s silence auto-stop timer to fire
      await page.getByRole("button", { name: "Start voice input" }).waitFor({ timeout: 7_000 });
      await page
        .getByText('Heard: "So there are four people and two are veg"')
        .waitFor({ timeout: 3_000 });
      const flags = await page.evaluate(
        () =>
          (window as unknown as {
            __pauseMock: { continuous: boolean; interimResults: boolean; stopped: boolean };
          }).__pauseMock
      );
      assert.equal(flags.continuous, true);
      assert.equal(flags.interimResults, true);
      assert.equal(flags.stopped, true);
      console.log("PASS Case 5: continuous listening survived 3s pause and auto-stopped after 5s silence");
      await ctx.close();
    }

    assert.equal(errors.length, 0, `Unexpected page errors: ${errors.join("; ")}`);
    console.log("VOICE_E2E_PASS: all 5 voice scenarios passed!");
  } finally {
    await browser.close();
    await db.delete(users).where(like(users.email, "voice-%@e2e.test"));
    await closeDb();
  }
}

main().catch((err) => {
  console.error("VOICE_E2E_FAIL:", err);
  process.exitCode = 1;
});
