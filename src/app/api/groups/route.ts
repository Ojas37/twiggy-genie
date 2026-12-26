import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getClientIp, getSessionUser, isAllowedOrigin } from "@/lib/auth";
import { CommerceError } from "@/lib/commerce-math";
import { createGroupOrder, listHostGroups } from "@/lib/groups";
import { checkRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const createSchema = z.object({
  restaurant_id: z.string().min(1).max(32),
});

export async function GET(req: NextRequest) {
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const res = await listHostGroups(user);
  return NextResponse.json(res, {
    headers: { "Referrer-Policy": "no-referrer" },
  });
}

export async function POST(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const ipRl = checkRateLimit(`grp-create-ip:${getClientIp(req)}`, 20, 60 * 60 * 1000);
  if (!ipRl.allowed) {
    return NextResponse.json(
      { error: { code: "RATE_LIMITED", reason: "Too many group orders created. Try again later." } },
      { status: 429, headers: { "Retry-After": String(ipRl.retryAfterSeconds) } }
    );
  }
  const userRl = checkRateLimit(`grp-create-u:${user.userId}`, 10, 60 * 60 * 1000);
  if (!userRl.allowed) {
    return NextResponse.json(
      { error: { code: "RATE_LIMITED", reason: "Too many group orders created for this account." } },
      { status: 429, headers: { "Retry-After": String(userRl.retryAfterSeconds) } }
    );
  }

  const body = await req.json().catch(() => null);
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: { code: "BAD_REQUEST", reason: "restaurant_id is required." } },
      { status: 400 }
    );
  }

  try {
    const created = await createGroupOrder(user, parsed.data.restaurant_id);
    return NextResponse.json(created, {
      status: 201,
      headers: { "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" },
    });
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status }
      );
    }
    return NextResponse.json(
      { error: { code: "INTERNAL_ERROR", reason: "Could not create group order." } },
      { status: 500 }
    );
  }
}
