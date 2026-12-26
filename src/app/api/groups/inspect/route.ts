import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getClientIp, isAllowedOrigin } from "@/lib/auth";
import { CommerceError } from "@/lib/commerce-math";
import { inspectGroupByToken } from "@/lib/groups";
import { checkRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const inspectSchema = z.object({
  token: z.string().min(16).max(128),
});

export async function POST(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }
  const rl = checkRateLimit(`grp-inspect-ip:${getClientIp(req)}`, 60, 60 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: { code: "RATE_LIMITED", reason: "Too many requests. Please wait." } },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  const body = await req.json().catch(() => null);
  const parsed = inspectSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: { code: "NOT_FOUND", reason: "Group order link is invalid." } },
      { status: 404, headers: { "Referrer-Policy": "no-referrer" } }
    );
  }

  try {
    const info = await inspectGroupByToken(parsed.data.token);
    return NextResponse.json(info, {
      headers: { "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" },
    });
  } catch (err) {
    if (err instanceof CommerceError) {
      return NextResponse.json(
        { error: { code: err.code, reason: err.message } },
        { status: err.status, headers: { "Referrer-Policy": "no-referrer" } }
      );
    }
    return NextResponse.json(
      { error: { code: "INTERNAL_ERROR", reason: "Could not load group order." } },
      { status: 500, headers: { "Referrer-Policy": "no-referrer" } }
    );
  }
}
