import { and, asc, eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { profiles, restaurants } from "@/db/schema";
import { getSessionUser } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const [profile] = await db
    .select({ city: profiles.city })
    .from(profiles)
    .where(eq(profiles.userId, user.userId))
    .limit(1);
  if (!profile) {
    return NextResponse.json({ restaurants: [] });
  }
  // Never select description.
  const rows = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      cuisine: restaurants.cuisine,
      rating: restaurants.rating,
      price_band: restaurants.priceBand,
    })
    .from(restaurants)
    .where(and(eq(restaurants.city, profile.city), eq(restaurants.isOpen, true)))
    .orderBy(asc(restaurants.name));

  return NextResponse.json({ city: profile.city, restaurants: rows });
}
