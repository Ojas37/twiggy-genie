import { eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import { db } from "@/db";
import { profiles } from "@/db/schema";
import { getSessionUser } from "@/lib/auth";
import { searchRestaurants } from "@/lib/commerce";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export interface TimeSlotInfo {
  slot: "breakfast" | "lunch" | "snack" | "dinner" | "late_night";
  greeting: string;
  label: string;
  preferredCuisines: string[];
}

export function getIstTimeSlot(now: Date = new Date()): TimeSlotInfo {
  // IST is UTC + 5:30 (330 minutes)
  const istMinutes = ((now.getUTCHours() * 60 + now.getUTCMinutes()) + 330) % (24 * 60);
  if (istMinutes >= 300 && istMinutes < 660) {
    return {
      slot: "breakfast",
      greeting: "Good morning",
      label: "Breakfast picks",
      preferredCuisines: ["South Indian", "Bakery", "Street Food"],
    };
  }
  if (istMinutes >= 660 && istMinutes < 930) {
    return {
      slot: "lunch",
      greeting: "Good afternoon",
      label: "Lunch picks",
      preferredCuisines: ["North Indian", "South Indian", "Biryani"],
    };
  }
  if (istMinutes >= 930 && istMinutes < 1140) {
    return {
      slot: "snack",
      greeting: "Evening snack time",
      label: "Quick snack picks",
      preferredCuisines: ["Street Food", "Chinese", "South Indian"],
    };
  }
  if (istMinutes >= 1140 && istMinutes < 1380) {
    return {
      slot: "dinner",
      greeting: "Good evening",
      label: "Dinner picks",
      preferredCuisines: ["North Indian", "Biryani", "Chinese"],
    };
  }
  return {
    slot: "late_night",
    greeting: "Late-night craving?",
    label: "Late-night safe picks",
    preferredCuisines: ["Street Food", "Chinese", "North Indian"],
  };
}

export async function GET(req: NextRequest) {
  const user = await getSessionUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const slotInfo = getIstTimeSlot();
  const [profile] = await db
    .select({ budget: profiles.budget, city: profiles.city })
    .from(profiles)
    .where(eq(profiles.userId, user.userId))
    .limit(1);

  const budget = profile?.budget ?? 500;
  const picks: Array<{
    dish_id: string;
    name: string;
    restaurant: string;
    price: number;
    eta_minutes: number;
    prompt: string;
  }> = [];
  const seenDishIds = new Set<string>();

  for (const cuisine of slotInfo.preferredCuisines) {
    if (picks.length >= 3) break;
    const res = await searchRestaurants(user, { cuisine, max_price: budget });
    for (const r of res.results) {
      const d = r.matching_dishes[0];
      if (!d || seenDishIds.has(d.id)) continue;
      seenDishIds.add(d.id);
      picks.push({
        dish_id: d.id,
        name: d.name,
        restaurant: r.name,
        price: d.price,
        eta_minutes: d.eta_minutes,
        prompt: `Add 1 of ${d.id} (${d.name}, ₹${d.price}) from ${r.name} and show preview`,
      });
      break;
    }
  }

  if (picks.length < 3) {
    const fallback = await searchRestaurants(user, { max_price: budget });
    for (const r of fallback.results) {
      for (const d of r.matching_dishes) {
        if (picks.length >= 3) break;
        if (seenDishIds.has(d.id)) continue;
        seenDishIds.add(d.id);
        picks.push({
          dish_id: d.id,
          name: d.name,
          restaurant: r.name,
          price: d.price,
          eta_minutes: d.eta_minutes,
          prompt: `Add 1 of ${d.id} (${d.name}, ₹${d.price}) from ${r.name} and show preview`,
        });
      }
      if (picks.length >= 3) break;
    }
  }

  return NextResponse.json({
    slot: slotInfo.slot,
    greeting: slotInfo.greeting,
    label: slotInfo.label,
    city: profile?.city ?? "Bengaluru",
    suggestions: picks,
  });
}
