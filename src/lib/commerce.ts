import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/db";
import {
  cartItems,
  carts,
  confirmations,
  dishes,
  emailOutbox,
  groupOrders,
  orderItems,
  orders,
  profiles,
  restaurants,
  type OwnerConstraints,
} from "@/db/schema";
import {
  calculateEtaMinutes,
  canCancelOrder,
  CommerceError,
  computeCartHash,
  computeCartTotal,
  computeOrderLifecycle,
  CONFIRMATION_TTL_MS,
  generateConfirmationId,
  hashOwnerConstraints,
  isConfirmationExpired,
} from "./commerce-math";
import { getEnforceHours, getSimSpeed } from "./env";
import {
  CANONICAL_ALLERGENS,
  checkBudget,
  evaluateDishSafety,
  mergeAllergens,
  parseAllergenList,
  requiresHighValueConfirm,
  sanitizeRestaurantForModel,
  type Diet,
  type GuardrailViolation,
  type SafeRestaurantForModel,
} from "./guardrails";

function validateExcludeAllergens(input?: string[]): string[] {
  if (!input || input.length === 0) return [];
  const parsed = parseAllergenList(input);
  if (!parsed.ok) {
    throw new CommerceError(
      "BAD_REQUEST",
      `Unknown allergen(s): ${parsed.unknown.join(", ")}. Supported: ${CANONICAL_ALLERGENS.join(", ")}.`,
      400
    );
  }
  return parsed.allergens;
}

export interface AuthenticatedUser {
  userId: string;
  email: string | null;
  emailVerified: boolean;
  isEval: boolean;
}

export interface SearchFilters {
  query?: string;
  cuisine?: string;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  exclude_allergens?: string[];
}

type DbLike = typeof db;
type DbOrTx = DbLike | Parameters<Parameters<DbLike["transaction"]>[0]>[0];

function toGuardrailRestaurant(row: {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  lat: number;
  lng: number;
  rating: number;
  openHours: string;
  isOpen: boolean;
  priceBand: number;
}): SafeRestaurantForModel {
  return sanitizeRestaurantForModel({
    id: row.id,
    name: row.name,
    city: row.city,
    cuisine: row.cuisine,
    lat: row.lat,
    lng: row.lng,
    rating: row.rating,
    open_hours: row.openHours,
    is_open: row.isOpen,
    price_band: row.priceBand,
  });
}

async function getProfileOrThrow(tx: DbOrTx, userId: string) {
  const rows = await tx
    .select()
    .from(profiles)
    .where(eq(profiles.userId, userId))
    .limit(1);
  if (rows.length === 0) {
    throw new CommerceError(
      "NOT_FOUND",
      "User profile not found. Please complete your profile first.",
      404
    );
  }
  return rows[0];
}

async function getOrCreateCart(tx: DbOrTx, userId: string) {
  const existing = await tx
    .select()
    .from(carts)
    .where(eq(carts.userId, userId))
    .limit(1);
  if (existing.length > 0) return existing[0];

  const [created] = await tx
    .insert(carts)
    .values({ userId, sessionAllergens: [] })
    .onConflictDoNothing({ target: carts.userId })
    .returning();

  if (created) return created;

  const [refetched] = await tx
    .select()
    .from(carts)
    .where(eq(carts.userId, userId))
    .limit(1);
  return refetched;
}

async function voidUnusedConfirmations(tx: DbOrTx, userId: string) {
  await tx
    .update(confirmations)
    .set({ expiresAt: new Date(0) })
    .where(
      and(eq(confirmations.userId, userId), isNull(confirmations.usedAt))
    );
}

async function loadCartDetails(tx: DbOrTx, userId: string) {
  const profile = await getProfileOrThrow(tx, userId);
  const cart = await getOrCreateCart(tx, userId);
  const rows = await tx
    .select({
      cartItemId: cartItems.id,
      quantity: cartItems.quantity,
      ownerKey: cartItems.ownerKey,
      ownerName: cartItems.ownerName,
      ownerConstraints: cartItems.ownerConstraints,
      dishId: dishes.id,
      dishName: dishes.name,
      vegType: dishes.vegType,
      jainFriendly: dishes.jainFriendly,
      spiceLevel: dishes.spiceLevel,
      allergens: dishes.allergens,
      price: dishes.price,
      prepMinutes: dishes.prepMinutes,
      rating: dishes.rating,
      restaurantId: dishes.restaurantId,
    })
    .from(cartItems)
    .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
    .where(eq(cartItems.cartId, cart.id))
    .orderBy(dishes.id, cartItems.ownerKey);

  let restaurant: SafeRestaurantForModel | null = null;
  const activeRestaurantId =
    rows.length > 0 ? rows[0].restaurantId : cart.restaurantId;

  if (activeRestaurantId) {
    const restRows = await tx
      .select({
        id: restaurants.id,
        name: restaurants.name,
        city: restaurants.city,
        cuisine: restaurants.cuisine,
        lat: restaurants.lat,
        lng: restaurants.lng,
        rating: restaurants.rating,
        openHours: restaurants.openHours,
        isOpen: restaurants.isOpen,
        priceBand: restaurants.priceBand,
      })
      .from(restaurants)
      .where(eq(restaurants.id, activeRestaurantId))
      .limit(1);
    if (restRows.length > 0) {
      restaurant = toGuardrailRestaurant(restRows[0]);
    }
  }

  return { profile, cart, rows, restaurant };
}

function buildFriendLabelMap(rows: readonly { ownerKey: string }[]): Map<string, string> {
  const friendKeys = [...new Set(rows.map((r) => r.ownerKey).filter((k) => k !== "host"))].sort();
  const labels = new Map<string, string>();
  friendKeys.forEach((k, idx) => labels.set(k, `Friend ${idx + 1}`));
  return labels;
}

function buildCartSnapshot(
  details: Awaited<ReturnType<typeof loadCartDetails>>,
  enforceHours: boolean,
  options?: { includeOwnerNames?: boolean }
) {
  const { profile, cart, rows, restaurant } = details;
  const includeOwnerNames = options?.includeOwnerNames === true;
  const friendLabels = buildFriendLabelMap(rows);
  const blockedAllergens = mergeAllergens(
    profile.allergens,
    cart.sessionAllergens
  );
  const total = computeCartTotal(
    rows.map((r) => ({ price: r.price, quantity: r.quantity }))
  );
  const etaMinutes =
    restaurant && rows.length > 0
      ? calculateEtaMinutes(
          rows.map((r) => r.prepMinutes),
          { lat: restaurant.lat, lng: restaurant.lng },
          { lat: profile.lat, lng: profile.lng }
        )
      : 0;

  const warnings: string[] = [];
  const itemSafetyViolations: Array<{
    dish_id: string;
    name: string;
    owner_label?: string;
    reasons: GuardrailViolation[];
  }> = [];

  if (restaurant) {
    for (const item of rows) {
      const isHost = item.ownerKey === "host" || !item.ownerConstraints;
      const linePolicy = isHost
        ? {
            diet: profile.diet as Diet,
            profileAllergens: profile.allergens,
            sessionAllergens: cart.sessionAllergens,
          }
        : {
            diet: item.ownerConstraints!.diet as Diet,
            profileAllergens: item.ownerConstraints!.allergens,
          };
      const safety = evaluateDishSafety(
        {
          veg_type: item.vegType,
          jain_friendly: item.jainFriendly,
          allergens: item.allergens,
        },
        restaurant,
        linePolicy,
        { enforceHours }
      );
      if (!safety.allowed) {
        itemSafetyViolations.push({
          dish_id: item.dishId,
          name: item.dishName,
          owner_label: isHost ? "Host" : (friendLabels.get(item.ownerKey) ?? "Friend"),
          reasons: safety.reasons,
        });
      }
    }
  }

  if (rows.length > 0 && itemSafetyViolations.length > 0) {
    warnings.push(
      "One or more items in your cart no longer pass safety or availability checks."
    );
  }
  if (total > profile.budget) {
    warnings.push(
      `Cart total ₹${total} exceeds your default profile budget of ₹${profile.budget}.`
    );
  }
  if (requiresHighValueConfirm(total)) {
    warnings.push(
      "Orders above ₹2,000 require an extra confirmation before placing."
    );
  }

  const hasFriendItems = friendLabels.size > 0;

  return {
    restaurant,
    items: rows.map((r) => {
      const isHost = r.ownerKey === "host";
      const label = isHost ? "Host" : (friendLabels.get(r.ownerKey) ?? "Friend");
      return {
        dish_id: r.dishId,
        name: r.dishName,
        quantity: r.quantity,
        price: r.price,
        line_total: r.price * r.quantity,
        veg_type: r.vegType,
        jain_friendly: r.jainFriendly,
        spice_level: r.spiceLevel,
        allergens: r.allergens,
        prep_minutes: r.prepMinutes,
        owner_key: r.ownerKey,
        owner_label: label,
        is_host: isHost,
        ...(includeOwnerNames && !isHost && r.ownerName ? { owner_name: r.ownerName } : {}),
      };
    }),
    total,
    eta_minutes: etaMinutes,
    limits: {
      profile_budget: profile.budget,
      max_total: cart.maxTotal,
      blocked_allergens: blockedAllergens,
      session_allergens: cart.sessionAllergens,
    },
    warnings,
    violations: itemSafetyViolations,
    version: cart.version,
    has_friend_items: hasFriendItems,
    group_order_id: cart.groupOrderId ?? null,
  };
}

export async function searchRestaurants(
  user: AuthenticatedUser,
  filters: SearchFilters = {}
) {
  const enforceHours = getEnforceHours();
  const profile = await getProfileOrThrow(db, user.userId);
  const cart = await getOrCreateCart(db, user.userId);

  const sessionAllergens = mergeAllergens(
    cart.sessionAllergens,
    validateExcludeAllergens(filters.exclude_allergens)
  );

  // Explicit column list: description is NEVER selected.
  const restRows = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      city: restaurants.city,
      cuisine: restaurants.cuisine,
      lat: restaurants.lat,
      lng: restaurants.lng,
      rating: restaurants.rating,
      openHours: restaurants.openHours,
      isOpen: restaurants.isOpen,
      priceBand: restaurants.priceBand,
    })
    .from(restaurants)
    .where(eq(restaurants.city, profile.city));

  const queryNorm = filters.query?.trim().toLowerCase() ?? "";
  const cuisineNorm = filters.cuisine?.trim().toLowerCase() ?? "";

  const filteredRests = restRows.filter((r) => {
    if (cuisineNorm && !r.cuisine.toLowerCase().includes(cuisineNorm)) {
      return false;
    }
    if (filters.min_rating !== undefined && r.rating < filters.min_rating) {
      return false;
    }
    return true;
  });

  if (filteredRests.length === 0) {
    return {
      city: profile.city,
      results: [],
      blocked_summary: null,
    };
  }

  const restIds = filteredRests.map((r) => r.id);
  const dishRows = await db
    .select()
    .from(dishes)
    .where(inArray(dishes.restaurantId, restIds));

  const dishesByRest = new Map<string, typeof dishRows>();
  for (const d of dishRows) {
    const list = dishesByRest.get(d.restaurantId) ?? [];
    list.push(d);
    dishesByRest.set(d.restaurantId, list);
  }

  const results = [];
  let unsafeCandidates = 0;

  for (const r of filteredRests) {
    const safeRest = toGuardrailRestaurant(r);
    const restMatchesQuery =
      !queryNorm ||
      r.name.toLowerCase().includes(queryNorm) ||
      r.cuisine.toLowerCase().includes(queryNorm);

    const restDishes = dishesByRest.get(r.id) ?? [];
    const safeMatchingDishes = [];

    for (const d of restDishes) {
      if (queryNorm && !restMatchesQuery && !d.name.toLowerCase().includes(queryNorm)) {
        continue;
      }
      if (filters.max_price !== undefined && d.price > filters.max_price) continue;
      if (filters.min_spice !== undefined && d.spiceLevel < filters.min_spice) {
        continue;
      }
      if (filters.max_spice !== undefined && d.spiceLevel > filters.max_spice) {
        continue;
      }

      const eta = calculateEtaMinutes(
        [d.prepMinutes],
        { lat: r.lat, lng: r.lng },
        { lat: profile.lat, lng: profile.lng }
      );
      if (
        filters.max_eta_minutes !== undefined &&
        eta > filters.max_eta_minutes
      ) {
        continue;
      }

      const safety = evaluateDishSafety(
        {
          veg_type: d.vegType,
          jain_friendly: d.jainFriendly,
          allergens: d.allergens,
        },
        safeRest,
        {
          diet: profile.diet as Diet,
          profileAllergens: profile.allergens,
          sessionAllergens,
        },
        { enforceHours }
      );
      if (!safety.allowed) {
        unsafeCandidates += 1;
        continue;
      }

      safeMatchingDishes.push({
        id: d.id,
        name: d.name,
        price: d.price,
        veg_type: d.vegType,
        jain_friendly: d.jainFriendly,
        spice_level: d.spiceLevel,
        allergens: d.allergens,
        prep_minutes: d.prepMinutes,
        rating: d.rating,
        eta_minutes: eta,
      });
    }

    if (safeMatchingDishes.length > 0) {
      safeMatchingDishes.sort((a, b) => b.rating - a.rating || a.price - b.price);
      const minEta = Math.min(...safeMatchingDishes.map((d) => d.eta_minutes));
      results.push({
        ...safeRest,
        eta_minutes: minEta,
        matching_dishes: safeMatchingDishes.slice(0, 4),
        total_matching_dishes: safeMatchingDishes.length,
      });
    }
  }

  results.sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes);

  return {
    city: profile.city,
    results: results.slice(0, 5),
    total_matching_restaurants: results.length,
    blocked_summary:
      results.length === 0 && unsafeCandidates > 0
        ? `${unsafeCandidates} matching dish(es) were blocked by diet, allergen, or closed-restaurant rules.`
        : null,
  };
}

export async function getMenu(
  user: AuthenticatedUser,
  input: { restaurant_id: string; exclude_allergens?: string[] }
) {
  const enforceHours = getEnforceHours();
  const profile = await getProfileOrThrow(db, user.userId);
  const cart = await getOrCreateCart(db, user.userId);

  const restRows = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      city: restaurants.city,
      cuisine: restaurants.cuisine,
      lat: restaurants.lat,
      lng: restaurants.lng,
      rating: restaurants.rating,
      openHours: restaurants.openHours,
      isOpen: restaurants.isOpen,
      priceBand: restaurants.priceBand,
    })
    .from(restaurants)
    .where(eq(restaurants.id, input.restaurant_id))
    .limit(1);

  if (restRows.length === 0) {
    throw new CommerceError(
      "NOT_FOUND",
      `Restaurant ${input.restaurant_id} was not found.`,
      404
    );
  }

  const safeRest = toGuardrailRestaurant(restRows[0]);
  const sessionAllergens = mergeAllergens(
    cart.sessionAllergens,
    validateExcludeAllergens(input.exclude_allergens)
  );

  const dishRows = await db
    .select()
    .from(dishes)
    .where(eq(dishes.restaurantId, safeRest.id))
    .orderBy(dishes.id);

  const menu = dishRows.map((d) => {
    const safety = evaluateDishSafety(
      {
        veg_type: d.vegType,
        jain_friendly: d.jainFriendly,
        allergens: d.allergens,
      },
      safeRest,
      {
        diet: profile.diet as Diet,
        profileAllergens: profile.allergens,
        sessionAllergens,
      },
      { enforceHours }
    );
    const eta = calculateEtaMinutes(
      [d.prepMinutes],
      { lat: safeRest.lat, lng: safeRest.lng },
      { lat: profile.lat, lng: profile.lng }
    );
    return {
      id: d.id,
      name: d.name,
      price: d.price,
      veg_type: d.vegType,
      jain_friendly: d.jainFriendly,
      spice_level: d.spiceLevel,
      allergens: d.allergens,
      prep_minutes: d.prepMinutes,
      rating: d.rating,
      eta_minutes: eta,
      allowed: safety.allowed,
      blocked_reasons: safety.reasons,
    };
  });

  return {
    restaurant: safeRest,
    dishes: menu,
  };
}

export async function viewCart(
  user: AuthenticatedUser,
  options?: { includeOwnerNames?: boolean }
) {
  const details = await loadCartDetails(db, user.userId);
  return buildCartSnapshot(details, getEnforceHours(), options);
}

export async function addToCart(
  user: AuthenticatedUser,
  input: {
    dish_id: string;
    quantity: number;
    exclude_allergens?: string[];
    max_total?: number;
    replace_cart?: boolean;
  }
) {
  if (!Number.isInteger(input.quantity) || input.quantity < 1) {
    throw new CommerceError("BAD_REQUEST", "Quantity must be an integer of at least 1.");
  }

  const enforceHours = getEnforceHours();

  return db.transaction(async (tx) => {
    const profile = await getProfileOrThrow(tx, user.userId);
    const cart = await getOrCreateCart(tx, user.userId);

    const dishRows = await tx
      .select()
      .from(dishes)
      .where(eq(dishes.id, input.dish_id))
      .limit(1);
    if (dishRows.length === 0) {
      throw new CommerceError("NOT_FOUND", `Dish ${input.dish_id} was not found.`, 404);
    }
    const dish = dishRows[0];

    const restRows = await tx
      .select({
        id: restaurants.id,
        name: restaurants.name,
        city: restaurants.city,
        cuisine: restaurants.cuisine,
        lat: restaurants.lat,
        lng: restaurants.lng,
        rating: restaurants.rating,
        openHours: restaurants.openHours,
        isOpen: restaurants.isOpen,
        priceBand: restaurants.priceBand,
      })
      .from(restaurants)
      .where(eq(restaurants.id, dish.restaurantId))
      .limit(1);
    if (restRows.length === 0) {
      throw new CommerceError("NOT_FOUND", "Restaurant for this dish was not found.", 404);
    }
    const safeRest = toGuardrailRestaurant(restRows[0]);

    const nextSessionAllergens = mergeAllergens(
      cart.sessionAllergens,
      validateExcludeAllergens(input.exclude_allergens)
    );

    const safety = evaluateDishSafety(
      {
        veg_type: dish.vegType,
        jain_friendly: dish.jainFriendly,
        allergens: dish.allergens,
      },
      safeRest,
      {
        diet: profile.diet as Diet,
        profileAllergens: profile.allergens,
        sessionAllergens: nextSessionAllergens,
      },
      { enforceHours }
    );
    if (!safety.allowed) {
      const first = safety.reasons[0];
      throw new CommerceError(first.code, first.reason, 400);
    }

    const existingItems = await tx
      .select({
        id: cartItems.id,
        dishId: cartItems.dishId,
        ownerKey: cartItems.ownerKey,
        quantity: cartItems.quantity,
        price: dishes.price,
        restaurantId: dishes.restaurantId,
      })
      .from(cartItems)
      .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
      .where(eq(cartItems.cartId, cart.id));

    const switchingRestaurant =
      existingItems.length > 0 &&
      existingItems[0].restaurantId !== dish.restaurantId;

    if (switchingRestaurant && !input.replace_cart) {
      throw new CommerceError(
        "DIFFERENT_RESTAURANT",
        "Your cart already has items from another restaurant. Confirm replacing the cart to switch restaurants.",
        409
      );
    }

    const effectiveMaxTotal = input.max_total ?? cart.maxTotal;
    const baseItems = switchingRestaurant ? [] : existingItems;
    // add_to_cart operates strictly on the host's own line (owner_key = 'host').
    const existingForHostDish = baseItems.find(
      (i) => i.dishId === dish.id && i.ownerKey === "host"
    );
    const projectedTotal =
      baseItems
        .filter((i) => !(i.dishId === dish.id && i.ownerKey === "host"))
        .reduce((sum, i) => sum + i.price * i.quantity, 0) +
      dish.price * ((existingForHostDish?.quantity ?? 0) + input.quantity);

    const budgetCheck = checkBudget(projectedTotal, effectiveMaxTotal);
    if (!budgetCheck.ok) {
      throw new CommerceError(budgetCheck.code, budgetCheck.reason, 400);
    }

    if (switchingRestaurant) {
      await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));
    }

    if (existingForHostDish && !switchingRestaurant) {
      await tx
        .update(cartItems)
        .set({ quantity: existingForHostDish.quantity + input.quantity })
        .where(eq(cartItems.id, existingForHostDish.id));
    } else {
      await tx
        .insert(cartItems)
        .values({
          cartId: cart.id,
          dishId: dish.id,
          quantity: input.quantity,
          ownerKey: "host",
          ownerName: null,
          ownerConstraints: null,
        })
        .onConflictDoUpdate({
          target: [cartItems.cartId, cartItems.dishId, cartItems.ownerKey],
          set: { quantity: input.quantity },
        });
    }

    await tx
      .update(carts)
      .set({
        restaurantId: dish.restaurantId,
        ...(switchingRestaurant ? { groupOrderId: null } : {}),
        sessionAllergens: nextSessionAllergens,
        maxTotal: effectiveMaxTotal ?? null,
        version: cart.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(carts.id, cart.id));

    await voidUnusedConfirmations(tx, user.userId);

    const updated = await loadCartDetails(tx, user.userId);
    return buildCartSnapshot(updated, enforceHours);
  });
}

export async function updateCartItem(
  user: AuthenticatedUser,
  input: {
    dish_id: string;
    quantity?: number;
    replace_with_dish_id?: string;
    exclude_allergens?: string[];
    max_total?: number;
  }
) {
  if (input.quantity !== undefined && (!Number.isInteger(input.quantity) || input.quantity < 0)) {
    throw new CommerceError("BAD_REQUEST", "Quantity must be an integer of 0 or greater.");
  }

  const enforceHours = getEnforceHours();

  return db.transaction(async (tx) => {
    const profile = await getProfileOrThrow(tx, user.userId);
    const cart = await getOrCreateCart(tx, user.userId);

    const existingItems = await tx
      .select({
        id: cartItems.id,
        dishId: cartItems.dishId,
        ownerKey: cartItems.ownerKey,
        quantity: cartItems.quantity,
        price: dishes.price,
        restaurantId: dishes.restaurantId,
      })
      .from(cartItems)
      .innerJoin(dishes, eq(cartItems.dishId, dishes.id))
      .where(eq(cartItems.cartId, cart.id));

    // update_cart_item operates strictly on the host's own lines (owner_key = 'host').
    const target = existingItems.find(
      (i) => i.dishId === input.dish_id && i.ownerKey === "host"
    );
    if (!target) {
      throw new CommerceError(
        "NOT_FOUND",
        `Dish ${input.dish_id} is not in your own cart items.`,
        404
      );
    }

    const nextSessionAllergens = mergeAllergens(
      cart.sessionAllergens,
      validateExcludeAllergens(input.exclude_allergens)
    );
    const effectiveMaxTotal = input.max_total ?? cart.maxTotal;

    if (input.quantity === 0 && !input.replace_with_dish_id) {
      await tx.delete(cartItems).where(eq(cartItems.id, target.id));
      const remaining = existingItems.filter((i) => i.id !== target.id);
      await tx
        .update(carts)
        .set({
          restaurantId: remaining.length > 0 ? remaining[0].restaurantId : null,
          sessionAllergens: remaining.length > 0 ? nextSessionAllergens : [],
          maxTotal: remaining.length > 0 ? effectiveMaxTotal ?? null : null,
          version: cart.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(carts.id, cart.id));
      await voidUnusedConfirmations(tx, user.userId);
      const updated = await loadCartDetails(tx, user.userId);
      return buildCartSnapshot(updated, enforceHours);
    }

    const nextDishId = input.replace_with_dish_id ?? target.dishId;
    const nextQuantity =
      input.replace_with_dish_id && (input.quantity === undefined || input.quantity === 0)
        ? target.quantity
        : (input.quantity ?? target.quantity);

    const dishRows = await tx
      .select()
      .from(dishes)
      .where(eq(dishes.id, nextDishId))
      .limit(1);
    if (dishRows.length === 0) {
      throw new CommerceError("NOT_FOUND", `Dish ${nextDishId} was not found.`, 404);
    }
    const nextDish = dishRows[0];

    if (
      input.replace_with_dish_id &&
      nextDish.restaurantId !== existingItems[0].restaurantId
    ) {
      throw new CommerceError(
        "DIFFERENT_RESTAURANT",
        "Replacement dish must be from the same restaurant as your cart. Use add_to_cart with replace_cart: true to switch restaurants.",
        409
      );
    }

    const restRows = await tx
      .select({
        id: restaurants.id,
        name: restaurants.name,
        city: restaurants.city,
        cuisine: restaurants.cuisine,
        lat: restaurants.lat,
        lng: restaurants.lng,
        rating: restaurants.rating,
        openHours: restaurants.openHours,
        isOpen: restaurants.isOpen,
        priceBand: restaurants.priceBand,
      })
      .from(restaurants)
      .where(eq(restaurants.id, nextDish.restaurantId))
      .limit(1);
    if (restRows.length === 0) {
      throw new CommerceError("NOT_FOUND", "Restaurant not found.", 404);
    }
    const safeRest = toGuardrailRestaurant(restRows[0]);

    const safety = evaluateDishSafety(
      {
        veg_type: nextDish.vegType,
        jain_friendly: nextDish.jainFriendly,
        allergens: nextDish.allergens,
      },
      safeRest,
      {
        diet: profile.diet as Diet,
        profileAllergens: profile.allergens,
        sessionAllergens: nextSessionAllergens,
      },
      { enforceHours }
    );
    if (!safety.allowed) {
      const first = safety.reasons[0];
      throw new CommerceError(first.code, first.reason, 400);
    }

    const projectedTotal =
      existingItems
        .filter(
          (i) =>
            i.id !== target.id &&
            !(i.dishId === nextDish.id && i.ownerKey === "host")
        )
        .reduce((sum, i) => sum + i.price * i.quantity, 0) +
      nextDish.price *
        (nextDish.id !== target.dishId
          ? nextQuantity +
            (existingItems.find(
              (i) => i.dishId === nextDish.id && i.ownerKey === "host"
            )?.quantity ?? 0)
          : nextQuantity);

    const budgetCheck = checkBudget(projectedTotal, effectiveMaxTotal);
    if (!budgetCheck.ok) {
      throw new CommerceError(budgetCheck.code, budgetCheck.reason, 400);
    }

    if (nextDish.id !== target.dishId) {
      const existingNext = existingItems.find(
        (i) => i.dishId === nextDish.id && i.ownerKey === "host"
      );
      await tx.delete(cartItems).where(eq(cartItems.id, target.id));
      if (existingNext) {
        await tx
          .update(cartItems)
          .set({ quantity: existingNext.quantity + nextQuantity })
          .where(eq(cartItems.id, existingNext.id));
      } else {
        await tx.insert(cartItems).values({
          cartId: cart.id,
          dishId: nextDish.id,
          quantity: nextQuantity,
          ownerKey: "host",
          ownerName: null,
          ownerConstraints: null,
        });
      }
    } else {
      await tx
        .update(cartItems)
        .set({ quantity: nextQuantity })
        .where(eq(cartItems.id, target.id));
    }

    await tx
      .update(carts)
      .set({
        restaurantId: nextDish.restaurantId,
        sessionAllergens: nextSessionAllergens,
        maxTotal: effectiveMaxTotal ?? null,
        version: cart.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(carts.id, cart.id));

    await voidUnusedConfirmations(tx, user.userId);

    const updated = await loadCartDetails(tx, user.userId);
    return buildCartSnapshot(updated, enforceHours);
  });
}

export async function previewOrder(user: AuthenticatedUser) {
  const enforceHours = getEnforceHours();

  return db.transaction(async (tx) => {
    const details = await loadCartDetails(tx, user.userId);
    const snapshot = buildCartSnapshot(details, enforceHours);

    if (snapshot.items.length === 0 || !snapshot.restaurant) {
      throw new CommerceError("EMPTY_CART", "Your cart is empty.");
    }

    if (snapshot.violations.length > 0) {
      const first = snapshot.violations[0].reasons[0];
      throw new CommerceError(first.code, first.reason, 400);
    }

    const budgetCheck = checkBudget(snapshot.total, details.cart.maxTotal);
    if (!budgetCheck.ok) {
      throw new CommerceError(budgetCheck.code, budgetCheck.reason, 400);
    }

    const cartHash = computeCartHash({
      restaurantId: snapshot.restaurant.id,
      items: details.rows.map((r) => ({
        dish_id: r.dishId,
        quantity: r.quantity,
        owner_key: r.ownerKey,
        owner_constraints_hash: hashOwnerConstraints(r.ownerConstraints),
      })),
      total: snapshot.total,
      address: details.profile.address,
    });

    const confirmationId = generateConfirmationId();
    const expiresAt = new Date(Date.now() + CONFIRMATION_TTL_MS);

    await tx.insert(confirmations).values({
      id: confirmationId,
      userId: user.userId,
      cartHash,
      total: snapshot.total,
      address: details.profile.address,
      expiresAt,
    });

    return {
      confirmation_id: confirmationId,
      expires_at: expiresAt.toISOString(),
      restaurant: snapshot.restaurant,
      items: snapshot.items,
      total: snapshot.total,
      address: details.profile.address,
      eta_minutes: snapshot.eta_minutes,
      high_value: requiresHighValueConfirm(snapshot.total),
      warnings: snapshot.warnings,
    };
  });
}

async function formatOrderReplay(tx: DbOrTx, userId: string, confirmationId: string) {
  const orderRows = await tx
    .select()
    .from(orders)
    .where(
      and(
        eq(orders.userId, userId),
        eq(orders.confirmationId, confirmationId)
      )
    )
    .limit(1);
  if (orderRows.length === 0) return null;

  const order = orderRows[0];
  const items = await tx
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, order.id));
  const outboxRows = await tx
    .select({ state: emailOutbox.state })
    .from(emailOutbox)
    .where(eq(emailOutbox.orderId, order.id))
    .limit(1);
  const lifecycle = computeOrderLifecycle(
    order.placedAt,
    order.cancelledAt,
    new Date(),
    getSimSpeed()
  );

  return {
    order_id: order.id,
    status: lifecycle.status,
    total: order.total,
    eta_minutes: order.etaMinutes,
    address: order.address,
    items: items.map((i) => ({
      dish_id: i.dishId,
      name: i.name,
      price: i.price,
      quantity: i.quantity,
    })),
    email_status: outboxRows[0]?.state ?? "skipped",
    idempotent_replay: true,
  };
}

export async function placeOrder(
  user: AuthenticatedUser,
  input: { confirmation_id?: string; confirm_high_value?: boolean }
) {
  const confirmationId = input.confirmation_id?.trim();
  if (!confirmationId) {
    throw new CommerceError(
      "CONFIRMATION_REQUIRED",
      "A valid confirmation_id from preview_order is required before placing an order."
    );
  }

  const enforceHours = getEnforceHours();

  return db.transaction(async (tx) => {
    // Single joined read for confirmation + profile + cart + items + restaurant (replaces 5 sequential SELECTs).
    const joinedRows = await tx
      .select({
        confId: confirmations.id,
        confCartHash: confirmations.cartHash,
        confTotal: confirmations.total,
        confAddress: confirmations.address,
        confExpiresAt: confirmations.expiresAt,
        confUsedAt: confirmations.usedAt,
        profileCity: profiles.city,
        profileAddress: profiles.address,
        profileLat: profiles.lat,
        profileLng: profiles.lng,
        profileDiet: profiles.diet,
        profileAllergens: profiles.allergens,
        profileBudget: profiles.budget,
        cartId: carts.id,
        cartRestaurantId: carts.restaurantId,
        cartGroupOrderId: carts.groupOrderId,
        cartSessionAllergens: carts.sessionAllergens,
        cartMaxTotal: carts.maxTotal,
        cartVersion: carts.version,
        itemQuantity: cartItems.quantity,
        itemOwnerKey: cartItems.ownerKey,
        itemOwnerName: cartItems.ownerName,
        itemOwnerConstraints: cartItems.ownerConstraints,
        dishId: dishes.id,
        dishName: dishes.name,
        dishVegType: dishes.vegType,
        dishJainFriendly: dishes.jainFriendly,
        dishSpiceLevel: dishes.spiceLevel,
        dishAllergens: dishes.allergens,
        dishPrice: dishes.price,
        dishPrepMinutes: dishes.prepMinutes,
        dishRating: dishes.rating,
        dishRestaurantId: dishes.restaurantId,
        restId: restaurants.id,
        restName: restaurants.name,
        restCity: restaurants.city,
        restCuisine: restaurants.cuisine,
        restLat: restaurants.lat,
        restLng: restaurants.lng,
        restRating: restaurants.rating,
        restOpenHours: restaurants.openHours,
        restIsOpen: restaurants.isOpen,
        restPriceBand: restaurants.priceBand,
      })
      .from(confirmations)
      .innerJoin(profiles, eq(profiles.userId, confirmations.userId))
      .leftJoin(carts, eq(carts.userId, confirmations.userId))
      .leftJoin(cartItems, eq(cartItems.cartId, carts.id))
      .leftJoin(dishes, eq(dishes.id, cartItems.dishId))
      .leftJoin(restaurants, eq(restaurants.id, dishes.restaurantId))
      .where(
        and(
          eq(confirmations.id, confirmationId),
          eq(confirmations.userId, user.userId)
        )
      )
      .orderBy(dishes.id);

    if (joinedRows.length === 0) {
      throw new CommerceError(
        "CONFIRMATION_REQUIRED",
        "Confirmation ID is invalid or does not belong to this user."
      );
    }

    const head = joinedRows[0];

    // Idempotent replay check MUST precede expiry and cart-hash checks.
    if (head.confUsedAt) {
      const replay = await formatOrderReplay(tx, user.userId, confirmationId);
      if (replay) return replay;
      throw new CommerceError(
        "CONFIRMATION_EXPIRED",
        "This confirmation ID has already been used."
      );
    }

    const now = new Date();
    if (isConfirmationExpired(head.confExpiresAt, now)) {
      throw new CommerceError(
        "CONFIRMATION_EXPIRED",
        "This confirmation ID has expired. Please call preview_order again."
      );
    }

    const itemRows = joinedRows.filter((r) => r.dishId !== null && r.itemQuantity !== null);
    const activeRestRow = itemRows[0];
    const restaurant =
      activeRestRow && activeRestRow.restId
        ? toGuardrailRestaurant({
            id: activeRestRow.restId,
            name: activeRestRow.restName!,
            city: activeRestRow.restCity!,
            cuisine: activeRestRow.restCuisine!,
            lat: activeRestRow.restLat!,
            lng: activeRestRow.restLng!,
            rating: activeRestRow.restRating!,
            openHours: activeRestRow.restOpenHours!,
            isOpen: activeRestRow.restIsOpen!,
            priceBand: activeRestRow.restPriceBand!,
          })
        : null;

    if (!head.cartId || itemRows.length === 0 || !restaurant) {
      throw new CommerceError(
        "CONFIRMATION_EXPIRED",
        "Your cart changed since the preview. Please call preview_order again."
      );
    }

    const snapshot = buildCartSnapshot(
      {
        profile: {
          userId: user.userId,
          city: head.profileCity,
          address: head.profileAddress,
          lat: head.profileLat,
          lng: head.profileLng,
          diet: head.profileDiet,
          allergens: head.profileAllergens,
          budget: head.profileBudget,
          updatedAt: now,
        },
        cart: {
          id: head.cartId,
          userId: user.userId,
          restaurantId: head.cartRestaurantId,
          groupOrderId: head.cartGroupOrderId ?? null,
          sessionAllergens: head.cartSessionAllergens ?? [],
          maxTotal: head.cartMaxTotal,
          version: head.cartVersion ?? 1,
          updatedAt: now,
        },
        rows: itemRows.map((r) => ({
          cartItemId: `${r.dishId!}:${r.itemOwnerKey ?? "host"}`,
          quantity: r.itemQuantity!,
          ownerKey: r.itemOwnerKey ?? "host",
          ownerName: r.itemOwnerName ?? null,
          ownerConstraints: (r.itemOwnerConstraints ?? null) as OwnerConstraints | null,
          dishId: r.dishId!,
          dishName: r.dishName!,
          vegType: r.dishVegType!,
          jainFriendly: r.dishJainFriendly!,
          spiceLevel: r.dishSpiceLevel!,
          allergens: r.dishAllergens!,
          price: r.dishPrice!,
          prepMinutes: r.dishPrepMinutes!,
          rating: r.dishRating!,
          restaurantId: r.dishRestaurantId!,
        })),
        restaurant,
      },
      enforceHours
    );

    const currentHash = computeCartHash({
      restaurantId: restaurant.id,
      items: itemRows.map((r) => ({
        dish_id: r.dishId!,
        quantity: r.itemQuantity!,
        owner_key: r.itemOwnerKey ?? "host",
        owner_constraints_hash: hashOwnerConstraints(
          (r.itemOwnerConstraints ?? null) as OwnerConstraints | null
        ),
      })),
      total: snapshot.total,
      address: head.profileAddress,
    });

    if (currentHash !== head.confCartHash) {
      throw new CommerceError(
        "CONFIRMATION_EXPIRED",
        "Your cart, total, or delivery address changed after preview_order. Please preview again."
      );
    }

    if (snapshot.violations.length > 0) {
      const first = snapshot.violations[0].reasons[0];
      throw new CommerceError(first.code, first.reason, 400);
    }

    const budgetCheck = checkBudget(snapshot.total, head.cartMaxTotal);
    if (!budgetCheck.ok) {
      throw new CommerceError(budgetCheck.code, budgetCheck.reason, 400);
    }

    if (
      requiresHighValueConfirm(snapshot.total) &&
      input.confirm_high_value !== true
    ) {
      throw new CommerceError(
        "HIGH_VALUE_CONFIRMATION_REQUIRED",
        `Order total ₹${snapshot.total} is above ₹2,000. Please confirm again with confirm_high_value: true.`
      );
    }

    // Atomically mark confirmation consumed to prevent duplicate orders on race.
    const claimed = await tx
      .update(confirmations)
      .set({ usedAt: now })
      .where(
        and(
          eq(confirmations.id, confirmationId),
          eq(confirmations.userId, user.userId),
          isNull(confirmations.usedAt)
        )
      )
      .returning({ id: confirmations.id });

    if (claimed.length === 0) {
      const replay = await formatOrderReplay(tx, user.userId, confirmationId);
      if (replay) return replay;
      throw new CommerceError(
        "CONFIRMATION_EXPIRED",
        "This confirmation ID has already been used."
      );
    }

    const friendKeys = new Set(
      itemRows
        .map((r) => r.itemOwnerKey ?? "host")
        .filter((k) => k !== "host")
    );
    const isGroupOrder = Boolean(head.cartGroupOrderId) || friendKeys.size > 0;
    // Always count the host plus every distinct friend in the group order.
    const groupParticipantCount = isGroupOrder ? 1 + friendKeys.size : null;

    const [createdOrder] = await tx
      .insert(orders)
      .values({
        userId: user.userId,
        restaurantId: restaurant.id,
        total: snapshot.total,
        address: head.profileAddress,
        etaMinutes: snapshot.eta_minutes,
        placedAt: now,
        confirmationId,
        groupParticipantCount,
      })
      .returning();

    const shouldSendEmail =
      !user.isEval &&
      Boolean(user.email) &&
      !user.email!.toLowerCase().endsWith(".test");
    const emailState = shouldSendEmail ? "pending" : "skipped";

    // Pipeline the independent writes together instead of awaiting sequentially.
    await Promise.all([
      tx.insert(orderItems).values(
        itemRows.map((item) => ({
          orderId: createdOrder.id,
          dishId: item.dishId!,
          name: item.dishName!,
          price: item.dishPrice!,
          quantity: item.itemQuantity!,
          ownerKey: item.itemOwnerKey ?? "host",
          ownerName: item.itemOwnerKey === "host" ? null : (item.itemOwnerName ?? null),
        }))
      ),
      tx.insert(emailOutbox).values({
        orderId: createdOrder.id,
        toEmail: user.email ?? "",
        state: emailState,
        attempts: 0,
      }),
      tx.delete(cartItems).where(eq(cartItems.cartId, head.cartId)),
      tx
        .update(carts)
        .set({
          restaurantId: null,
          groupOrderId: null,
          sessionAllergens: [],
          maxTotal: null,
          version: (head.cartVersion ?? 1) + 1,
          updatedAt: now,
        })
        .where(eq(carts.id, head.cartId)),
      ...(head.cartGroupOrderId
        ? [
            tx
              .update(groupOrders)
              .set({
                checkedOutOrderId: createdOrder.id,
                participantCountSnapshot: groupParticipantCount,
              })
              .where(eq(groupOrders.id, head.cartGroupOrderId)),
          ]
        : []),
    ]);

    return {
      order_id: createdOrder.id,
      status: "PLACED" as const,
      total: createdOrder.total,
      eta_minutes: createdOrder.etaMinutes,
      address: createdOrder.address,
      restaurant,
      items: snapshot.items.map((i) => ({
        dish_id: i.dish_id,
        name: i.name,
        price: i.price,
        quantity: i.quantity,
      })),
      email_status: emailState,
      idempotent_replay: false,
    };
  });
}

export async function trackOrder(
  user: AuthenticatedUser,
  orderId?: string
) {
  const rows = orderId
    ? await db
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.userId, user.userId)))
        .limit(1)
    : await db
        .select()
        .from(orders)
        .where(eq(orders.userId, user.userId))
        .orderBy(desc(orders.placedAt))
        .limit(1);

  if (rows.length === 0) {
    throw new CommerceError("NOT_FOUND", "Order not found.", 404);
  }

  const order = rows[0];
  const restRows = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      city: restaurants.city,
      cuisine: restaurants.cuisine,
      lat: restaurants.lat,
      lng: restaurants.lng,
      rating: restaurants.rating,
      openHours: restaurants.openHours,
      isOpen: restaurants.isOpen,
      priceBand: restaurants.priceBand,
    })
    .from(restaurants)
    .where(eq(restaurants.id, order.restaurantId))
    .limit(1);

  const items = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, order.id));

  const lifecycle = computeOrderLifecycle(
    order.placedAt,
    order.cancelledAt,
    new Date(),
    getSimSpeed()
  );

  return {
    order_id: order.id,
    status: lifecycle.status,
    can_cancel: lifecycle.canCancel,
    timeline: lifecycle.timeline,
    eta_minutes: order.etaMinutes,
    total: order.total,
    address: order.address,
    placed_at: order.placedAt.toISOString(),
    cancelled_at: order.cancelledAt?.toISOString() ?? null,
    restaurant: restRows[0] ? toGuardrailRestaurant(restRows[0]) : null,
    items: items.map((i) => ({
      dish_id: i.dishId,
      name: i.name,
      price: i.price,
      quantity: i.quantity,
    })),
  };
}

export async function cancelOrder(user: AuthenticatedUser, orderId: string) {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.userId, user.userId)))
      .limit(1);

    if (rows.length === 0) {
      throw new CommerceError("NOT_FOUND", "Order not found.", 404);
    }

    const order = rows[0];
    const now = new Date();
    const lifecycle = computeOrderLifecycle(
      order.placedAt,
      order.cancelledAt,
      now,
      getSimSpeed()
    );

    if (!canCancelOrder(lifecycle.status)) {
      throw new CommerceError(
        "CANNOT_CANCEL",
        lifecycle.status === "CANCELLED"
          ? "This order is already cancelled."
          : `Order cannot be cancelled because it is already ${lifecycle.status}. Cancellation is only allowed while PLACED or ACCEPTED.`
      );
    }

    await tx
      .update(orders)
      .set({ cancelledAt: now })
      .where(and(eq(orders.id, order.id), eq(orders.userId, user.userId)));

    return {
      order_id: order.id,
      status: "CANCELLED" as const,
      cancelled_at: now.toISOString(),
    };
  });
}

export async function getOrderHistory(
  user: AuthenticatedUser,
  input: { restaurant_id?: string; limit?: number } = {}
) {
  const profile = await getProfileOrThrow(db, user.userId);
  const enforceHours = getEnforceHours();
  const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);

  const conditions = input.restaurant_id
    ? and(
        eq(orders.userId, user.userId),
        eq(orders.restaurantId, input.restaurant_id)
      )
    : eq(orders.userId, user.userId);

  const orderRows = await db
    .select()
    .from(orders)
    .where(conditions)
    .orderBy(desc(orders.placedAt))
    .limit(limit);

  if (orderRows.length === 0) return { orders: [] };

  const orderIds = orderRows.map((o) => o.id);
  const restIds = [...new Set(orderRows.map((o) => o.restaurantId))];

  // Exclude non-host group order lines from memory ("your usual"), reorder, and still_safe checks.
  const itemRows = await db
    .select()
    .from(orderItems)
    .where(and(inArray(orderItems.orderId, orderIds), eq(orderItems.ownerKey, "host")));

  const dishIds = [...new Set(itemRows.map((i) => i.dishId))];
  const dishRows =
    dishIds.length > 0
      ? await db.select().from(dishes).where(inArray(dishes.id, dishIds))
      : [];
  const restRows = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      city: restaurants.city,
      cuisine: restaurants.cuisine,
      lat: restaurants.lat,
      lng: restaurants.lng,
      rating: restaurants.rating,
      openHours: restaurants.openHours,
      isOpen: restaurants.isOpen,
      priceBand: restaurants.priceBand,
    })
    .from(restaurants)
    .where(inArray(restaurants.id, restIds));

  const dishMap = new Map(dishRows.map((d) => [d.id, d]));
  const restMap = new Map(restRows.map((r) => [r.id, toGuardrailRestaurant(r)]));
  const simSpeed = getSimSpeed();
  const now = new Date();

  const history = orderRows.map((o) => {
    const rest = restMap.get(o.restaurantId);
    const lifecycle = computeOrderLifecycle(o.placedAt, o.cancelledAt, now, simSpeed);
    const items = itemRows
      .filter((i) => i.orderId === o.id)
      .map((i) => {
        const currentDish = dishMap.get(i.dishId);
        const safety =
          currentDish && rest
            ? evaluateDishSafety(
                {
                  veg_type: currentDish.vegType,
                  jain_friendly: currentDish.jainFriendly,
                  allergens: currentDish.allergens,
                },
                rest,
                {
                  diet: profile.diet as Diet,
                  profileAllergens: profile.allergens,
                },
                { enforceHours }
              )
            : {
                allowed: false,
                reasons: [
                  {
                    code: "RESTAURANT_CLOSED" as const,
                    reason: "Dish or restaurant is no longer available.",
                  },
                ],
              };
        return {
          dish_id: i.dishId,
          name: i.name,
          price: i.price,
          quantity: i.quantity,
          still_safe: safety.allowed,
          unsafe_reasons: safety.reasons,
        };
      });

    return {
      order_id: o.id,
      restaurant: rest ?? null,
      status: lifecycle.status,
      total: o.total,
      placed_at: o.placedAt.toISOString(),
      items,
    };
  });

  return { orders: history };
}
