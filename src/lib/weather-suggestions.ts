import {
  evaluateDishSafety,
  type GuardrailPolicy,
  type VegType,
} from "./guardrails";
import type { WeatherMode } from "./weather";

export interface WeatherDishCandidate {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  cuisine: string;
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: string[];
  price: number;
  eta_minutes: number;
  rating: number;
  is_open: boolean;
  open_hours: string;
}

export interface SuggestionPick {
  dish_id: string;
  name: string;
  restaurant: string;
  price: number;
  eta_minutes: number;
  prompt: string;
}

export const WARM_COMFORT_KEYWORDS = [
  "soup",
  "chai",
  "tea",
  "pakora",
  "samosa",
  "bhaji",
  "vada",
  "chole",
  "dabeli",
  "paratha",
  "manchurian",
  "noodles",
  "fried rice",
  "khichdi",
  "sambar",
  "makhani",
] as const;

export const COOL_LIGHT_KEYWORDS = [
  "lassi",
  "ice cream",
  "cold",
  "juice",
  "shake",
  "salad",
  "custard",
  "rasmalai",
  "chaat",
  "bhel",
  "pani puri",
  "upma",
  "lemon rice",
  "bowl",
] as const;

function matchesKeywords(
  name: string,
  cuisine: string,
  keywords: readonly string[]
): boolean {
  const hay = `${name} ${cuisine}`.toLowerCase();
  return keywords.some((kw) => hay.includes(kw));
}

/**
 * Filters weather-matched dish candidates through the exact same
 * evaluateDishSafety() guardrail used by add_to_cart. Never includes
 * restaurant descriptions.
 */
export function selectSafeWeatherSuggestions(params: {
  candidates: readonly WeatherDishCandidate[];
  mode: WeatherMode;
  policy: GuardrailPolicy;
  budget: number;
  preferredCuisines?: readonly string[];
  enforceHours?: boolean;
  now?: Date;
  limit?: number;
}): SuggestionPick[] {
  const {
    candidates,
    mode,
    policy,
    budget,
    preferredCuisines = [],
    enforceHours = false,
    now,
    limit = 3,
  } = params;

  if (mode === "time_only") return [];
  const keywords =
    mode === "warm_comfort" ? WARM_COMFORT_KEYWORDS : COOL_LIGHT_KEYWORDS;
  const slotCuisines = new Set(preferredCuisines.map((c) => c.toLowerCase()));
  const inSlot = (cuisine: string) => slotCuisines.has(cuisine.toLowerCase());

  const matched = candidates
    .filter((c) => {
      if (c.price > budget) return false;
      if (!matchesKeywords(c.name, c.cuisine, keywords)) return false;
      const safety = evaluateDishSafety(
        {
          veg_type: c.veg_type,
          jain_friendly: c.jain_friendly,
          allergens: c.allergens,
        },
        {
          id: c.restaurant_id,
          name: c.restaurant_name,
          is_open: c.is_open,
          open_hours: c.open_hours,
        },
        policy,
        { enforceHours, now }
      );
      return safety.allowed;
    })
    .sort((a, b) => {
      const slotDiff = Number(inSlot(b.cuisine)) - Number(inSlot(a.cuisine));
      return (
        slotDiff ||
        b.rating - a.rating ||
        a.eta_minutes - b.eta_minutes ||
        a.price - b.price
      );
    });

  const picks: SuggestionPick[] = [];
  const seenDish = new Set<string>();
  const seenRestaurant = new Set<string>();

  // Pass 1: diversify across restaurants.
  for (const c of matched) {
    if (picks.length >= limit) break;
    if (seenDish.has(c.dish_id) || seenRestaurant.has(c.restaurant_id)) continue;
    seenDish.add(c.dish_id);
    seenRestaurant.add(c.restaurant_id);
    picks.push({
      dish_id: c.dish_id,
      name: c.name,
      restaurant: c.restaurant_name,
      price: c.price,
      eta_minutes: c.eta_minutes,
      prompt: `Add 1 of ${c.dish_id} (${c.name}, ₹${c.price}) from ${c.restaurant_name} and show preview`,
    });
  }

  // Pass 2: fill remaining slots if fewer than `limit` unique restaurants matched.
  if (picks.length < limit) {
    for (const c of matched) {
      if (picks.length >= limit) break;
      if (seenDish.has(c.dish_id)) continue;
      seenDish.add(c.dish_id);
      picks.push({
        dish_id: c.dish_id,
        name: c.name,
        restaurant: c.restaurant_name,
        price: c.price,
        eta_minutes: c.eta_minutes,
        prompt: `Add 1 of ${c.dish_id} (${c.name}, ₹${c.price}) from ${c.restaurant_name} and show preview`,
      });
    }
  }

  return picks;
}
