import { eq, sql } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { users } from "@/db/schema";
import { clearSessionCookie, getSessionUser, isAllowedOrigin } from "@/lib/auth";

export async function POST(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }

  const user = await getSessionUser(req).catch(() => null);
  if (user) {
    // Bump token_version so any previously captured session cookie is revoked immediately.
    await db
      .update(users)
      .set({ tokenVersion: sql`${users.tokenVersion} + 1` })
      .where(eq(users.id, user.userId))
      .catch(() => {});
  }

  const res = NextResponse.json({ ok: true });
  clearSessionCookie(res);
  return res;
}
