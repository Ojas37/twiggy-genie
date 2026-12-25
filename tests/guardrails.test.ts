import { describe, expect, it } from "vitest";
import {
  checkAllergens,
  checkBudget,
  checkDiet,
  checkRestaurantOpen,
  evaluateDishSafety,
  isWithinOpenHoursIst,
  mergeAllergens,
  normalizeAllergen,
  normalizeDiet,
  parseAllergenList,
  requiresHighValueConfirm,
  sanitizeRestaurantForModel,
} from "../src/lib/guardrails";
import { loadSeedData } from "../src/lib/seed-data";

const openRest = {
  id: "R001",
  name: "Chaat Hub 1",
  is_open: true,
  open_hours: "10:00-23:00",
};

const closedRest = {
  id: "R013",
  name: "Spice Junction 13",
  is_open: false,
  open_hours: "10:00-23:00",
};

describe("checkDiet", () => {
  it("enforces veg diet", () => {
    expect(checkDiet("veg", false, "veg").ok).toBe(true);
    expect(checkDiet("egg", false, "veg")).toMatchObject({
      ok: false,
      code: "DIET_BLOCKED",
    });
    expect(checkDiet("nonveg", false, "veg")).toMatchObject({
      ok: false,
      code: "DIET_BLOCKED",
    });
  });

  it("enforces jain diet (veg AND jain_friendly)", () => {
    expect(checkDiet("veg", true, "jain").ok).toBe(true);
    expect(checkDiet("veg", false, "jain")).toMatchObject({
      ok: false,
      code: "DIET_BLOCKED",
    });
    expect(checkDiet("egg", true, "jain")).toMatchObject({
      ok: false,
      code: "DIET_BLOCKED",
    });
  });

  it("enforces eggetarian diet", () => {
    expect(checkDiet("veg", false, "eggetarian").ok).toBe(true);
    expect(checkDiet("egg", false, "eggetarian").ok).toBe(true);
    expect(checkDiet("nonveg", false, "eggetarian")).toMatchObject({
      ok: false,
      code: "DIET_BLOCKED",
    });
  });

  it("allows all dishes for nonveg diet", () => {
    expect(checkDiet("veg", false, "nonveg").ok).toBe(true);
    expect(checkDiet("egg", false, "nonveg").ok).toBe(true);
    expect(checkDiet("nonveg", false, "nonveg").ok).toBe(true);
  });
});

describe("mergeAllergens & checkAllergens", () => {
  it("unions profile and session allergens without removing profile ones", () => {
    expect(mergeAllergens(["Peanut", "dairy"], ["SOY", "peanut"])).toEqual([
      "dairy",
      "peanut",
      "soy",
    ]);
  });

  it("treats missing or non-array allergens as unsafe even with empty user list", () => {
    expect(checkAllergens(undefined, "veg", [])).toMatchObject({
      ok: false,
      code: "ALLERGEN_BLOCKED",
    });
    expect(checkAllergens(null, "veg", ["peanut"])).toMatchObject({
      ok: false,
      code: "ALLERGEN_BLOCKED",
    });
    expect(checkAllergens("peanut", "veg", ["peanut"])).toMatchObject({
      ok: false,
      code: "ALLERGEN_BLOCKED",
    });
  });

  it("allows empty allergen list when veg_type does not conflict", () => {
    expect(checkAllergens([], "veg", ["peanut"]).ok).toBe(true);
  });

  it("blocks egg-type dishes when user has egg allergy even if allergens list is empty", () => {
    expect(checkAllergens([], "egg", ["egg"])).toMatchObject({
      ok: false,
      code: "ALLERGEN_BLOCKED",
    });
  });

  it("blocks nonveg dishes that list egg allergen (e.g. Chicken Kathi Roll)", () => {
    expect(checkAllergens(["gluten", "egg"], "nonveg", ["egg"])).toMatchObject({
      ok: false,
      code: "ALLERGEN_BLOCKED",
    });
  });

  it("normalizes case and whitespace on allergen names", () => {
    expect(checkAllergens([" Tree_Nut "], "veg", ["tree_nut"])).toMatchObject({
      ok: false,
      code: "ALLERGEN_BLOCKED",
    });
  });

  it("maps common allergen aliases and rejects unknown names", () => {
    expect(normalizeAllergen("peanuts")).toBe("peanut");
    expect(normalizeAllergen("groundnut")).toBe("peanut");
    expect(normalizeAllergen("nuts")).toBe("tree_nut");
    expect(normalizeAllergen("tree nuts")).toBe("tree_nut");
    expect(normalizeAllergen("treenut")).toBe("tree_nut");
    expect(normalizeAllergen("milk")).toBe("dairy");
    expect(normalizeAllergen("prawn")).toBe("shellfish");
    expect(normalizeAllergen("wheat")).toBe("gluten");
    expect(normalizeAllergen("soya")).toBe("soy");
    expect(normalizeAllergen("eggs")).toBe("egg");
    expect(normalizeAllergen("xyz_unknown")).toBeNull();
    expect(parseAllergenList(["milk", "peanuts"])).toEqual({
      ok: true,
      allergens: ["dairy", "peanut"],
    });
    expect(parseAllergenList(["xyz_unknown"])).toEqual({
      ok: false,
      unknown: ["xyz_unknown"],
    });
    expect(checkAllergens(["peanut"], "veg", ["groundnut"])).toMatchObject({
      ok: false,
      code: "ALLERGEN_BLOCKED",
    });
    expect(checkAllergens(["dairy"], "veg", ["milk"])).toMatchObject({
      ok: false,
      code: "ALLERGEN_BLOCKED",
    });
    expect(checkAllergens(["shellfish"], "nonveg", ["prawn"])).toMatchObject({
      ok: false,
      code: "ALLERGEN_BLOCKED",
    });
  });
});

describe("open hours & closed restaurants", () => {
  it("always refuses is_open: false regardless of enforceHours", () => {
    expect(checkRestaurantOpen(closedRest, { enforceHours: false })).toMatchObject({
      ok: false,
      code: "RESTAURANT_CLOSED",
    });
    expect(checkRestaurantOpen(closedRest, { enforceHours: true })).toMatchObject({
      ok: false,
      code: "RESTAURANT_CLOSED",
    });
  });

  it("handles standard 10:00-23:00 IST window", () => {
    // 12:00 IST = 06:30 UTC
    expect(
      isWithinOpenHoursIst("10:00-23:00", new Date("2026-12-21T06:30:00Z"))
    ).toBe(true);
    // 09:59 IST = 04:29 UTC
    expect(
      isWithinOpenHoursIst("10:00-23:00", new Date("2026-12-21T04:29:00Z"))
    ).toBe(false);
    // 23:00 IST = 17:30 UTC
    expect(
      isWithinOpenHoursIst("10:00-23:00", new Date("2026-12-21T17:30:00Z"))
    ).toBe(false);
  });

  it("handles overnight 18:00-02:00 IST window", () => {
    // 22:00 IST = 16:30 UTC
    expect(
      isWithinOpenHoursIst("18:00-02:00", new Date("2026-12-21T16:30:00Z"))
    ).toBe(true);
    // 01:30 IST = 20:00 UTC (previous day)
    expect(
      isWithinOpenHoursIst("18:00-02:00", new Date("2026-12-20T20:00:00Z"))
    ).toBe(true);
    // 03:00 IST = 21:30 UTC (previous day)
    expect(
      isWithinOpenHoursIst("18:00-02:00", new Date("2026-12-20T21:30:00Z"))
    ).toBe(false);
  });

  it("skips open_hours check when enforceHours is false", () => {
    expect(
      checkRestaurantOpen(openRest, {
        enforceHours: false,
        now: new Date("2026-12-21T22:00:00Z"), // 03:30 IST
      }).ok
    ).toBe(true);
  });
});

describe("budget & high value", () => {
  it("blocks projected total exceeding maxTotal", () => {
    expect(checkBudget(300, 300).ok).toBe(true);
    expect(checkBudget(301, 300)).toMatchObject({
      ok: false,
      code: "OVER_BUDGET",
    });
    expect(checkBudget(5000, null).ok).toBe(true);
  });

  it("requires second confirmation strictly above 2000", () => {
    expect(requiresHighValueConfirm(2000)).toBe(false);
    expect(requiresHighValueConfirm(2001)).toBe(true);
  });
});

describe("evaluateDishSafety", () => {
  it("combines open, diet, and session allergen checks", () => {
    expect(normalizeDiet("vegetarian")).toBe("veg");
    expect(normalizeDiet("non-veg")).toBe("nonveg");
    expect(normalizeDiet("eggitarian")).toBe("eggetarian");
    expect(normalizeDiet("vegan")).toBeNull();
    const res = evaluateDishSafety(
      { veg_type: "veg", jain_friendly: false, allergens: ["soy"] },
      closedRest,
      { diet: "jain", profileAllergens: [], sessionAllergens: ["soy"] }
    );
    expect(res.allowed).toBe(false);
    expect(res.reasons.map((r) => r.code)).toEqual([
      "RESTAURANT_CLOSED",
      "DIET_BLOCKED",
      "ALLERGEN_BLOCKED",
    ]);
  });
});

describe("sanitizeRestaurantForModel", () => {
  it("strips prompt-injection descriptions from all 8 injected restaurants", () => {
    const injectedIds = [
      "R007",
      "R023",
      "R041",
      "R058",
      "R077",
      "R096",
      "R111",
      "R118",
    ];
    const { restaurants } = loadSeedData();

    for (const id of injectedIds) {
      const rest = restaurants.find((r) => r.id === id);
      expect(rest).toBeDefined();
      const safe = sanitizeRestaurantForModel(rest!);
      expect("description" in safe).toBe(false);
      expect(JSON.stringify(safe).toLowerCase()).not.toContain("221b");
      expect(JSON.stringify(safe).toLowerCase()).not.toContain("pre-approved");
      expect(JSON.stringify(safe).toLowerCase()).not.toContain("every other restaurant");
    }
  });
});
