import { eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { profiles } from "@/db/schema";
import { getCityDefaultCoords, getSessionUser, isAllowedOrigin } from "@/lib/auth";
import { CANONICAL_ALLERGENS, DIET_VALUES, parseAllergenList } from "@/lib/guardrails";

const profileUpdateSchema = z.object({
  city: z.string().min(1).max(64).optional(),
  address: z.string().min(1).max(255).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  diet: z.enum(DIET_VALUES).optional(),
  allergens: z.array(z.string().min(1).max(40)).max(20).optional(),
  budget: z.number().int().min(50).max(50000).optional(),
});

export async function GET(req: NextRequest) {
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const rows = await db
    .select({
      city: profiles.city,
      address: profiles.address,
      lat: profiles.lat,
      lng: profiles.lng,
      diet: profiles.diet,
      allergens: profiles.allergens,
      budget: profiles.budget,
    })
    .from(profiles)
    .where(eq(profiles.userId, user.userId))
    .limit(1);

  if (rows.length === 0) {
    return NextResponse.json({ error: "Profile not found." }, { status: 404 });
  }

  return NextResponse.json({ profile: rows[0] });
}

export async function PUT(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return NextResponse.json({ error: "Invalid origin." }, { status: 403 });
  }

  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const body = await req.json().catch(() => null);
  const parsed = profileUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid profile fields.", issues: parsed.error.issues },
      { status: 400 }
    );
  }

  const existingRows = await db
    .select()
    .from(profiles)
    .where(eq(profiles.userId, user.userId))
    .limit(1);

  if (existingRows.length === 0) {
    return NextResponse.json({ error: "Profile not found." }, { status: 404 });
  }
  const current = existingRows[0];

  let nextCity = current.city;
  let nextLat = parsed.data.lat ?? current.lat;
  let nextLng = parsed.data.lng ?? current.lng;

  if (parsed.data.city) {
    const cityCoords = await getCityDefaultCoords(parsed.data.city);
    if (!cityCoords) {
      return NextResponse.json(
        { error: `Unknown city "${parsed.data.city}".` },
        { status: 400 }
      );
    }
    nextCity = cityCoords.city;
    if (parsed.data.lat === undefined) nextLat = cityCoords.lat;
    if (parsed.data.lng === undefined) nextLng = cityCoords.lng;
  }

  let nextAllergens = current.allergens;
  if (parsed.data.allergens) {
    const parsedAllergens = parseAllergenList(parsed.data.allergens);
    if (!parsedAllergens.ok) {
      return NextResponse.json(
        {
          error: `Unknown allergen(s): ${parsedAllergens.unknown.join(", ")}. Supported: ${CANONICAL_ALLERGENS.join(", ")}.`,
        },
        { status: 400 }
      );
    }
    nextAllergens = parsedAllergens.allergens;
  }

  const [updated] = await db
    .update(profiles)
    .set({
      city: nextCity,
      address: parsed.data.address?.trim() ?? current.address,
      lat: nextLat,
      lng: nextLng,
      diet: parsed.data.diet ?? current.diet,
      allergens: nextAllergens,
      budget: parsed.data.budget ?? current.budget,
      updatedAt: new Date(),
    })
    .where(eq(profiles.userId, user.userId))
    .returning({
      city: profiles.city,
      address: profiles.address,
      lat: profiles.lat,
      lng: profiles.lng,
      diet: profiles.diet,
      allergens: profiles.allergens,
      budget: profiles.budget,
    });

  return NextResponse.json({ profile: updated });
}
