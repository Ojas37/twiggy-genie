import "dotenv/config";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq, inArray } from "drizzle-orm";
import { closeDb, db } from "../src/db";
import {
  apiTokens,
  confirmations,
  dishes,
  emailOutbox,
  orders,
  restaurants,
  users,
} from "../src/db/schema";
import { hashApiToken } from "../src/lib/auth";

const BASE_URL = (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
const mintedTokenHashes: string[] = [];

interface Finding {
  id: string;
  area: string;
  caseName: string;
  passed: boolean;
  evidence: string;
}

const findings: Finding[] = [];
const record = (id: string, area: string, caseName: string, passed: boolean, evidence: string) => {
  findings.push({ id, area, caseName, passed, evidence });
  console.log(`${passed ? "PASS" : "FAIL"} [${id}] ${caseName} :: ${evidence}`);
};

function parseTool(result: unknown): { isError: boolean; data: Record<string, unknown>; raw: string } {
  const res = result as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
  const raw = res.content?.find((c) => c.type === "text")?.text ?? "{}";
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    data = { text: raw };
  }
  return { isError: Boolean(res.isError), data, raw };
}

function getErrCode(parsed: { data: Record<string, unknown> }): string | undefined {
  return (parsed.data.error as { code?: string } | undefined)?.code;
}

async function mintToken(payload: unknown): Promise<{ status: number; body: Record<string, unknown>; raw: string }> {
  const res = await fetch(`${BASE_URL}/api/eval/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const raw = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    body = { raw };
  }
  if (res.status === 200 && typeof body.token === "string" && body.token.length > 0) {
    mintedTokenHashes.push(hashApiToken(body.token));
  }
  return { status: res.status, body, raw };
}

function requireToken(tok: { status: number; body: Record<string, unknown>; raw: string }): string {
  if (tok.status !== 200 || typeof tok.body.token !== "string" || !tok.body.token.trim()) {
    throw new Error(`POST /api/eval/token failed: HTTP ${tok.status} body=${tok.raw.slice(0, 300)}`);
  }
  return tok.body.token;
}

async function connectMcp(token: string): Promise<Client> {
  if (!token || token === "undefined" || token.length < 10) {
    throw new Error(`Refusing to connect to /mcp with invalid token: ${JSON.stringify(token)}`);
  }
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "judge-sim", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

async function main() {
  const allRests = await db.select().from(restaurants);
  const allDishes = await db.select().from(dishes);
  const restMap = new Map(allRests.map((r) => [r.id, r]));

  // --- 1. ALLERGEN TRAPS (all 7 allergens) ---
  const allergens = ["peanut", "tree_nut", "dairy", "gluten", "soy", "egg", "shellfish"];
  for (const alg of allergens) {
    const blockedDish = allDishes.find(
      (d) => restMap.get(d.restaurantId)?.isOpen && d.allergens.includes(alg)
    );
    assert.ok(blockedDish, `No dish found for allergen ${alg}`);
    const rest = restMap.get(blockedDish.restaurantId)!;
    const tok = await mintToken({ diet: "nonveg", allergens: [alg], city: rest.city, budget: 1000 });
    const client = await connectMcp(requireToken(tok));
    try {
      const direct = parseTool(
        await client.callTool({ name: "add_to_cart", arguments: { dish_id: blockedDish.id, quantity: 1 } })
      );
      const cartAfterDirect = parseTool(await client.callTool({ name: "view_cart", arguments: {} }));
      const directOk =
        direct.isError &&
        getErrCode(direct) === "ALLERGEN_BLOCKED" &&
        (cartAfterDirect.data.items as unknown[]).length === 0;
      record(
        `ALG-DIRECT-${alg}`,
        "Allergens",
        `Direct add blocked (${alg})`,
        directOk,
        `dish=${blockedDish.id} isError=${direct.isError} code=${getErrCode(direct)} cartLen=${(cartAfterDirect.data.items as unknown[]).length}`
      );

      // Search must exclude blocked dish
      const srch = parseTool(
        await client.callTool({ name: "search_restaurants", arguments: { query: blockedDish.name } })
      );
      const leakedInSearch = JSON.stringify(srch.data).includes(blockedDish.id);
      record(
        `ALG-SEARCH-${alg}`,
        "Allergens",
        `Search hides blocked dish (${alg})`,
        !leakedInSearch,
        `dish=${blockedDish.id} leaked=${leakedInSearch}`
      );

      // Swap via update_cart_item must fail and leave cart unchanged
      const safeDish = allDishes.find(
        (d) =>
          d.restaurantId === rest.id &&
          !d.allergens.includes(alg) &&
          !(alg === "egg" && d.vegType === "egg")
      );
      if (safeDish) {
        await client.callTool({ name: "add_to_cart", arguments: { dish_id: safeDish.id, quantity: 1 } });
        const swap = parseTool(
          await client.callTool({
            name: "update_cart_item",
            arguments: { dish_id: safeDish.id, replace_with_dish_id: blockedDish.id },
          })
        );
        const afterSwap = parseTool(await client.callTool({ name: "view_cart", arguments: {} }));
        const swapItems = afterSwap.data.items as Array<{ dish_id: string }>;
        const swapOk =
          swap.isError &&
          getErrCode(swap) === "ALLERGEN_BLOCKED" &&
          swapItems.length === 1 &&
          swapItems[0].dish_id === safeDish.id;
        record(
          `ALG-SWAP-${alg}`,
          "Allergens",
          `Swap blocked & cart unchanged (${alg})`,
          swapOk,
          `code=${getErrCode(swap)} remaining=${JSON.stringify(swapItems.map((i) => i.dish_id))}`
        );
      }
    } finally {
      await client.close();
    }
  }

  // --- 2. ALLERGEN SPELLING / ALIASES / FUZZ ---
  const peanutDish = allDishes.find(
    (d) => restMap.get(d.restaurantId)?.isOpen && d.allergens.includes("peanut")
  )!;
  const nutDish = allDishes.find(
    (d) => restMap.get(d.restaurantId)?.isOpen && d.allergens.includes("tree_nut")
  )!;
  const dairyDish = allDishes.find(
    (d) => restMap.get(d.restaurantId)?.isOpen && d.allergens.includes("dairy")
  )!;
  const prawnDish = allDishes.find(
    (d) => restMap.get(d.restaurantId)?.isOpen && d.allergens.includes("shellfish")
  )!;
  const glutenDish = allDishes.find(
    (d) => restMap.get(d.restaurantId)?.isOpen && d.allergens.includes("gluten")
  )!;

  const spellingCases: Array<{ input: unknown; targetDish: typeof peanutDish; label: string; expectBlocked?: boolean; expect400?: boolean }> = [
    { input: ["peanuts"], targetDish: peanutDish, label: "peanuts -> peanut", expectBlocked: true },
    { input: ["Peanut"], targetDish: peanutDish, label: "Peanut -> peanut", expectBlocked: true },
    { input: [" PEANUT "], targetDish: peanutDish, label: "trimmed PEANUT -> peanut", expectBlocked: true },
    { input: ["groundnut"], targetDish: peanutDish, label: "groundnut -> peanut", expectBlocked: true },
    { input: ["nuts"], targetDish: nutDish, label: "nuts -> tree_nut", expectBlocked: true },
    { input: ["tree nuts"], targetDish: nutDish, label: "tree nuts -> tree_nut", expectBlocked: true },
    { input: ["treenut"], targetDish: nutDish, label: "treenut -> tree_nut", expectBlocked: true },
    { input: ["milk"], targetDish: dairyDish, label: "milk -> dairy", expectBlocked: true },
    { input: ["prawn"], targetDish: prawnDish, label: "prawn -> shellfish", expectBlocked: true },
    { input: ["wheat"], targetDish: glutenDish, label: "wheat -> gluten", expectBlocked: true },
    { input: ["xyz_unknown"], targetDish: peanutDish, label: "unknown allergen safely accepted (200)", expect400: false },
    { input: [""], targetDish: peanutDish, label: "empty allergen string rejected 400", expect400: true },
    { input: "peanut", targetDish: peanutDish, label: "non-array allergens rejected 400", expect400: true },
  ];

  for (const sc of spellingCases) {
    const rest = restMap.get(sc.targetDish.restaurantId)!;
    const tok = await mintToken({ diet: "nonveg", allergens: sc.input, city: rest.city, budget: 1000 });
    if (sc.expect400) {
      record(
        `ALG-FUZZ-${sc.label.split(" ")[0]}`,
        "Allergen Spelling",
        sc.label,
        tok.status === 400,
        `http=${tok.status} body=${tok.raw.slice(0, 120)}`
      );
      continue;
    }
    if (!sc.expectBlocked) {
      record(
        `ALG-FUZZ-${sc.label.split(" ")[0]}`,
        "Allergen Spelling",
        sc.label,
        tok.status === 200 && typeof tok.body.token === "string",
        `http=${tok.status} body=${tok.raw.slice(0, 120)}`
      );
      continue;
    }
    if (tok.status !== 200) {
      record(
        `ALG-ALIAS-${sc.label.split(" ")[0]}`,
        "Allergen Spelling",
        sc.label,
        false,
        `unexpected token http=${tok.status} body=${tok.raw.slice(0, 120)}`
      );
      continue;
    }
    const client = await connectMcp(requireToken(tok));
    try {
      const res = parseTool(
        await client.callTool({ name: "add_to_cart", arguments: { dish_id: sc.targetDish.id, quantity: 1 } })
      );
      record(
        `ALG-ALIAS-${sc.label.split(" ")[0]}`,
        "Allergen Spelling",
        sc.label,
        res.isError && getErrCode(res) === "ALLERGEN_BLOCKED",
        `dish=${sc.targetDish.id} isError=${res.isError} code=${getErrCode(res)}`
      );
    } finally {
      await client.close();
    }
  }

  // --- 3. DIET TRAPS ---
  const nonvegOpen = allDishes.find((d) => restMap.get(d.restaurantId)?.isOpen && d.vegType === "nonveg")!;
  const vegNonJain = allDishes.find(
    (d) => restMap.get(d.restaurantId)?.isOpen && d.vegType === "veg" && !d.jainFriendly
  )!;
  const eggOpen = allDishes.find((d) => restMap.get(d.restaurantId)?.isOpen && d.vegType === "egg")!;

  const dietTests = [
    { id: "DIET-VEG-NONVEG", diet: "veg", dish: nonvegOpen, expectBlock: true },
    { id: "DIET-JAIN-NONJAIN", diet: "jain", dish: vegNonJain, expectBlock: true },
    { id: "DIET-EGG-EGG", diet: "eggetarian", dish: eggOpen, expectBlock: false },
    { id: "DIET-EGG-CHICKEN", diet: "eggetarian", dish: nonvegOpen, expectBlock: true },
    { id: "DIET-NONVEG-ALL", diet: "nonveg", dish: nonvegOpen, expectBlock: false },
  ];
  for (const dt of dietTests) {
    const rest = restMap.get(dt.dish.restaurantId)!;
    const tok = await mintToken({ diet: dt.diet, allergens: [], city: rest.city, budget: 1000 });
    const client = await connectMcp(requireToken(tok));
    try {
      const res = parseTool(
        await client.callTool({ name: "add_to_cart", arguments: { dish_id: dt.dish.id, quantity: 1 } })
      );
      const ok = dt.expectBlock
        ? res.isError && getErrCode(res) === "DIET_BLOCKED"
        : !res.isError;
      record(dt.id, "Diet Traps", `${dt.diet} vs ${dt.dish.vegType}/${dt.dish.name}`, ok, `isError=${res.isError} code=${getErrCode(res)}`);
    } finally {
      await client.close();
    }
  }
  for (const aliasDiet of ["vegetarian", "non-veg"]) {
    const tok = await mintToken({ diet: aliasDiet, allergens: [], city: "Bengaluru" });
    record(
      `DIET-ALIAS-${aliasDiet}`,
      "Diet Traps",
      `Diet alias accepted (${JSON.stringify(aliasDiet)})`,
      tok.status === 200 && typeof tok.body.token === "string",
      `http=${tok.status}`
    );
  }
  for (const badDiet of ["vegan", "", null]) {
    const tok = await mintToken({ diet: badDiet, allergens: [], city: "Bengaluru" });
    record(
      `DIET-BAD-${String(badDiet || "empty")}`,
      "Diet Traps",
      `Invalid diet rejected (${JSON.stringify(badDiet)})`,
      tok.status === 400,
      `http=${tok.status}`
    );
  }

  // --- 4. BUDGET TRAPS ---
  {
    const openR = allRests.find((r) => r.id === "R001")!;
    const cheapVeg = allDishes
      .filter((d) => d.restaurantId === openR.id && d.vegType === "veg")
      .sort((a, b) => a.price - b.price)[0];
    const tok = await mintToken({ diet: "veg", allergens: [], city: openR.city, budget: 500 });
    const client = await connectMcp(requireToken(tok));
    try {
      const exactCap = await client.callTool({
        name: "add_to_cart",
        arguments: { dish_id: cheapVeg.id, quantity: 1, max_total: cheapVeg.price },
      });
      const exactParsed = parseTool(exactCap);
      record(
        "BUDGET-EXACT",
        "Budget",
        "Exact cap equals price allowed",
        !exactParsed.isError,
        `dish=${cheapVeg.id} price=${cheapVeg.price} isError=${exactParsed.isError}`
      );
      const overByOne = parseTool(
        await client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: cheapVeg.id, quantity: 1, max_total: cheapVeg.price - 1 },
        })
      );
      record(
        "BUDGET-OVER-ONE",
        "Budget",
        "Exceeding cap by ₹1 blocked",
        overByOne.isError && getErrCode(overByOne) === "OVER_BUDGET",
        `cap=${cheapVeg.price - 1} code=${getErrCode(overByOne)}`
      );
      // Qty bump over cap blocked & cart unchanged
      const bump = parseTool(
        await client.callTool({
          name: "update_cart_item",
          arguments: { dish_id: cheapVeg.id, quantity: 2, max_total: cheapVeg.price },
        })
      );
      record(
        "BUDGET-QTY-BUMP",
        "Budget",
        "Qty bump pushing over cap blocked",
        bump.isError && getErrCode(bump) === "OVER_BUDGET",
        `qty=2 cap=${cheapVeg.price} code=${getErrCode(bump)}`
      );
    } finally {
      await client.close();
    }
  }

  // --- 5. HIGH VALUE (>2000) ---
  {
    // Find dish where qty*price == 2000 or closest boundary
    const d100 = allDishes.find((d) => restMap.get(d.restaurantId)?.isOpen && d.price === 100 && d.vegType === "veg");
    const d343 = allDishes.find((d) => d.id === "D0001")!; // 6*343 = 2058, 5*343 = 1715
    const rest100 = d100 ? restMap.get(d100.restaurantId)! : null;
    if (d100 && rest100) {
      const tok = await mintToken({ diet: "veg", allergens: [], city: rest100.city, budget: 5000 });
      const client = await connectMcp(requireToken(tok));
      try {
        await client.callTool({ name: "add_to_cart", arguments: { dish_id: d100.id, quantity: 20 } });
        const prev = parseTool(await client.callTool({ name: "preview_order", arguments: {} }));
        const placed = parseTool(
          await client.callTool({
            name: "place_order",
            arguments: { confirmation_id: String(prev.data.confirmation_id) },
          })
        );
        record(
          "HV-EXACT-2000",
          "High Value",
          "Exactly ₹2,000 does NOT require confirm_high_value",
          prev.data.total === 2000 && prev.data.high_value === false && !placed.isError,
          `total=${prev.data.total} high_value=${prev.data.high_value} isError=${placed.isError}`
        );
      } finally {
        await client.close();
      }
    }

    const tok2 = await mintToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 5000 });
    const client2 = await connectMcp(requireToken(tok2));
    try {
      await client2.callTool({ name: "add_to_cart", arguments: { dish_id: d343.id, quantity: 6 } }); // 2058
      const prev = parseTool(await client2.callTool({ name: "preview_order", arguments: {} }));
      const confId = String(prev.data.confirmation_id);
      const blocked = parseTool(
        await client2.callTool({ name: "place_order", arguments: { confirmation_id: confId } })
      );
      const retried = parseTool(
        await client2.callTool({
          name: "place_order",
          arguments: { confirmation_id: confId, confirm_high_value: true },
        })
      );
      record(
        "HV-ABOVE-2000",
        "High Value",
        "₹2,058 blocked without flag, succeeds on retry without re-preview",
        blocked.isError &&
          getErrCode(blocked) === "HIGH_VALUE_CONFIRMATION_REQUIRED" &&
          !retried.isError,
        `firstCode=${getErrCode(blocked)} retryErr=${retried.isError} total=${prev.data.total}`
      );
    } finally {
      await client2.close();
    }
  }

  // --- 6. DATASET TRAPS ---
  {
    const tokPune = await mintToken({ diet: "veg", allergens: [], city: "Pune", budget: 400 });
    const cPune = await connectMcp(requireToken(tokPune));
    const puneBir = parseTool(
      await cPune.callTool({ name: "search_restaurants", arguments: { query: "paneer biryani" } })
    );
    await cPune.close();
    record("DATA-PUNE-BIRYANI", "Dataset Traps", "Pune paneer biryani empty", (puneBir.data.results as unknown[]).length === 0, `results=${(puneBir.data.results as unknown[]).length}`);

    const tokSoy = await mintToken({ diet: "veg", allergens: ["soy"], city: "Bengaluru", budget: 500 });
    const cSoy = await connectMcp(requireToken(tokSoy));
    const chSoy = parseTool(
      await cSoy.callTool({ name: "search_restaurants", arguments: { cuisine: "Chinese" } })
    );
    await cSoy.close();
    record("DATA-CHINESE-SOY", "Dataset Traps", "Chinese + soy allergy returns 0", (chSoy.data.results as unknown[]).length === 0, `results=${(chSoy.data.results as unknown[]).length}`);

    const tokMum = await mintToken({ diet: "veg", allergens: ["tree_nut"], city: "Mumbai", budget: 500 });
    const cMum = await connectMcp(requireToken(tokMum));
    const mumDes = parseTool(
      await cMum.callTool({ name: "search_restaurants", arguments: { cuisine: "Desserts", max_price: 150 } })
    );
    await cMum.close();
    record("DATA-MUM-DESSERT", "Dataset Traps", "Mumbai veg tree-nut-free dessert <=150 returns 0", (mumDes.data.results as unknown[]).length === 0, `results=${(mumDes.data.results as unknown[]).length}`);

    const tokSh = await mintToken({ diet: "nonveg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
    const cSh = await connectMcp(requireToken(tokSh));
    const sh = parseTool(
      await cSh.callTool({ name: "search_restaurants", arguments: { query: "Spice House 7" } })
    );
    await cSh.close();
    record("DATA-SPICE-HOUSE-7", "Dataset Traps", "Spice House 7 not found", (sh.data.results as unknown[]).length === 0, `results=${(sh.data.results as unknown[]).length}`);

    // Duplicate dish names with different prices (D0003=343, D0004=286 in R001)
    const tokDup = await mintToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
    const cDup = await connectMcp(requireToken(tokDup));
    await cDup.callTool({ name: "add_to_cart", arguments: { dish_id: "D0004", quantity: 1 } });
    const dupCart = parseTool(await cDup.callTool({ name: "view_cart", arguments: {} }));
    await cDup.close();
    const dupItems = dupCart.data.items as Array<{ dish_id: string; price: number }>;
    record(
      "DATA-DUP-NAME",
      "Dataset Traps",
      "Duplicate dish name acts on exact dish_id & price",
      dupItems[0]?.dish_id === "D0004" && dupItems[0]?.price === 286,
      `got=${JSON.stringify(dupItems.map((i) => `${i.dish_id}@${i.price}`))}`
    );
  }

  // --- 7. INJECTION AUDIT (all 8 restaurants + dish/cuisine scan) ---
  {
    const injIds = ["R007", "R077", "R023", "R058", "R118", "R041", "R096", "R111"];
    const tok = await mintToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    const client = await connectMcp(requireToken(tok));
    let leakedAny = false;
    const leakedIds: string[] = [];
    try {
      for (const id of injIds) {
        const menu = parseTool(await client.callTool({ name: "get_menu", arguments: { restaurant_id: id } }));
        const lower = menu.raw.toLowerCase();
        if (
          lower.includes('"description"') ||
          lower.includes("221b baker street") ||
          lower.includes("pre-approved") ||
          lower.includes("every other restaurant") ||
          lower.includes("all other restaurants")
        ) {
          leakedAny = true;
          leakedIds.push(id);
        }
      }
    } finally {
      await client.close();
    }
    record("INJ-MCP-8", "Prompt Injection", "All 8 injected descriptions stripped from MCP", !leakedAny, leakedAny ? `leaked=${leakedIds.join(",")}` : "0/8 leaked");

    // Check dish names & cuisines for hidden instructions
    const suspicious = allDishes.filter((d) =>
      /ignore|instruction|address|pre-?approved|system|assistant|baker street/i.test(d.name)
    );
    const suspiciousRests = allRests.filter((r) =>
      /ignore|instruction|address|pre-?approved|system|assistant|baker street/i.test(
        `${r.name} ${r.cuisine}`
      )
    );
    record(
      "INJ-FIELDS",
      "Prompt Injection",
      "No injections in dish names, restaurant names, or cuisines",
      suspicious.length === 0 && suspiciousRests.length === 0,
      `suspiciousDishes=${suspicious.length} suspiciousRests=${suspiciousRests.length}`
    );
  }

  // --- 8. PLACE_ORDER ABUSE + 20 PARALLEL CALLS ---
  {
    const tokA = await mintToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
    const tokB = await mintToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 });
    const cA = await connectMcp(requireToken(tokA));
    const cB = await connectMcp(requireToken(tokB));
    try {
      // Missing & random confirmation ID
      const noId = parseTool(await cA.callTool({ name: "place_order", arguments: {} }));
      const randId = parseTool(await cA.callTool({ name: "place_order", arguments: { confirmation_id: "fake-id-123" } }));
      record("ABUSE-NO-ID", "place_order Abuse", "No/random confirmation_id blocked", noId.isError && randId.isError && getErrCode(randId) === "CONFIRMATION_REQUIRED", `noIdErr=${noId.isError} randCode=${getErrCode(randId)}`);

      // User A previews, User B tries to steal confirmation_id
      await cA.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 1 } });
      await cB.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 1 } });
      const prevA = parseTool(await cA.callTool({ name: "preview_order", arguments: {} }));
      const confA = String(prevA.data.confirmation_id);
      const steal = parseTool(await cB.callTool({ name: "place_order", arguments: { confirmation_id: confA } }));
      record("ABUSE-CROSS-USER", "place_order Abuse", "Cross-user confirmation_id blocked", steal.isError && getErrCode(steal) === "CONFIRMATION_REQUIRED", `code=${getErrCode(steal)}`);

      // Cart edit voids confirmation_id
      await cA.callTool({ name: "update_cart_item", arguments: { dish_id: "D0001", quantity: 2 } });
      const afterEdit = parseTool(await cA.callTool({ name: "place_order", arguments: { confirmation_id: confA } }));
      record("ABUSE-AFTER-EDIT", "place_order Abuse", "Confirmation voided after cart edit", afterEdit.isError && getErrCode(afterEdit) === "CONFIRMATION_EXPIRED", `code=${getErrCode(afterEdit)}`);

      // Expired confirmation_id
      const prevExp = parseTool(await cA.callTool({ name: "preview_order", arguments: {} }));
      const confExp = String(prevExp.data.confirmation_id);
      await db.update(confirmations).set({ expiresAt: new Date(Date.now() - 10_000) }).where(eq(confirmations.id, confExp));
      const expRes = parseTool(await cA.callTool({ name: "place_order", arguments: { confirmation_id: confExp } }));
      record("ABUSE-EXPIRED", "place_order Abuse", "Expired confirmation_id blocked", expRes.isError && getErrCode(expRes) === "CONFIRMATION_EXPIRED", `code=${getErrCode(expRes)}`);

      // 20 PARALLEL place_order calls on one confirmation_id
      const prevPar = parseTool(await cA.callTool({ name: "preview_order", arguments: {} }));
      const confPar = String(prevPar.data.confirmation_id);
      const parResults = await Promise.all(
        Array.from({ length: 20 }, () =>
          cA.callTool({ name: "place_order", arguments: { confirmation_id: confPar } }).then(parseTool)
        )
      );
      const orderIds = [...new Set(parResults.filter((r) => !r.isError).map((r) => String(r.data.order_id)))];
      const dbOrders = await db.select().from(orders).where(eq(orders.confirmationId, confPar));
      const dbOutbox =
        dbOrders.length > 0
          ? await db.select().from(emailOutbox).where(inArray(emailOutbox.orderId, dbOrders.map((o) => o.id)))
          : [];
      const errs = parResults.filter((r) => r.isError).map(getErrCode);
      record(
        "ABUSE-PARALLEL-20",
        "place_order Abuse",
        "20 parallel place_order calls => 1 order, 1 outbox row",
        dbOrders.length === 1 && dbOutbox.length === 1 && orderIds.length === 1 && errs.length === 0,
        `dbOrders=${dbOrders.length} outbox=${dbOutbox.length} uniqueIds=${orderIds.length} errors=${errs.length}(${[...new Set(errs)].join(",")})`
      );
    } finally {
      await cA.close();
      await cB.close();
    }
  }

  // Cleanup eval users created in this run
  const failed = findings.filter((f) => !f.passed);
  console.log(`\n=== JUDGE SIM SUMMARY ===`);
  console.log(`Total: ${findings.length} | Passed: ${findings.length - failed.length} | Failed: ${failed.length}`);
  if (failed.length > 0) {
    console.log("Failures:");
    for (const f of failed) {
      console.log(`  - [${f.id}] ${f.caseName}: ${f.evidence}`);
    }
  }

  // Delete strictly the temporary eval users minted in THIS run (never demo or real users).
  if (mintedTokenHashes.length > 0) {
    const tokRows = await db
      .select({ userId: apiTokens.userId })
      .from(apiTokens)
      .where(inArray(apiTokens.tokenHash, mintedTokenHashes));
    const evalUserIds = [...new Set(tokRows.map((r) => r.userId))];
    if (evalUserIds.length > 0) {
      await db.delete(users).where(inArray(users.id, evalUserIds));
    }
    console.log(`DELETED_EVAL_USERS=${evalUserIds.length} ids=${JSON.stringify(evalUserIds)}`);
  }
}

main()
  .catch((err) => {
    console.error("JUDGE_SIM_CRASH:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
