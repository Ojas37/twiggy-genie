import { eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { profiles } from "@/db/schema";
import { getSessionUser } from "@/lib/auth";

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

  return NextResponse.json({
    user: {
      id: user.userId,
      email: user.email,
      email_verified: user.emailVerified,
    },
    profile: rows[0] ?? null,
  });
}
