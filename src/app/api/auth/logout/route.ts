import { NextResponse, type NextRequest } from "next/server";
import { clearSessionCookie, isAllowedOrigin } from "@/lib/auth";

export async function POST(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }

  const res = NextResponse.json({ ok: true });
  clearSessionCookie(res);
  return res;
}
