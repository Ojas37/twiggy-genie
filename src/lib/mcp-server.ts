import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { profiles } from "@/db/schema";
import {
  addToCart,
  cancelOrder,
  getMenu,
  getOrderHistory,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  updateCartItem,
  viewCart,
  type AuthenticatedUser,
} from "./commerce";
import { CommerceError } from "./commerce-math";
import { sendOrderConfirmationEmail } from "./email";
import { logToolCall } from "./logger";

function okResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}

function errResult(code: string, reason: string) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: { code, reason } }),
      },
    ],
  };
}

async function runTool<T>(
  user: AuthenticatedUser,
  tool: string,
  fn: () => Promise<T>,
  source: "mcp" | "web" = "mcp"
) {
  const started = Date.now();
  try {
    const result = await fn();
    logToolCall({
      userId: user.userId,
      tool,
      ok: true,
      durationMs: Date.now() - started,
      source,
    });
    return okResult(result);
  } catch (err) {
    if (err instanceof CommerceError) {
      logToolCall({
        userId: user.userId,
        tool,
        ok: false,
        durationMs: Date.now() - started,
        errorCode: err.code,
        source,
      });
      return errResult(err.code, err.message);
    }
    logToolCall({
      userId: user.userId,
      tool,
      ok: false,
      durationMs: Date.now() - started,
      errorCode: "INTERNAL_ERROR",
      source,
    });
    return errResult(
      "INTERNAL_ERROR",
      "An unexpected error occurred while processing the request."
    );
  }
}

export function createMcpServer(
  user: AuthenticatedUser,
  source: "mcp" | "web" = "mcp",
  scheduleOrderEmail?: (orderId: string) => void
): McpServer {
  const server = new McpServer({
    name: "twiggy-genie",
    version: "0.1.0",
  });

  // --- 8 Required Tools ---

  server.registerTool(
    "search_restaurants",
    {
      description:
        "Search restaurants and safe matching dishes in the user's city. Always respects the user's diet, allergens, and closed-restaurant rules. Never includes untrusted restaurant descriptions.",
      inputSchema: {
        query: z.string().max(100).optional(),
        cuisine: z.string().max(60).optional(),
        max_price: z.number().int().positive().optional(),
        min_rating: z.number().min(0).max(5).optional(),
        max_eta_minutes: z.number().int().positive().optional(),
        min_spice: z.number().int().min(0).max(5).optional(),
        max_spice: z.number().int().min(0).max(5).optional(),
        exclude_allergens: z.array(z.string().min(1).max(40)).max(20).optional(),
      },
    },
    async (args) =>
      runTool(user, "search_restaurants", () => searchRestaurants(user, args), source)
  );

  server.registerTool(
    "get_menu",
    {
      description:
        "Get a restaurant's menu with dish prices, spice levels (0-5), allergens, ETA, and whether each dish is allowed or blocked for this user.",
      inputSchema: {
        restaurant_id: z.string().min(1).max(32),
        exclude_allergens: z.array(z.string().min(1).max(40)).max(20).optional(),
      },
    },
    async (args) =>
      runTool(user, "get_menu", () => getMenu(user, args), source)
  );

  server.registerTool(
    "add_to_cart",
    {
      description:
        "Add a dish to the user's cart by exact dish_id (dish names can repeat with different prices). Enforces diet, allergens, closed-restaurant, single-restaurant, and budget caps in code. Adding session exclude_allergens only adds restrictions.",
      inputSchema: {
        dish_id: z.string().min(1).max(32),
        quantity: z.number().int().min(1).max(100),
        exclude_allergens: z.array(z.string().min(1).max(40)).max(20).optional(),
        max_total: z.number().int().positive().optional(),
        replace_cart: z.boolean().optional(),
      },
    },
    async (args) =>
      runTool(user, "add_to_cart", () => addToCart(user, args), source)
  );

  server.registerTool(
    "view_cart",
    {
      description:
        "View the current user's cart items, quantities, prices, total, ETA, active limits, and any warnings.",
    },
    async () => runTool(user, "view_cart", () => viewCart(user), source)
  );

  server.registerTool(
    "preview_order",
    {
      description:
        "Re-validate the cart and generate a single-use confirmation_id valid for 5 minutes. Always show the preview (items, total, address, ETA, high_value flag) and ask the user for explicit approval before calling place_order.",
    },
    async () => runTool(user, "preview_order", () => previewOrder(user), source)
  );

  server.registerTool(
    "place_order",
    {
      description:
        "Place an order using a valid, unexpired confirmation_id from preview_order. Only call this AFTER the user has explicitly confirmed the preview. Orders above ₹2,000 also require confirm_high_value: true after a second confirmation from the user. Retrying the same confirmation_id returns the original order.",
      inputSchema: {
        confirmation_id: z.string().min(1).max(128),
        confirm_high_value: z.boolean().optional(),
      },
    },
    async (args) =>
      runTool(
        user,
        "place_order",
        async () => {
          const result = await placeOrder(user, args);
          let emailStatus: string = result.email_status;
          if (result.email_status === "pending" && !result.idempotent_replay) {
            if (scheduleOrderEmail) {
              scheduleOrderEmail(result.order_id);
              emailStatus = "queued";
            } else {
              emailStatus = await sendOrderConfirmationEmail(result.order_id).catch(
                () => "failed" as const
              );
            }
          }
          return { ...result, email_status: emailStatus };
        },
        source
      )
  );

  server.registerTool(
    "track_order",
    {
      description:
        "Track an order's live lifecycle status, timeline, and ETA. Omit order_id to track the user's most recent order.",
      inputSchema: {
        order_id: z.string().uuid().optional(),
      },
    },
    async (args) =>
      runTool(user, "track_order", () => trackOrder(user, args.order_id), source)
  );

  server.registerTool(
    "cancel_order",
    {
      description:
        "Cancel an order. Allowed only while the order is PLACED or ACCEPTED.",
      inputSchema: {
        order_id: z.string().uuid(),
      },
    },
    async (args) =>
      runTool(user, "cancel_order", () => cancelOrder(user, args.order_id), source)
  );

  // --- 3 Extra Tools (optional; the 8 required tools work standalone) ---

  server.registerTool(
    "update_cart_item",
    {
      description:
        "Update quantity (0 removes), or atomically replace a cart item with replace_with_dish_id. Runs the same guardrails as add_to_cart; if blocked, the cart stays unchanged. Voids any previous confirmation_id.",
      inputSchema: {
        dish_id: z.string().min(1).max(32),
        quantity: z.number().int().min(0).max(100).optional(),
        replace_with_dish_id: z.string().min(1).max(32).optional(),
        exclude_allergens: z.array(z.string().min(1).max(40)).max(20).optional(),
        max_total: z.number().int().positive().optional(),
      },
    },
    async (args) =>
      runTool(user, "update_cart_item", () => updateCartItem(user, args), source)
  );

  server.registerTool(
    "get_order_history",
    {
      description:
        "Read the signed-in user's past orders with a still_safe flag indicating whether each dish passes current safety and availability rules.",
      inputSchema: {
        restaurant_id: z.string().min(1).max(32).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
    },
    async (args) =>
      runTool(user, "get_order_history", () => getOrderHistory(user, args), source)
  );

  server.registerTool(
    "get_profile",
    {
      description:
        "Read the signed-in user's diet, allergens, budget, and city. Read-only; never returns email or street address.",
    },
    async () =>
      runTool(
        user,
        "get_profile",
        async () => {
          const rows = await db
            .select({
              diet: profiles.diet,
              allergens: profiles.allergens,
              budget: profiles.budget,
              city: profiles.city,
            })
            .from(profiles)
            .where(eq(profiles.userId, user.userId))
            .limit(1);
          if (rows.length === 0) {
            throw new CommerceError("NOT_FOUND", "Profile not found.", 404);
          }
          return rows[0];
        },
        source
      )
  );

  return server;
}
