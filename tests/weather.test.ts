import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  describeWmoCode,
  formatCombinedGreeting,
  formatCombinedLabel,
  formatWeatherReason,
  getWeather,
  getWeatherMode,
  resetWeatherCache,
  WEATHER_CACHE_TTL_MS,
} from "../src/lib/weather";
import {
  selectSafeWeatherSuggestions,
  type WeatherDishCandidate,
} from "../src/lib/weather-suggestions";

const baseCandidates: WeatherDishCandidate[] = [
  {
    dish_id: "D1001",
    name: "Hot Tomato Soup",
    restaurant_id: "R001",
    restaurant_name: "Soup Spot",
    cuisine: "Chinese",
    veg_type: "veg",
    jain_friendly: false,
    allergens: ["peanut"], // Must be blocked for peanut-allergic user!
    price: 150,
    eta_minutes: 20,
    rating: 4.9,
    is_open: true,
    open_hours: "09:00-23:00",
  },
  {
    dish_id: "D1002",
    name: "Vada Pav (Regular)",
    restaurant_id: "R002",
    restaurant_name: "Street Corner",
    cuisine: "Street Food",
    veg_type: "veg",
    jain_friendly: false,
    allergens: ["gluten"],
    price: 90,
    eta_minutes: 18,
    rating: 4.5,
    is_open: true,
    open_hours: "09:00-23:00",
  },
  {
    dish_id: "D1003",
    name: "Pav Bhaji (Closed)",
    restaurant_id: "R003",
    restaurant_name: "Closed Kitchen",
    cuisine: "Street Food",
    veg_type: "veg",
    jain_friendly: false,
    allergens: ["dairy"],
    price: 110,
    eta_minutes: 15,
    rating: 4.8,
    is_open: false,
    open_hours: "09:00-23:00",
  },
  {
    dish_id: "D1004",
    name: "Mango Lassi (Peanut garnish)",
    restaurant_id: "R004",
    restaurant_name: "Cool Bar",
    cuisine: "Beverages",
    veg_type: "veg",
    jain_friendly: true,
    allergens: ["dairy", "peanut"], // Must be blocked in heat for peanut allergy!
    price: 120,
    eta_minutes: 15,
    rating: 4.9,
    is_open: true,
    open_hours: "09:00-23:00",
  },
  {
    dish_id: "D1005",
    name: "Fruit Custard (Regular)",
    restaurant_id: "R005",
    restaurant_name: "Sweet Spot",
    cuisine: "Dessert",
    veg_type: "veg",
    jain_friendly: true,
    allergens: ["dairy"],
    price: 140,
    eta_minutes: 20,
    rating: 4.4,
    is_open: true,
    open_hours: "09:00-23:00",
  },
  {
    dish_id: "D1006",
    name: "Grilled Chicken Bowl",
    restaurant_id: "R006",
    restaurant_name: "Fit Kitchen",
    cuisine: "Healthy",
    veg_type: "nonveg",
    jain_friendly: false,
    allergens: [],
    price: 250,
    eta_minutes: 22,
    rating: 4.6,
    is_open: true,
    open_hours: "09:00-23:00",
  },
  {
    dish_id: "D1007",
    name: "Sprouts Chaat (Regular)",
    restaurant_id: "R007",
    restaurant_name: "Chaat Point",
    cuisine: "Street Food",
    veg_type: "veg",
    jain_friendly: true,
    allergens: [],
    price: 100,
    eta_minutes: 16,
    rating: 4.3,
    is_open: true,
    open_hours: "09:00-23:00",
  },
];

describe("weather mode mapping and formatting", () => {
  it("maps rain, cool (<20), hot (>33), and mild weather accurately", () => {
    expect(getWeatherMode(null)).toBe("time_only");
    expect(
      getWeatherMode({ temp_c: 24, is_raining: true, condition: "Rainy", source: "open-meteo" })
    ).toBe("warm_comfort");
    expect(
      getWeatherMode({ temp_c: 19.5, is_raining: false, condition: "Clear", source: "open-meteo" })
    ).toBe("warm_comfort");
    expect(
      getWeatherMode({ temp_c: 33.5, is_raining: false, condition: "Clear", source: "open-meteo" })
    ).toBe("cool_light");
    expect(
      getWeatherMode({ temp_c: 26, is_raining: false, condition: "Clear", source: "open-meteo" })
    ).toBe("time_only");
  });

  it("formats readable reason strings and WMO codes", () => {
    expect(
      formatWeatherReason("Mumbai", {
        temp_c: 24.2,
        is_raining: true,
        condition: "Rainy",
        source: "open-meteo",
      })
    ).toBe("Rainy in Mumbai, 24°C");
    expect(
      formatWeatherReason("Delhi", {
        temp_c: 17.6,
        is_raining: false,
        condition: "Foggy",
        source: "open-meteo",
      })
    ).toBe("Cool in Delhi, 18°C");
    expect(
      formatWeatherReason("Chennai", {
        temp_c: 35.8,
        is_raining: false,
        condition: "Clear",
        source: "open-meteo",
      })
    ).toBe("Hot in Chennai, 36°C");
    expect(
      formatWeatherReason("Bengaluru", {
        temp_c: 25,
        is_raining: false,
        condition: "Clear",
        source: "open-meteo",
      })
    ).toBeNull();
    expect(describeWmoCode(61)).toBe("Rainy");
    expect(describeWmoCode(95)).toBe("Thunderstorm");
    expect(describeWmoCode(0)).toBe("Clear");
  });

  it("formats combined time-of-day and weather greetings and labels", () => {
    expect(formatCombinedGreeting("Good evening", "Bengaluru", null)).toBe(
      "Good evening"
    );
    expect(
      formatCombinedGreeting("Good evening", "Mumbai", {
        temp_c: 24.2,
        is_raining: true,
        condition: "Rainy",
        source: "open-meteo",
      })
    ).toBe("Good evening — rainy, 24°C in Mumbai");
    expect(
      formatCombinedGreeting("Late-night craving?", "Delhi", {
        temp_c: 16.8,
        is_raining: false,
        condition: "Foggy",
        source: "open-meteo",
      })
    ).toBe("Late-night craving — cool, 17°C in Delhi");
    expect(
      formatCombinedGreeting("Good afternoon", "Chennai", {
        temp_c: 35.6,
        is_raining: false,
        condition: "Clear",
        source: "open-meteo",
      })
    ).toBe("Good afternoon — hot, 36°C in Chennai");
    expect(
      formatCombinedGreeting("Good evening", "Bengaluru", {
        temp_c: 26.4,
        is_raining: false,
        condition: "Overcast",
        source: "open-meteo",
      })
    ).toBe("Good evening — overcast, 26°C in Bengaluru");

    expect(formatCombinedLabel("Dinner picks", null)).toBe("Dinner picks");
    expect(
      formatCombinedLabel("Dinner picks", {
        temp_c: 24,
        is_raining: true,
        condition: "Rainy",
        source: "open-meteo",
      })
    ).toBe("Rainy dinner picks");
    expect(
      formatCombinedLabel("Breakfast picks", {
        temp_c: 18,
        is_raining: false,
        condition: "Foggy",
        source: "open-meteo",
      })
    ).toBe("Cool breakfast picks");
    expect(
      formatCombinedLabel("Lunch picks", {
        temp_c: 36,
        is_raining: false,
        condition: "Clear",
        source: "open-meteo",
      })
    ).toBe("Hot lunch picks");
    expect(
      formatCombinedLabel("Quick snack picks", {
        temp_c: 26,
        is_raining: false,
        condition: "Overcast",
        source: "open-meteo",
      })
    ).toBe("Quick snack picks");
  });
});

describe("selectSafeWeatherSuggestions guardrails", () => {
  it("never returns peanut dishes, closed restaurants, or nonveg dishes for a peanut-allergic veg user in rain", () => {
    const picks = selectSafeWeatherSuggestions({
      candidates: baseCandidates,
      mode: "warm_comfort",
      policy: { diet: "veg", profileAllergens: ["peanut"] },
      budget: 500,
    });
    expect(picks.map((p) => p.dish_id)).toEqual(["D1002"]);
  });

  it("never returns peanut or nonveg dishes in extreme heat (>33°C)", () => {
    const picks = selectSafeWeatherSuggestions({
      candidates: baseCandidates,
      mode: "cool_light",
      policy: { diet: "veg", profileAllergens: ["peanut"] },
      budget: 500,
    });
    const ids = picks.map((p) => p.dish_id);
    expect(ids).not.toContain("D1004"); // peanut garnish
    expect(ids).not.toContain("D1006"); // nonveg
    expect(ids).toEqual(["D1005", "D1007"]);
  });

  it("respects budget caps and returns empty list when mode is time_only", () => {
    expect(
      selectSafeWeatherSuggestions({
        candidates: baseCandidates,
        mode: "cool_light",
        policy: { diet: "veg", profileAllergens: [] },
        budget: 110,
      }).map((p) => p.dish_id)
    ).toEqual(["D1007"]);
    expect(
      selectSafeWeatherSuggestions({
        candidates: baseCandidates,
        mode: "time_only",
        policy: { diet: "nonveg", profileAllergens: [] },
        budget: 500,
      })
    ).toEqual([]);
  });

  it("prefers weather-matched dishes that also match the current IST time-slot cuisines", () => {
    const picks = selectSafeWeatherSuggestions({
      candidates: baseCandidates,
      mode: "cool_light",
      policy: { diet: "veg", profileAllergens: ["peanut"] },
      budget: 500,
      // D1007 (rating 4.3, Street Food) should outrank D1005 (rating 4.4, Dessert) during snack slot.
      preferredCuisines: ["Street Food"],
    });
    expect(picks.map((p) => p.dish_id)).toEqual(["D1007", "D1005"]);
  });
});

describe("getWeather helper", () => {
  beforeEach(() => {
    resetWeatherCache();
  });

  it("parses Open-Meteo response, caches for 30 min, and sends only lat/lng", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toContain("api.open-meteo.com");
      expect(url).toContain("latitude=19.076");
      expect(url).toContain("longitude=72.8777");
      expect(url).not.toContain("email");
      return new Response(
        JSON.stringify({
          current: {
            temperature_2m: 24.4,
            rain: 1.2,
            precipitation: 1.2,
            weather_code: 61,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const first = await getWeather("Mumbai", {
      coords: { lat: 19.076, lng: 72.8777 },
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: 1_000,
    });
    expect(first).toEqual({
      temp_c: 24.4,
      is_raining: true,
      condition: "Rainy",
      source: "open-meteo",
    });

    // Cached inside 30 min TTL — no second network call.
    const second = await getWeather("Mumbai", {
      coords: { lat: 19.076, lng: 72.8777 },
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: 1_000 + WEATHER_CACHE_TTL_MS - 1,
    });
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Expired after 30 min TTL — refetches.
    await getWeather("Mumbai", {
      coords: { lat: 19.076, lng: 72.8777 },
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: 1_000 + WEATHER_CACHE_TTL_MS + 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never throws when Open-Meteo fails or returns non-200", async () => {
    const failingFetch = vi.fn(async () => {
      throw new Error("timeout");
    });
    expect(
      await getWeather("Bengaluru", {
        coords: { lat: 12.97, lng: 77.59 },
        fetchImpl: failingFetch as unknown as typeof fetch,
      })
    ).toBeNull();

    const badStatusFetch = vi.fn(async () => new Response("error", { status: 503 }));
    expect(
      await getWeather("Delhi", {
        coords: { lat: 28.61, lng: 77.2 },
        fetchImpl: badStatusFetch as unknown as typeof fetch,
      })
    ).toBeNull();
  });
});
