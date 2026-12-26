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

const restaurantSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  lat: z.number(),
  lng: z.number(),
  rating: z.number(),
  open_hours: z.string(),
  is_open: z.boolean(),
  price_band: z.number(),
});

const cartItemSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  quantity: z.number(),
  price: z.number(),
  line_total: z.number(),
  veg_type: z.string(),
  jain_friendly: z.boolean(),
  spice_level: z.number(),
  allergens: z.array(z.string()),
  prep_minutes: z.number(),
  owner_key: z.string().optional(),
  owner_label: z.string().optional(),
  is_host: z.boolean().optional(),
});

const cartSnapshotOutput = {
  restaurant: restaurantSchema.nullable(),
  items: z.array(cartItemSchema),
  total: z.number(),
  eta_minutes: z.number(),
  limits: z.object({
    profile_budget: z.number(),
    max_total: z.number().nullable(),
    blocked_allergens: z.array(z.string()),
    session_allergens: z.array(z.string()),
  }),
  warnings: z.array(z.string()),
  violations: z.array(
    z.object({
      dish_id: z.string(),
      name: z.string(),
      owner_label: z.string().optional(),
      reasons: z.array(z.object({ code: z.string(), reason: z.string() })),
    })
  ),
  version: z.number(),
  has_friend_items: z.boolean().optional(),
  group_order_id: z.string().nullable().optional(),
};

function okResult(data: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data,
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

async function runTool<T extends Record<string, unknown>>(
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
        "Search safe dishes in the user's city (enforces diet/allergens/open; no descriptions). Omit diet/spicy from query.",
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
      outputSchema: {
        city: z.string(),
        results: z.array(
          restaurantSchema.extend({
            eta_minutes: z.number(),
            matching_dishes: z.array(
              z.object({
                id: z.string(),
                name: z.string(),
                price: z.number(),
                veg_type: z.string(),
                jain_friendly: z.boolean(),
                spice_level: z.number(),
                allergens: z.array(z.string()),
                prep_minutes: z.number(),
                rating: z.number(),
                eta_minutes: z.number(),
              })
            ),
            total_matching_dishes: z.number(),
          })
        ),
        total_matching_restaurants: z.number().optional(),
        blocked_summary: z.string().nullable(),
      },
    },
    async (args) =>
      runTool(user, "search_restaurants", () => searchRestaurants(user, args), source)
  );

  server.registerTool(
    "get_menu",
    {
      description:
        "Get menu with dish_id, price, spice (0-5), allergens, ETA, allowed/blocked.",
      inputSchema: {
        restaurant_id: z.string().min(1).max(32),
        exclude_allergens: z.array(z.string().min(1).max(40)).max(20).optional(),
      },
      outputSchema: {
        restaurant: restaurantSchema,
        dishes: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            price: z.number(),
            veg_type: z.string(),
            jain_friendly: z.boolean(),
            spice_level: z.number(),
            allergens: z.array(z.string()),
            prep_minutes: z.number(),
            rating: z.number(),
            eta_minutes: z.number(),
            allowed: z.boolean(),
            blocked_reasons: z.array(
              z.object({ code: z.string(), reason: z.string() })
            ),
          })
        ),
      },
    },
    async (args) =>
      runTool(user, "get_menu", () => getMenu(user, args), source)
  );

  server.registerTool(
    "add_to_cart",
    {
      description:
        "Add by exact dish_id. Code enforces diet, allergens, open, single-restaurant, and budget caps. exclude_allergens only adds restrictions.",
      inputSchema: {
        dish_id: z.string().min(1).max(32),
        quantity: z.number().int().min(1).max(100),
        exclude_allergens: z.array(z.string().min(1).max(40)).max(20).optional(),
        max_total: z.number().int().positive().optional(),
        replace_cart: z.boolean().optional(),
      },
      outputSchema: cartSnapshotOutput,
    },
    async (args) =>
      runTool(user, "add_to_cart", () => addToCart(user, args), source)
  );

  server.registerTool(
    "view_cart",
    {
      description: "View cart items, total, ETA, limits, warnings.",
      outputSchema: cartSnapshotOutput,
    },
    async () => runTool(user, "view_cart", () => viewCart(user), source)
  );

  server.registerTool(
    "preview_order",
    {
      description:
        "Validate cart and return a 5m single-use confirmation_id. Show summary and get explicit user approval before place_order.",
      outputSchema: {
        confirmation_id: z.string(),
        expires_at: z.string(),
        restaurant: restaurantSchema,
        items: z.array(cartItemSchema),
        total: z.number(),
        address: z.string(),
        eta_minutes: z.number(),
        high_value: z.boolean(),
        warnings: z.array(z.string()),
      },
    },
    async () => runTool(user, "preview_order", () => previewOrder(user), source)
  );

  server.registerTool(
    "place_order",
    {
      description:
        "Place order with confirmation_id from preview_order AFTER explicit user yes. Above ₹2,000 requires confirm_high_value: true after 2nd yes. Idempotent.",
      inputSchema: {
        confirmation_id: z.string().min(1).max(128),
        confirm_high_value: z.boolean().optional(),
      },
      outputSchema: {
        order_id: z.string(),
        status: z.string(),
        total: z.number(),
        eta_minutes: z.number(),
        address: z.string(),
        restaurant: restaurantSchema.optional(),
        items: z.array(
          z.object({
            dish_id: z.string(),
            name: z.string(),
            price: z.number(),
            quantity: z.number(),
          })
        ),
        email_status: z.string(),
        idempotent_replay: z.boolean(),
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
      description: "Track order status, timeline, ETA (omit order_id for latest).",
      inputSchema: {
        order_id: z.string().uuid().optional(),
      },
      outputSchema: {
        order_id: z.string(),
        status: z.string(),
        can_cancel: z.boolean(),
        timeline: z.array(
          z.object({ status: z.string(), at: z.string(), reached: z.boolean() })
        ),
        eta_minutes: z.number(),
        total: z.number(),
        address: z.string(),
        placed_at: z.string(),
        cancelled_at: z.string().nullable(),
        restaurant: restaurantSchema.nullable(),
        items: z.array(
          z.object({
            dish_id: z.string(),
            name: z.string(),
            price: z.number(),
            quantity: z.number(),
          })
        ),
      },
    },
    async (args) =>
      runTool(user, "track_order", () => trackOrder(user, args.order_id), source)
  );

  server.registerTool(
    "cancel_order",
    {
      description: "Cancel order (PLACED or ACCEPTED only).",
      inputSchema: {
        order_id: z.string().uuid(),
      },
      outputSchema: {
        order_id: z.string(),
        status: z.string(),
        cancelled_at: z.string(),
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
        "Set qty (0 removes) or swap via replace_with_dish_id; same guardrails. Voids confirmation_id.",
      inputSchema: {
        dish_id: z.string().min(1).max(32),
        quantity: z.number().int().min(0).max(100).optional(),
        replace_with_dish_id: z.string().min(1).max(32).optional(),
        exclude_allergens: z.array(z.string().min(1).max(40)).max(20).optional(),
        max_total: z.number().int().positive().optional(),
      },
      outputSchema: cartSnapshotOutput,
    },
    async (args) =>
      runTool(user, "update_cart_item", () => updateCartItem(user, args), source)
  );

  server.registerTool(
    "get_order_history",
    {
      description: "Past orders with still_safe flags per dish.",
      inputSchema: {
        restaurant_id: z.string().min(1).max(32).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      outputSchema: {
        orders: z.array(
          z.object({
            order_id: z.string(),
            restaurant: restaurantSchema.nullable(),
            status: z.string(),
            total: z.number(),
            placed_at: z.string(),
            items: z.array(
              z.object({
                dish_id: z.string(),
                name: z.string(),
                price: z.number(),
                quantity: z.number(),
                still_safe: z.boolean(),
                unsafe_reasons: z.array(
                  z.object({ code: z.string(), reason: z.string() })
                ),
              })
            ),
          })
        ),
      },
    },
    async (args) =>
      runTool(user, "get_order_history", () => getOrderHistory(user, args), source)
  );

  server.registerTool(
    "get_profile",
    {
      description: "Read diet, allergens, budget, city (no email/address).",
      outputSchema: {
        diet: z.string(),
        allergens: z.array(z.string()),
        budget: z.number(),
        city: z.string(),
      },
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
