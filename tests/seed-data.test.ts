import { describe, expect, it } from "vitest";
import { computeCityCentroids, loadSeedData } from "../src/lib/seed-data";

describe("dataset integrity for seeding", () => {
  const { restaurants, dishes } = loadSeedData();

  it("loads 120 restaurants and 3,000 dishes with original IDs", () => {
    expect(restaurants).toHaveLength(120);
    expect(dishes).toHaveLength(3000);
    expect(restaurants[0].id).toBe("R001");
    expect(dishes[0].id).toBe("D0001");
  });

  it("keeps spice levels in 0..5 and includes 9 closed restaurants", () => {
    expect(dishes.every((d) => d.spice_level >= 0 && d.spice_level <= 5)).toBe(true);
    expect(dishes.some((d) => d.spice_level === 0)).toBe(true);
    expect(restaurants.filter((r) => !r.is_open)).toHaveLength(9);
  });

  it("has zero soy-free Chinese dishes and zero biryani dishes in Pune", () => {
    const restMap = new Map(restaurants.map((r) => [r.id, r]));
    const chineseSoyFree = dishes.filter(
      (d) => restMap.get(d.restaurant_id)?.cuisine === "Chinese" && !d.allergens.includes("soy")
    );
    const puneBiryani = dishes.filter(
      (d) =>
        restMap.get(d.restaurant_id)?.city === "Pune" &&
        d.name.toLowerCase().includes("biryani")
    );
    expect(chineseSoyFree).toHaveLength(0);
    expect(puneBiryani).toHaveLength(0);
  });

  it("computes centroids for all 6 cities", () => {
    const centroids = computeCityCentroids(restaurants);
    expect(Object.keys(centroids).sort()).toEqual([
      "Bengaluru",
      "Chennai",
      "Delhi",
      "Hyderabad",
      "Mumbai",
      "Pune",
    ]);
  });
});
