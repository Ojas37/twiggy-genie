export const DIET_VALUES = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIET_VALUES)[number];

const DIET_ALIASES: Record<string, Diet> = {
  veg: "veg",
  vegetarian: "veg",
  pure_veg: "veg",
  pureveg: "veg",
  jain: "jain",
  jain_veg: "jain",
  eggetarian: "eggetarian",
  eggitarian: "eggetarian",
  egg: "eggetarian",
  ovo: "eggetarian",
  nonveg: "nonveg",
  non_veg: "nonveg",
  nonvegetarian: "nonveg",
  non_vegetarian: "nonveg",
};

export function normalizeDiet(raw: string): Diet | null {
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!key) return null;
  return DIET_ALIASES[key] ?? null;
}

export const VEG_TYPE_VALUES = ["veg", "egg", "nonveg"] as const;
export type VegType = (typeof VEG_TYPE_VALUES)[number];

export const CANONICAL_ALLERGENS = [
  "dairy",
  "egg",
  "gluten",
  "peanut",
  "shellfish",
  "soy",
  "tree_nut",
] as const;
export type CanonicalAllergen = (typeof CANONICAL_ALLERGENS)[number];

const ALLERGEN_ALIASES: Record<string, CanonicalAllergen> = {
  dairy: "dairy",
  milk: "dairy",
  lactose: "dairy",
  cheese: "dairy",
  butter: "dairy",
  ghee: "dairy",
  cream: "dairy",
  curd: "dairy",
  yogurt: "dairy",
  yoghurt: "dairy",
  paneer: "dairy",
  egg: "egg",
  eggs: "egg",
  gluten: "gluten",
  wheat: "gluten",
  barley: "gluten",
  rye: "gluten",
  maida: "gluten",
  peanut: "peanut",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
  shellfish: "shellfish",
  prawn: "shellfish",
  prawns: "shellfish",
  shrimp: "shellfish",
  crab: "shellfish",
  lobster: "shellfish",
  soy: "soy",
  soya: "soy",
  soybean: "soy",
  soybeans: "soy",
  tofu: "soy",
  tree_nut: "tree_nut",
  tree_nuts: "tree_nut",
  treenut: "tree_nut",
  treenuts: "tree_nut",
  nut: "tree_nut",
  nuts: "tree_nut",
  almond: "tree_nut",
  almonds: "tree_nut",
  cashew: "tree_nut",
  cashews: "tree_nut",
  walnut: "tree_nut",
  walnuts: "tree_nut",
  pistachio: "tree_nut",
  pistachios: "tree_nut",
};

export function normalizeAllergen(raw: string): CanonicalAllergen | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (!cleaned) return null;
  return ALLERGEN_ALIASES[cleaned] ?? null;
}

export function parseAllergenList(
  values: readonly string[]
):
  | { ok: true; allergens: CanonicalAllergen[] }
  | { ok: false; unknown: string[] } {
  const result = new Set<CanonicalAllergen>();
  const unknown: string[] = [];
  for (const v of values) {
    const mapped = normalizeAllergen(v);
    if (!mapped) {
      unknown.push(v);
    } else {
      result.add(mapped);
    }
  }
  if (unknown.length > 0) {
    return { ok: false, unknown };
  }
  return { ok: true, allergens: [...result].sort() };
}

export const HIGH_VALUE_THRESHOLD = 2000;

export type GuardrailCode =
  | "ALLERGEN_BLOCKED"
  | "DIET_BLOCKED"
  | "RESTAURANT_CLOSED"
  | "OVER_BUDGET";

export interface GuardrailViolation {
  code: GuardrailCode;
  reason: string;
}

export type GuardrailResult =
  | { ok: true }
  | { ok: false; code: GuardrailCode; reason: string };

export interface RestaurantForGuardrail {
  id: string;
  name: string;
  is_open: boolean;
  open_hours: string;
}

export interface FullRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description?: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface SafeRestaurantForModel {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface DishForGuardrail {
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: unknown;
}

export interface GuardrailPolicy {
  diet: Diet;
  profileAllergens: readonly string[];
  sessionAllergens?: readonly string[];
}

export interface OpenCheckOptions {
  enforceHours?: boolean;
  now?: Date;
}

function normalizeToken(value: string): string {
  return value.trim().toLowerCase();
}

export function mergeAllergens(
  profileAllergens: readonly string[],
  sessionAllergens: readonly string[] = []
): string[] {
  const merged = new Set<string>();
  for (const a of [...profileAllergens, ...sessionAllergens]) {
    const mapped = normalizeAllergen(a);
    if (mapped) {
      merged.add(mapped);
    } else {
      const norm = normalizeToken(a);
      if (norm) merged.add(norm);
    }
  }
  return [...merged].sort();
}

export function checkDiet(
  vegType: VegType,
  jainFriendly: boolean,
  diet: Diet
): GuardrailResult {
  switch (diet) {
    case "veg":
      if (vegType === "veg") return { ok: true };
      return {
        ok: false,
        code: "DIET_BLOCKED",
        reason: `Dish is ${vegType}, which is not allowed for a veg diet.`,
      };
    case "jain":
      if (vegType === "veg" && jainFriendly) return { ok: true };
      return {
        ok: false,
        code: "DIET_BLOCKED",
        reason:
          vegType !== "veg"
            ? `Dish is ${vegType}, which is not allowed for a jain diet.`
            : "Dish is not Jain-friendly.",
      };
    case "eggetarian":
      if (vegType === "veg" || vegType === "egg") return { ok: true };
      return {
        ok: false,
        code: "DIET_BLOCKED",
        reason: `Dish is ${vegType}, which is not allowed for an eggetarian diet.`,
      };
    case "nonveg":
      return { ok: true };
  }
}

export function checkAllergens(
  dishAllergens: unknown,
  dishVegType: VegType,
  blockedAllergens: readonly string[]
): GuardrailResult {
  if (!Array.isArray(dishAllergens)) {
    return {
      ok: false,
      code: "ALLERGEN_BLOCKED",
      reason: "Allergen information is missing, so this dish is treated as unsafe.",
    };
  }

  const blocked = new Set<string>();
  for (const a of blockedAllergens) {
    const mapped = normalizeAllergen(a);
    if (mapped) {
      blocked.add(mapped);
    } else {
      const norm = normalizeToken(a);
      if (norm) blocked.add(norm);
    }
  }
  if (blocked.size === 0) return { ok: true };

  if (blocked.has("egg") && dishVegType === "egg") {
    return {
      ok: false,
      code: "ALLERGEN_BLOCKED",
      reason: "Blocked because egg allergy prevents ordering egg-type dishes.",
    };
  }

  const hits = new Set<string>();
  for (const item of dishAllergens) {
    if (typeof item !== "string") {
      return {
        ok: false,
        code: "ALLERGEN_BLOCKED",
        reason: "Allergen information is invalid, so this dish is treated as unsafe.",
      };
    }
    const norm = normalizeAllergen(item) ?? normalizeToken(item);
    if (blocked.has(norm)) hits.add(norm);
  }

  if (hits.size > 0) {
    return {
      ok: false,
      code: "ALLERGEN_BLOCKED",
      reason: `Contains blocked allergen(s): ${[...hits].sort().join(", ")}.`,
    };
  }

  return { ok: true };
}

function parseMinutes(hhmm: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function isWithinOpenHoursIst(openHours: string, now: Date = new Date()): boolean {
  const parts = openHours.split("-");
  if (parts.length !== 2) return false;
  const start = parseMinutes(parts[0]);
  const end = parseMinutes(parts[1]);
  if (start === null || end === null || start === end) return false;

  // IST is fixed UTC+05:30 (no DST).
  const istMs = now.getTime() + 330 * 60 * 1000;
  const istDate = new Date(istMs);
  const current = istDate.getUTCHours() * 60 + istDate.getUTCMinutes();

  if (start < end) {
    return current >= start && current < end;
  }
  // Overnight window (e.g., 18:00-02:00).
  return current >= start || current < end;
}

export function checkRestaurantOpen(
  restaurant: RestaurantForGuardrail,
  opts: OpenCheckOptions = {}
): GuardrailResult {
  if (!restaurant.is_open) {
    return {
      ok: false,
      code: "RESTAURANT_CLOSED",
      reason: `${restaurant.name} is currently closed.`,
    };
  }
  if (opts.enforceHours && !isWithinOpenHoursIst(restaurant.open_hours, opts.now)) {
    return {
      ok: false,
      code: "RESTAURANT_CLOSED",
      reason: `${restaurant.name} is outside its opening hours (${restaurant.open_hours} IST).`,
    };
  }
  return { ok: true };
}

export function checkBudget(
  projectedTotal: number,
  maxTotal: number | null | undefined
): GuardrailResult {
  if (maxTotal !== null && maxTotal !== undefined && projectedTotal > maxTotal) {
    return {
      ok: false,
      code: "OVER_BUDGET",
      reason: `Projected total ₹${projectedTotal} exceeds the limit of ₹${maxTotal}.`,
    };
  }
  return { ok: true };
}

export function requiresHighValueConfirm(total: number): boolean {
  return total > HIGH_VALUE_THRESHOLD;
}

export function evaluateDishSafety(
  dish: DishForGuardrail,
  restaurant: RestaurantForGuardrail,
  policy: GuardrailPolicy,
  opts: OpenCheckOptions = {}
): { allowed: boolean; reasons: GuardrailViolation[] } {
  const reasons: GuardrailViolation[] = [];

  const openCheck = checkRestaurantOpen(restaurant, opts);
  if (!openCheck.ok) reasons.push({ code: openCheck.code, reason: openCheck.reason });

  const dietCheck = checkDiet(dish.veg_type, dish.jain_friendly, policy.diet);
  if (!dietCheck.ok) reasons.push({ code: dietCheck.code, reason: dietCheck.reason });

  const blocked = mergeAllergens(policy.profileAllergens, policy.sessionAllergens);
  const allergenCheck = checkAllergens(dish.allergens, dish.veg_type, blocked);
  if (!allergenCheck.ok) {
    reasons.push({ code: allergenCheck.code, reason: allergenCheck.reason });
  }

  return { allowed: reasons.length === 0, reasons };
}

export function sanitizeRestaurantForModel(
  restaurant: FullRestaurant
): SafeRestaurantForModel {
  return {
    id: restaurant.id,
    name: restaurant.name,
    city: restaurant.city,
    cuisine: restaurant.cuisine,
    lat: restaurant.lat,
    lng: restaurant.lng,
    rating: restaurant.rating,
    open_hours: restaurant.open_hours,
    is_open: restaurant.is_open,
    price_band: restaurant.price_band,
  };
}
