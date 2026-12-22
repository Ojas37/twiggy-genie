import { and, eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { users } from "@/db/schema";
import { parseEmailVerifyToken } from "@/lib/email";

export async function GET(req: NextRequest) {
  const token = req.nextUrl.searchParams.get("token") ?? "";
  const parsed = parseEmailVerifyToken(token);
  if (!parsed) {
    return NextResponse.json(
      { error: "Invalid or expired verification link." },
      { status: 400 }
    );
  }

  const updated = await db
    .update(users)
    .set({ emailVerified: true })
    .where(
      and(eq(users.id, parsed.userId), eq(users.email, parsed.email))
    )
    .returning({ id: users.id });

  if (updated.length === 0) {
    return NextResponse.json({ error: "Account not found." }, { status: 404 });
  }

  const redirectUrl = new URL("/?verified=1", req.nextUrl.origin);
  return NextResponse.redirect(redirectUrl);
}
