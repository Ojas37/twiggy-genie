import { and, count, eq, gt, isNull, or } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { apiTokens, profiles, users } from "@/db/schema";
import {
  generateApiToken,
  getCityDefaultCoords,
  getClientIp,
  hashApiToken,
} from "@/lib/auth";
import {
  normalizeAllergen,
  normalizeDiet,
} from "@/lib/guardrails";
import {
  checkRateLimit,
  EVAL_COUNT_CACHE_MS,
  getEvalTokenRateLimit,
  isEvalUserCapReached,
} from "@/lib/rate-limit";

const EVAL_USER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 16_384;

let cachedEvalCount: { value: number; expiresAtMs: number } | null = null;

async function countActiveEvalUsers(): Promise<number> {
  const nowMs = Date.now();
  if (cachedEvalCount && cachedEvalCount.expiresAtMs > nowMs) {
    return cachedEvalCount.value;
  }
  const now = new Date(nowMs);
  const rows = await db
    .select({ total: count() })
    .from(users)
    .where(
      and(
        eq(users.isEval, true),
        or(isNull(users.expiresAt), gt(users.expiresAt, now))
      )
    );
  const total = Number(rows[0]?.total ?? 0);
  cachedEvalCount = { value: total, expiresAtMs: nowMs + EVAL_COUNT_CACHE_MS };
  return total;
}

const evalTokenSchema = z.object({
  diet: z.string().min(1).max(40),
  allergens: z.array(z.string().min(1).max(40)).max(20).default([]),
  city: z.string().min(1).max(64),
  budget: z.number().int().min(50).max(50000).optional(),
});

export async function POST(req: NextRequest) {
  const limit = getEvalTokenRateLimit();
  const rl = checkRateLimit(`eval-token:${getClientIp(req)}`, limit, 60 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Rate limit exceeded for eval token creation." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return NextResponse.json(
      { error: "Request body too large (max 16 KB)." },
      { status: 413 }
    );
  }

  const rawText = await req.text().catch(() => "");
  if (Buffer.byteLength(rawText, "utf8") > MAX_BODY_BYTES) {
    return NextResponse.json(
      { error: "Request body too large (max 16 KB)." },
      { status: 413 }
    );
  }

  let body: unknown = null;
  try {
    body = JSON.parse(rawText);
  } catch {
    body = null;
  }

  const parsed = evalTokenSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid eval profile payload.", issues: parsed.error.issues },
      { status: 400 }
    );
  }

  const activeEvalUsers = await countActiveEvalUsers();
  if (isEvalUserCapReached(activeEvalUsers)) {
    return NextResponse.json(
      { error: "Eval user capacity temporarily reached. Please retry later." },
      { status: 503 }
    );
  }

  const normalizedDiet = normalizeDiet(parsed.data.diet);
  if (!normalizedDiet) {
    return NextResponse.json(
      {
        error: `Unknown diet "${parsed.data.diet}". Supported: veg, jain, eggetarian, nonveg (aliases such as vegetarian, non-veg accepted).`,
      },
      { status: 400 }
    );
  }

  const cityCoords = await getCityDefaultCoords(parsed.data.city);
  if (!cityCoords) {
    return NextResponse.json(
      {
        error: `Unknown city "${parsed.data.city}". Supported cities: Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune.`,
      },
      { status: 400 }
    );
  }

  const expiresAt = new Date(Date.now() + EVAL_USER_TTL_MS);
  const rawToken = generateApiToken();
  const tokenHash = hashApiToken(rawToken);

  // Never 400 on unknown allergen strings in /api/eval/token: map known aliases to
  // canonical names and preserve unknown non-empty tokens safely in lowercase so matching
  // dishes are still blocked if tagged with that allergen.
  const allergenSet = new Set<string>();
  for (const raw of parsed.data.allergens) {
    const mapped = normalizeAllergen(raw);
    if (mapped) {
      allergenSet.add(mapped);
    } else {
      const cleaned = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
      if (cleaned) allergenSet.add(cleaned);
    }
  }
  const normalizedAllergens = [...allergenSet].sort();

  await db.transaction(async (tx) => {
    const [createdUser] = await tx
      .insert(users)
      .values({
        email: null,
        passwordHash: null,
        emailVerified: false,
        isEval: true,
        expiresAt,
      })
      .returning({ id: users.id });

    await tx.insert(profiles).values({
      userId: createdUser.id,
      city: cityCoords.city,
      address: `City centre, ${cityCoords.city}`,
      lat: cityCoords.lat,
      lng: cityCoords.lng,
      diet: normalizedDiet,
      allergens: normalizedAllergens,
      budget: parsed.data.budget ?? 500,
    });

    await tx.insert(apiTokens).values({
      userId: createdUser.id,
      label: "eval",
      tokenHash,
      expiresAt,
    });
  });

  // Required contract response shape: {"token": "..."}
  return NextResponse.json({ token: rawToken });
}
