import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getSessionUser, isAllowedOrigin } from "@/lib/auth";
import { CommerceError } from "@/lib/commerce-math";
import { checkoutGroupOrder } from "@/lib/groups";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const checkoutSchema = z
  .object({
    replace_cart: z.boolean().optional(),
  })
  .optional();

export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const { id } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  const parsed = checkoutSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: { code: "BAD_REQUEST", reason: "Invalid checkout payload." } },
      { status: 400 }
    );
  }
  try {
    const res = await checkoutGroupOrder(id, user, parsed.data ?? {});
    return NextResponse.json(res, { headers: { "Referrer-Policy": "no-referrer" } });
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status }
      );
    }
    return NextResponse.json({ error: "Checkout failed." }, { status: 500 });
  }
}
