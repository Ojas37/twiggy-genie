import { NextResponse, type NextRequest } from "next/server";
import { getClientIp, getSessionUser, isAllowedOrigin } from "@/lib/auth";
import { sendVerificationEmail } from "@/lib/email";
import { checkRateLimit } from "@/lib/rate-limit";

export async function POST(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }
  const user = await getSessionUser(req);
  if (!user || !user.email) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  if (user.emailVerified) {
    return NextResponse.json({ ok: true, already_verified: true });
  }
  if (user.email.endsWith(".test")) {
    return NextResponse.json(
      { error: "Demo .test accounts cannot receive email. Sign up with a real email." },
      { status: 400 }
    );
  }

  const rl = checkRateLimit(
    `verify-resend:${user.userId}:${getClientIp(req)}`,
    5,
    15 * 60 * 1000
  );
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Please wait a few minutes before requesting another verification email." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  const result = await sendVerificationEmail(user.userId, user.email);
  if (result === "rate_limited") {
    return NextResponse.json(
      {
        error:
          "A verification email was already sent recently. Limit is 1 per address per hour.",
      },
      { status: 429, headers: { "Retry-After": "3600" } }
    );
  }
  return NextResponse.json({ ok: result === "sent", status: result });
}
