import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getClientIp, isAllowedOrigin } from "@/lib/auth";
import { CommerceError } from "@/lib/commerce-math";
import { hashGroupSecret, joinGroupByToken, setGuestCookie } from "@/lib/groups";
import { checkRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const joinSchema = z.object({
  token: z.string().min(16).max(128),
  display_name: z.string().min(1).max(64),
  diet: z.string().min(1).max(40),
  allergens: z.array(z.string().min(1).max(40)).max(20).default([]),
});

export async function POST(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }

  const ipRl = checkRateLimit(`grp-join-ip:${getClientIp(req)}`, 30, 60 * 60 * 1000);
  if (!ipRl.allowed) {
    return NextResponse.json(
      { error: { code: "RATE_LIMITED", reason: "Too many join attempts. Try again later." } },
      { status: 429, headers: { "Retry-After": String(ipRl.retryAfterSeconds) } }
    );
  }

  const body = await req.json().catch(() => null);
  const parsed = joinSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: { code: "BAD_REQUEST", reason: "Please enter a valid name, diet, and allergens." } },
      { status: 400, headers: { "Referrer-Policy": "no-referrer" } }
    );
  }

  // Rate-limit by hashed token (never store raw token in rate-limit keys or logs).
  const groupRl = checkRateLimit(
    `grp-join-g:${hashGroupSecret(parsed.data.token).slice(0, 16)}`,
    40,
    60 * 60 * 1000
  );
  if (!groupRl.allowed) {
    return NextResponse.json(
      { error: { code: "RATE_LIMITED", reason: "Too many join attempts for this group." } },
      { status: 429, headers: { "Retry-After": String(groupRl.retryAfterSeconds) } }
    );
  }

  try {
    const joined = await joinGroupByToken(parsed.data.token, parsed.data);
    const res = NextResponse.json(
      {
        group_id: joined.group_id,
        participant_id: joined.participant_id,
        display_name: joined.display_name,
        diet: joined.diet,
        allergens: joined.allergens,
      },
      {
        status: 201,
        headers: { "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" },
      }
    );
    setGuestCookie(res, joined.group_id, joined.guest_secret, joined.expires_at);
    return res;
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status, headers: { "Referrer-Policy": "no-referrer" } }
      );
    }
    return NextResponse.json(
      { error: { code: "INTERNAL_ERROR", reason: "Could not join group order." } },
      { status: 500, headers: { "Referrer-Policy": "no-referrer" } }
    );
  }
}
