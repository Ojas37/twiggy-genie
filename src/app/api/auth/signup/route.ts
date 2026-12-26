import { eq } from "drizzle-orm";
import { after, NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { profiles, users } from "@/db/schema";
import {
  getCityDefaultCoords,
  getClientIp,
  hashPassword,
  isAllowedOrigin,
  setSessionCookie,
} from "@/lib/auth";
import { CANONICAL_ALLERGENS, DIET_VALUES, parseAllergenList } from "@/lib/guardrails";
import { sendVerificationEmail } from "@/lib/email";
import { checkRateLimit } from "@/lib/rate-limit";

const signupSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(8).max(128),
  city: z.string().min(1).max(64).default("Bengaluru"),
  address: z.string().min(1).max(255).optional(),
  diet: z.enum(DIET_VALUES).default("veg"),
  allergens: z.array(z.string().min(1).max(40)).max(20).default([]),
  budget: z.number().int().min(50).max(50000).default(500),
});

export async function POST(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }

  const rl = checkRateLimit(`signup:${getClientIp(req)}`, 20, 60 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Too many signup attempts. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  const body = await req.json().catch(() => null);
  const parsed = signupSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid signup details.", issues: parsed.error.issues },
      { status: 400 }
    );
  }

  const email = parsed.data.email.trim().toLowerCase();
  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (existing.length > 0) {
    return NextResponse.json(
      { error: "An account with this email already exists." },
      { status: 409 }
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

  const parsedAllergens = parseAllergenList(parsed.data.allergens);
  if (!parsedAllergens.ok) {
    return NextResponse.json(
      {
        error: `Unknown allergen(s): ${parsedAllergens.unknown.join(", ")}. Supported: ${CANONICAL_ALLERGENS.join(", ")}.`,
      },
      { status: 400 }
    );
  }
  const passwordHash = await hashPassword(parsed.data.password);
  const normalizedAllergens = parsedAllergens.allergens;

  const user = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(users)
      .values({
        email,
        passwordHash,
        emailVerified: false,
        isEval: false,
      })
      .returning({ id: users.id, email: users.email });

    await tx.insert(profiles).values({
      userId: created.id,
      city: cityCoords.city,
      address: parsed.data.address?.trim() || `City centre, ${cityCoords.city}`,
      lat: cityCoords.lat,
      lng: cityCoords.lng,
      diet: parsed.data.diet,
      allergens: normalizedAllergens,
      budget: parsed.data.budget,
    });

    return created;
  });

  const res = NextResponse.json(
    {
      user: {
        id: user.id,
        email: user.email,
        email_verified: false,
      },
    },
    { status: 201 }
  );
  if (user.email) {
    const userId = user.id;
    const emailAddr = user.email;
    after(async () => {
      await sendVerificationEmail(userId, emailAddr).catch(() => {});
    });
  }
  setSessionCookie(res, user.id, 1);
  return res;
}
