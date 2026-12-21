import { desc, eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { apiTokens } from "@/db/schema";
import {
  createApiToken,
  getClientIp,
  getSessionUser,
  isAllowedOrigin,
} from "@/lib/auth";
import { checkRateLimit } from "@/lib/rate-limit";

const createTokenSchema = z.object({
  label: z.string().trim().min(1).max(64).optional(),
});

export async function GET(req: NextRequest) {
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const rows = await db
    .select({
      id: apiTokens.id,
      label: apiTokens.label,
      expiresAt: apiTokens.expiresAt,
      revokedAt: apiTokens.revokedAt,
      createdAt: apiTokens.createdAt,
    })
    .from(apiTokens)
    .where(eq(apiTokens.userId, user.userId))
    .orderBy(desc(apiTokens.createdAt));

  return NextResponse.json({
    tokens: rows.map((t) => ({
      id: t.id,
      label: t.label,
      expires_at: t.expiresAt?.toISOString() ?? null,
      revoked_at: t.revokedAt?.toISOString() ?? null,
      created_at: t.createdAt.toISOString(),
    })),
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

  const rl = checkRateLimit(
    `token:${user.userId}:${getClientIp(req)}`,
    20,
    60 * 60 * 1000
  );
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many tokens created recently. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  const body = await req.json().catch(() => ({}));
  const parsed = createTokenSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid token request." }, { status: 400 });
  }

  const created = await createApiToken(user.userId, parsed.data.label);
  return NextResponse.json(
    {
      id: created.id,
      label: created.label,
      token: created.token,
      expires_at: created.expiresAt,
    },
    { status: 201 }
  );
}
