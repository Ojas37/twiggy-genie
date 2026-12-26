import { getCityDefaultCoords, normalizeCityName } from "./auth";

export interface WeatherInfo {
  temp_c: number;
  is_raining: boolean;
  condition: string;
  source: "open-meteo";
}

export type WeatherMode = "warm_comfort" | "cool_light" | "time_only";

export const WEATHER_CACHE_TTL_MS = 30 * 60 * 1000;
export const WEATHER_TIMEOUT_MS = 3_000;

interface CacheEntry {
  value: WeatherInfo;
  expiresAt: number;
}

/**
 * In-memory 30-minute cache keyed by normalized city name (6 cities max).
 * Chosen over Postgres because weather is purely advisory, requires no schema
 * migration or extra DB round trip on empty chat loads, and safely falls back
 * to time-of-day suggestions on cold starts.
 */
const weatherCache = new Map<string, CacheEntry>();

const WMO_RAIN_CODES = new Set([
  51, 53, 55, 56, 57, // drizzle
  61, 63, 65, 66, 67, // rain
  80, 81, 82, // rain showers
  95, 96, 99, // thunderstorm
]);

export function describeWmoCode(code: number): string {
  if (code === 0) return "Clear";
  if (code === 1 || code === 2) return "Partly cloudy";
  if (code === 3) return "Overcast";
  if (code === 45 || code === 48) return "Foggy";
  if (code >= 51 && code <= 57) return "Drizzle";
  if (code >= 61 && code <= 67) return "Rainy";
  if (code >= 71 && code <= 77) return "Snow";
  if (code >= 80 && code <= 82) return "Showers";
  if (code >= 95 && code <= 99) return "Thunderstorm";
  return "Cloudy";
}

export function getWeatherMode(weather: WeatherInfo | null): WeatherMode {
  if (!weather) return "time_only";
  if (weather.is_raining || weather.temp_c < 20) return "warm_comfort";
  if (weather.temp_c > 33) return "cool_light";
  return "time_only";
}

export function formatWeatherReason(
  city: string,
  weather: WeatherInfo | null
): string | null {
  const mode = getWeatherMode(weather);
  if (!weather || mode === "time_only") return null;
  const rounded = Math.round(weather.temp_c);
  if (weather.is_raining) {
    return `Rainy in ${city}, ${rounded}°C`;
  }
  if (weather.temp_c < 20) {
    return `Cool in ${city}, ${rounded}°C`;
  }
  return `Hot in ${city}, ${rounded}°C`;
}

export function formatCombinedGreeting(
  slotGreeting: string,
  city: string,
  weather: WeatherInfo | null
): string {
  if (!weather) return slotGreeting;
  const base = slotGreeting.replace(/[!?]+$/, "").trim();
  const rounded = Math.round(weather.temp_c);
  const tag = weather.is_raining
    ? "rainy"
    : weather.temp_c < 20
      ? "cool"
      : weather.temp_c > 33
        ? "hot"
        : weather.condition.toLowerCase();
  return `${base} — ${tag}, ${rounded}°C in ${city}`;
}

export function formatCombinedLabel(
  baseLabel: string,
  weather: WeatherInfo | null
): string {
  if (!weather) return baseLabel;
  const mode = getWeatherMode(weather);
  if (mode === "time_only") return baseLabel;
  const prefix = weather.is_raining
    ? "Rainy"
    : weather.temp_c < 20
      ? "Cool"
      : "Hot";
  return `${prefix} ${baseLabel.toLowerCase()}`;
}

export function resetWeatherCache(): void {
  weatherCache.clear();
}

export async function getWeather(
  city: string,
  options?: {
    coords?: { lat: number; lng: number };
    fetchImpl?: typeof fetch;
    now?: number;
  }
): Promise<WeatherInfo | null> {
  const now = options?.now ?? Date.now();
  const key = normalizeCityName(city);
  if (!key) return null;

  const cached = weatherCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.value;
  }

  try {
    const coords = options?.coords ?? (await getCityDefaultCoords(city));
    if (!coords) return null;

    // Privacy: send ONLY the city's centroid lat/lng — never any user email, address, or profile.
    const url = new URL("https://api.open-meteo.com/v1/forecast");
    url.searchParams.set("latitude", String(coords.lat));
    url.searchParams.set("longitude", String(coords.lng));
    url.searchParams.set(
      "current",
      "temperature_2m,rain,precipitation,weather_code"
    );
    url.searchParams.set("timezone", "Asia/Kolkata");

    const fetchFn = options?.fetchImpl ?? fetch;
    const res = await fetchFn(url.toString(), {
      method: "GET",
      signal: AbortSignal.timeout(WEATHER_TIMEOUT_MS),
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return null;

    const json = (await res.json()) as {
      current?: {
        temperature_2m?: unknown;
        rain?: unknown;
        precipitation?: unknown;
        weather_code?: unknown;
      };
    };

    const current = json.current;
    if (!current || typeof current.temperature_2m !== "number" || !Number.isFinite(current.temperature_2m)) {
      return null;
    }

    const code =
      typeof current.weather_code === "number" && Number.isFinite(current.weather_code)
        ? current.weather_code
        : 0;
    const rainMm = typeof current.rain === "number" ? current.rain : 0;
    const precipMm = typeof current.precipitation === "number" ? current.precipitation : 0;
    const isRaining = rainMm > 0 || precipMm > 0 || WMO_RAIN_CODES.has(code);

    const info: WeatherInfo = {
      temp_c: Number(current.temperature_2m.toFixed(1)),
      is_raining: isRaining,
      condition: isRaining && code < 51 ? "Rainy" : describeWmoCode(code),
      source: "open-meteo",
    };

    weatherCache.set(key, {
      value: info,
      expiresAt: now + WEATHER_CACHE_TTL_MS,
    });
    return info;
  } catch {
    return null;
  }
}
