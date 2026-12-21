import "dotenv/config";
import bcrypt from "bcryptjs";
import { eq, sql } from "drizzle-orm";
import { db, pgClient } from "./index";
import { dishes, profiles, restaurants, users } from "./schema";
import { computeCityCentroids, loadSeedData } from "../lib/seed-data";
import type { Diet } from "../lib/guardrails";

const DEMO_USERS: Array<{
  email: string;
  password: string;
  city: string;
  diet: Diet;
  allergens: string[];
  budget: number;
}> = [
  {
    email: "veg@demo.test",
    password: process.env.DEMO_PASSWORD ?? "twiggy-demo-123",
    city: "Bengaluru",
    diet: "veg",
    allergens: ["peanut"],
    budget: 500,
  },
  {
    email: "jain@demo.test",
    password: process.env.DEMO_PASSWORD ?? "twiggy-demo-123",
    city: "Mumbai",
    diet: "jain",
    allergens: [],
    budget: 500,
  },
  {
    email: "nonveg@demo.test",
    password: process.env.DEMO_PASSWORD ?? "twiggy-demo-123",
    city: "Hyderabad",
    diet: "nonveg",
    allergens: [],
    budget: 700,
  },
];

async function seed() {
  const { restaurants: restRows, dishes: dishRows } = loadSeedData();
  const centroids = computeCityCentroids(restRows);

  console.log(`Seeding ${restRows.length} restaurants...`);
  await db
    .insert(restaurants)
    .values(
      restRows.map((r) => ({
        id: r.id,
        name: r.name,
        city: r.city,
        cuisine: r.cuisine,
        description: r.description,
        lat: r.lat,
        lng: r.lng,
        rating: r.rating,
        openHours: r.open_hours,
        isOpen: r.is_open,
        priceBand: r.price_band,
      }))
    )
    .onConflictDoUpdate({
      target: restaurants.id,
      set: {
        name: sql`excluded.name`,
        city: sql`excluded.city`,
        cuisine: sql`excluded.cuisine`,
        description: sql`excluded.description`,
        lat: sql`excluded.lat`,
        lng: sql`excluded.lng`,
        rating: sql`excluded.rating`,
        openHours: sql`excluded.open_hours`,
        isOpen: sql`excluded.is_open`,
        priceBand: sql`excluded.price_band`,
      },
    });

  console.log(`Seeding ${dishRows.length} dishes...`);
  const chunkSize = 250;
  for (let i = 0; i < dishRows.length; i += chunkSize) {
    const chunk = dishRows.slice(i, i + chunkSize);
    await db
      .insert(dishes)
      .values(
        chunk.map((d) => ({
          id: d.id,
          restaurantId: d.restaurant_id,
          name: d.name,
          vegType: d.veg_type,
          jainFriendly: d.jain_friendly,
          spiceLevel: d.spice_level,
          allergens: d.allergens,
          price: d.price,
          prepMinutes: d.prep_minutes,
          rating: d.rating,
        }))
      )
      .onConflictDoUpdate({
        target: dishes.id,
        set: {
          restaurantId: sql`excluded.restaurant_id`,
          name: sql`excluded.name`,
          vegType: sql`excluded.veg_type`,
          jainFriendly: sql`excluded.jain_friendly`,
          spiceLevel: sql`excluded.spice_level`,
          allergens: sql`excluded.allergens`,
          price: sql`excluded.price`,
          prepMinutes: sql`excluded.prep_minutes`,
          rating: sql`excluded.rating`,
        },
      });
  }

  console.log(`Seeding ${DEMO_USERS.length} demo accounts...`);
  for (const demo of DEMO_USERS) {
    const centroid = centroids[demo.city];
    const passwordHash = await bcrypt.hash(demo.password, 10);

    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, demo.email))
      .limit(1);

    let userId: string;
    if (existing.length > 0) {
      userId = existing[0].id;
      await db
        .update(users)
        .set({ passwordHash, emailVerified: false, isEval: false })
        .where(eq(users.id, userId));
    } else {
      const [inserted] = await db
        .insert(users)
        .values({
          email: demo.email,
          passwordHash,
          emailVerified: false,
          isEval: false,
        })
        .returning({ id: users.id });
      userId = inserted.id;
    }

    await db
      .insert(profiles)
      .values({
        userId,
        city: demo.city,
        address: `City centre, ${demo.city}`,
        lat: centroid.lat,
        lng: centroid.lng,
        diet: demo.diet,
        allergens: demo.allergens,
        budget: demo.budget,
      })
      .onConflictDoUpdate({
        target: profiles.userId,
        set: {
          city: sql`excluded.city`,
          address: sql`excluded.address`,
          lat: sql`excluded.lat`,
          lng: sql`excluded.lng`,
          diet: sql`excluded.diet`,
          allergens: sql`excluded.allergens`,
          budget: sql`excluded.budget`,
          updatedAt: new Date(),
        },
      });
  }

  console.log("Seed complete.");
}

seed()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pgClient.end();
  });
