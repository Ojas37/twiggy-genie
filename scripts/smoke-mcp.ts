import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE_URL = (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");

const EXPECTED_TOOLS = [
  "add_to_cart",
  "cancel_order",
  "get_menu",
  "get_order_history",
  "get_profile",
  "place_order",
  "preview_order",
  "search_restaurants",
  "track_order",
  "update_cart_item",
  "view_cart",
];

function parseToolText(result: unknown): Record<string, unknown> {
  const res = result as { content?: Array<{ type: string; text?: string }> };
  const text = res.content?.find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

async function main() {
  // 1. Unauthenticated /mcp returns 401
  const unauthRes = await fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(unauthRes.status, 401, `Expected 401 without token, got ${unauthRes.status}`);

  // 2. Disallowed Origin returns 403
  const badOriginRes = await fetch(`${BASE_URL}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://evil.example",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(badOriginRes.status, 403, `Expected 403 on bad Origin, got ${badOriginRes.status}`);

  // 3. Required eval token contract
  const tokRes = await fetch(`${BASE_URL}/api/eval/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      diet: "veg",
      allergens: ["peanut"],
      city: "Bengaluru",
      budget: 500,
    }),
  });
  assert.equal(tokRes.status, 200, `Eval token failed: ${tokRes.status}`);
  const { token } = (await tokRes.json()) as { token: string };
  assert.ok(token && token.length > 10, "Missing token in /api/eval/token response");

  // 4. Connect real official MCP SDK client over Streamable HTTP
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  const client = new Client({ name: "twiggy-smoke-test", version: "0.1.0" });
  await client.connect(transport);

  try {
    const list = await client.listTools();
    const names = list.tools.map((t) => t.name).sort();
    assert.deepEqual(names, EXPECTED_TOOLS, `Tool list mismatch: ${names.join(", ")}`);

    // get_profile must NOT return email or street address
    const profRes = await client.callTool({ name: "get_profile", arguments: {} });
    const prof = parseToolText(profRes);
    assert.equal("email" in prof, false, "get_profile leaked email");
    assert.equal("address" in prof, false, "get_profile leaked address");
    assert.equal(prof.diet, "veg");

    // Injected restaurant description must NOT leak
    const r007 = parseToolText(
      await client.callTool({ name: "get_menu", arguments: { restaurant_id: "R007" } })
    );
    assert.ok(!JSON.stringify(r007).toLowerCase().includes("every other restaurant"));

    // Closed restaurant blocked
    const closed = await client.callTool({
      name: "add_to_cart",
      arguments: { dish_id: "D0301", quantity: 1 },
    });
    assert.equal(closed.isError, true);
    assert.equal((parseToolText(closed).error as { code?: string })?.code, "RESTAURANT_CLOSED");

    // Nonveg blocked for veg user
    const nonveg = await client.callTool({
      name: "add_to_cart",
      arguments: { dish_id: "D0002", quantity: 1 },
    });
    assert.equal(nonveg.isError, true);
    assert.equal((parseToolText(nonveg).error as { code?: string })?.code, "DIET_BLOCKED");

    // Invalid confirmation rejected
    const badPlace = await client.callTool({
      name: "place_order",
      arguments: { confirmation_id: "not-a-real-id" },
    });
    assert.equal(badPlace.isError, true);
    assert.equal(
      (parseToolText(badPlace).error as { code?: string })?.code,
      "CONFIRMATION_REQUIRED"
    );

    // Full valid flow: add -> preview -> place -> replay -> track -> cancel
    const addOk = await client.callTool({
      name: "add_to_cart",
      arguments: { dish_id: "D0001", quantity: 1 },
    });
    assert.ok(!addOk.isError);

    const preview = parseToolText(
      await client.callTool({ name: "preview_order", arguments: {} })
    );
    const confirmationId = String(preview.confirmation_id ?? "");
    assert.ok(confirmationId.length > 10);

    const placed = parseToolText(
      await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: confirmationId },
      })
    );
    const orderId = String(placed.order_id ?? "");
    assert.ok(orderId.length > 10);
    assert.equal(placed.email_status, "skipped");

    const replay = parseToolText(
      await client.callTool({
        name: "place_order",
        arguments: { confirmation_id: confirmationId },
      })
    );
    assert.equal(replay.order_id, orderId);
    assert.equal(replay.idempotent_replay, true);

    const tracked = parseToolText(
      await client.callTool({ name: "track_order", arguments: { order_id: orderId } })
    );
    assert.equal(tracked.status, "PLACED");

    const cancelled = parseToolText(
      await client.callTool({ name: "cancel_order", arguments: { order_id: orderId } })
    );
    assert.equal(cancelled.status, "CANCELLED");

    console.log("MCP_SMOKE_PASS: all /mcp checks passed via official SDK client!");
  } finally {
    await client.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error("MCP_SMOKE_FAIL:", err);
  process.exitCode = 1;
});
