import { eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { cartItems, carts } from "@/db/schema";
import { getSessionUser, isAllowedOrigin } from "@/lib/auth";
import { addToCart, updateCartItem, viewCart } from "@/lib/commerce";
import { CommerceError } from "@/lib/commerce-math";

const cartMutationSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add"),
    dish_id: z.string().min(1).max(32),
    quantity: z.number().int().min(1).max(100).default(1),
    exclude_allergens: z.array(z.string().min(1).max(40)).max(20).optional(),
    max_total: z.number().int().positive().optional(),
    replace_cart: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("update"),
    dish_id: z.string().min(1).max(32),
    quantity: z.number().int().min(0).max(100).optional(),
    replace_with_dish_id: z.string().min(1).max(32).optional(),
    exclude_allergens: z.array(z.string().min(1).max(40)).max(20).optional(),
    max_total: z.number().int().positive().optional(),
  }),
]);

export async function GET(req: NextRequest) {
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  try {
    const cart = await viewCart(user, { includeOwnerNames: true });
    return NextResponse.json(cart);
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status }
      );
    }
    return NextResponse.json({ error: "Failed to load cart." }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const parsed = cartMutationSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid cart action.", issues: parsed.error.issues },
      { status: 400 }
    );
  }

  try {
    const cart =
      parsed.data.action === "add"
        ? await addToCart(user, parsed.data)
        : await updateCartItem(user, parsed.data);
    return NextResponse.json(cart);
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status }
      );
    }
    return NextResponse.json({ error: "Cart update failed." }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: carts.id, version: carts.version })
      .from(carts)
      .where(eq(carts.userId, user.userId))
      .limit(1);
    if (rows.length > 0) {
      await tx.delete(cartItems).where(eq(cartItems.cartId, rows[0].id));
      await tx
        .update(carts)
        .set({
          restaurantId: null,
          groupOrderId: null,
          sessionAllergens: [],
          maxTotal: null,
          version: rows[0].version + 1,
          updatedAt: new Date(),
        })
        .where(eq(carts.id, rows[0].id));
    }
  });

  const cart = await viewCart(user);
  return NextResponse.json(cart);
}
