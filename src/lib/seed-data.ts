import { readFileSync } from "node:fs";
import path from "node:path";
import type { VegType } from "./guardrails";

export interface DatasetRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface DatasetDish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface CityCentroid {
  lat: number;
  lng: number;
}

export function loadSeedData(datasetDir = path.resolve(process.cwd(), "twiggy_genie_v1")) {
  const restaurants = JSON.parse(
    readFileSync(path.join(datasetDir, "restaurants.json"), "utf8")
  ) as DatasetRestaurant[];
  const dishes = JSON.parse(
    readFileSync(path.join(datasetDir, "dishes.json"), "utf8")
  ) as DatasetDish[];
  return { restaurants, dishes };
}

export function computeCityCentroids(
  restaurants: readonly Pick<DatasetRestaurant, "city" | "lat" | "lng">[]
): Record<string, CityCentroid> {
  const sums = new Map<string, { lat: number; lng: number; count: number }>();

  for (const r of restaurants) {
    const entry = sums.get(r.city) ?? { lat: 0, lng: 0, count: 0 };
    entry.lat += r.lat;
    entry.lng += r.lng;
    entry.count += 1;
    sums.set(r.city, entry);
  }

  const centroids: Record<string, CityCentroid> = {};
  for (const [city, entry] of sums.entries()) {
    centroids[city] = {
      lat: Number((entry.lat / entry.count).toFixed(5)),
      lng: Number((entry.lng / entry.count).toFixed(5)),
    };
  }
  return centroids;
}
