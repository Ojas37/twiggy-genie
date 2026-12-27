import "dotenv/config";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { closeDb, db } from "../src/db";
import { apiTokens, users } from "../src/db/schema";
import { hashApiToken } from "../src/lib/auth";

const BASE = (process.env.APP_URL || "http://localhost:3001").replace(/\/$/, "");
const LABEL = process.env.BENCH_LABEL || "current";
const N = Number(process.env.BENCH_N || 30);

function pct(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return Math.round(sorted[idx] * 10) / 10;
}

function summarize(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    n: sorted.length,
    min: Math.round((sorted[0] ?? 0) * 10) / 10,
    p50: pct(sorted, 50),
    p95: pct(sorted, 95),
    max: Math.round((sorted[sorted.length - 1] ?? 0) * 10) / 10,
    mean: Math.round((sum / Math.max(1, sorted.length)) * 10) / 10,
  };
}

function extractJson(res: unknown): Record<string, unknown> {
  const r = res as {
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  if (r.isError) {
    throw new Error(`MCP tool error: ${JSON.stringify(r.content ?? r)}`);
  }
  if (r.structuredContent) return r.structuredContent;
  const text = r.content?.find((c) => c.type === "text")?.text;
  if (!text) throw new Error(`Empty MCP response: ${JSON.stringify(r)}`);
  return JSON.parse(text) as Record<string, unknown>;
}

async function main() {
  const tokenRes = await fetch(`${BASE}/api/eval/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      budget: 5000,
    }),
  });
  if (!tokenRes.ok) {
    throw new Error(`eval/token failed: ${tokenRes.status} ${await tokenRes.text()}`);
  }
  const { token } = (await tokenRes.json()) as { token?: string };
  if (typeof token !== "string" || token.length < 10) {
    throw new Error(`eval/token missing token field: ${JSON.stringify({ token })}`);
  }

  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: {
      headers: { Authorization: `Bearer ${token}` },
    },
  });
  const client = new Client({ name: "twiggy-bench", version: "1.0.0" });
  await client.connect(transport);

  try {
    const search = extractJson(
      await client.callTool({ name: "search_restaurants", arguments: { max_price: 400 } })
    );
    const restaurantsList = (search.results ?? []) as Array<{
      matching_dishes?: Array<{ id: string; price: number }>;
    }>;
    const dishId = restaurantsList.find((r) => (r.matching_dishes?.length ?? 0) > 0)
      ?.matching_dishes?.[0]?.id;
    if (!dishId) {
      throw new Error(`No dishes returned from search_restaurants: ${JSON.stringify(search).slice(0, 400)}`);
    }

    // 2 warmup cycles
    for (let w = 0; w < 2; w += 1) {
      extractJson(
        await client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: dishId, quantity: 1 },
        })
      );
      const prev = extractJson(
        await client.callTool({ name: "preview_order", arguments: {} })
      );
      extractJson(
        await client.callTool({
          name: "place_order",
          arguments: { confirmation_id: String(prev.confirmation_id) },
        })
      );
    }

    const addTimes: number[] = [];
    const placeTimes: number[] = [];

    for (let i = 0; i < N; i += 1) {
      const t0 = performance.now();
      extractJson(
        await client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: dishId, quantity: 1 },
        })
      );
      addTimes.push(performance.now() - t0);

      const prev = extractJson(
        await client.callTool({ name: "preview_order", arguments: {} })
      );

      const t1 = performance.now();
      extractJson(
        await client.callTool({
          name: "place_order",
          arguments: { confirmation_id: String(prev.confirmation_id) },
        })
      );
      placeTimes.push(performance.now() - t1);
    }

    console.log(
      JSON.stringify(
        {
          label: LABEL,
          base: BASE,
          dish_id: dishId,
          add_to_cart_ms: summarize(addTimes),
          place_order_ms: summarize(placeTimes),
        },
        null,
        2
      )
    );
  } finally {
    await client.close().catch(() => {});
    const [tokRow] = await db
      .select({ userId: apiTokens.userId })
      .from(apiTokens)
      .where(eq(apiTokens.tokenHash, hashApiToken(token)))
      .limit(1);
    if (tokRow) {
      await db.delete(users).where(eq(users.id, tokRow.userId));
    }
    await closeDb();
  }
}

main().catch((err) => {
  console.error("BENCH_FAIL:", err);
  process.exitCode = 1;
});
