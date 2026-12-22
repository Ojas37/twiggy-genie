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
import { CANONICAL_ALLERGENS, DIET_VALUES, parseAllergenList } from "@/lib/guardrails";
import { checkRateLimit } from "@/lib/rate-limit";

const EVAL_USER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const evalTokenSchema = z.object({
  diet: z.enum(DIET_VALUES),
  allergens: z.array(z.string().min(1).max(40)).max(20).default([]),
  city: z.string().min(1).max(64),
  budget: z.number().int().min(50).max(50000).optional(),
});

export async function POST(req: NextRequest) {
  const rl = checkRateLimit(`eval-token:${getClientIp(req)}`, 120, 60 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Rate limit exceeded for eval token creation." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  const body = await req.json().catch(() => null);
  const parsed = evalTokenSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid eval profile payload.", issues: parsed.error.issues },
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
  const parsedAllergens = parseAllergenList(parsed.data.allergens);
  if (!parsedAllergens.ok) {
    return NextResponse.json(
      {
        error: `Unknown allergen(s): ${parsedAllergens.unknown.join(", ")}. Supported: ${CANONICAL_ALLERGENS.join(", ")} (common aliases such as peanuts, groundnut, milk, prawn, wheat, nuts are accepted).`,
      },
      { status: 400 }
    );
  }
  const normalizedAllergens = parsedAllergens.allergens;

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
      diet: parsed.data.diet,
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
