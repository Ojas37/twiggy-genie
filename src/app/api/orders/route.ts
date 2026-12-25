import { after, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getSessionUser, isAllowedOrigin } from "@/lib/auth";
import { getOrderHistory, placeOrder } from "@/lib/commerce";
import { CommerceError } from "@/lib/commerce-math";
import { sendOrderConfirmationEmail } from "@/lib/email";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const placeOrderSchema = z.object({
  confirmation_id: z.string().min(1).max(128),
  confirm_high_value: z.boolean().optional(),
});

export async function GET(req: NextRequest) {
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const limitParam = req.nextUrl.searchParams.get("limit");
  const limit = limitParam ? Number(limitParam) : 20;
  try {
    const history = await getOrderHistory(user, {
      limit: Number.isFinite(limit) ? limit : 20,
    });
    return NextResponse.json(history);
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status }
      );
    }
    return NextResponse.json({ error: "Failed to load orders." }, { status: 500 });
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
  const parsed = placeOrderSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: "CONFIRMATION_REQUIRED",
          reason: "confirmation_id is required.",
        },
      },
      { status: 400 }
    );
  }

  try {
    const result = await placeOrder(user, parsed.data);
    let emailStatus: string = result.email_status;
    if (result.email_status === "pending" && !result.idempotent_replay) {
      // Send outside the order response path; Next 16 after() keeps the serverless invocation alive until done.
      const orderId = result.order_id;
      after(async () => {
        await sendOrderConfirmationEmail(orderId).catch(() => {});
      });
      emailStatus = "queued";
    }
    return NextResponse.json(
      { ...result, email_status: emailStatus },
      { status: result.idempotent_replay ? 200 : 201 }
    );
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status }
      );
    }
    return NextResponse.json({ error: "Order failed." }, { status: 500 });
  }
}
