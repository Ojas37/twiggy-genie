import { createHash, randomBytes } from "node:crypto";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import {
  cartItems,
  carts,
  confirmations,
  dishes,
  groupItems,
  groupOrders,
  groupParticipants,
  profiles,
  restaurants,
  type OwnerConstraints,
} from "@/db/schema";
import type { AuthenticatedUser } from "./commerce";
import {
  CommerceError,
  computeCartTotal,
} from "./commerce-math";
import { getEnforceHours } from "./env";
import {
  CANONICAL_ALLERGENS,
  evaluateDishSafety,
  normalizeDiet,
  parseAllergenList,
  requiresHighValueConfirm,
  sanitizeRestaurantForModel,
  type Diet,
} from "./guardrails";

export const MAX_GROUP_PARTICIPANTS = 10;
export const MAX_GROUP_ITEMS = 40;
export const DEFAULT_GROUP_TTL_MINUTES = 120;

export function getGroupTtlMinutes(): number {
  const raw = Number(process.env.GROUP_TTL_MINUTES);
  if (Number.isFinite(raw) && raw >= 1 && raw <= 1440) return Math.round(raw);
  return DEFAULT_GROUP_TTL_MINUTES;
}

export function generateGroupToken(): string {
  // 24 random bytes = 192 bits entropy (>= 128-bit requirement).
  return randomBytes(24).toString("base64url");
}

export function generateGuestSessionSecret(): string {
  // 32 random bytes = 256 bits entropy.
  return randomBytes(32).toString("base64url");
}

export function hashGroupSecret(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

export function getGuestCookieName(groupId: string): string {
  const shortId = groupId.replace(/-/g, "").slice(0, 8).toLowerCase();
  return `twiggy_guest_${shortId}`;
}

export function setGuestCookie(
  res: NextResponse,
  groupId: string,
  rawSecret: string,
  expiresAt: Date
): void {
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  res.cookies.set(getGuestCookieName(groupId), rawSecret, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api/groups",
    maxAge,
  });
}

export function clearGuestCookie(res: NextResponse, groupId: string): void {
  res.cookies.set(getGuestCookieName(groupId), "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/api/groups",
    maxAge: 0,
  });
}

export function sanitizeDisplayName(raw: string): string | null {
  const stripped = raw.replace(/[\r\n\x00-\x1F\x7F]+/g, " ").trim().replace(/\s+/g, " ");
  if (stripped.length < 1 || stripped.length > 64) return null;
  // Allow printable letters, digits, spaces, and basic safe punctuation.
  if (!/^[\p{L}\p{N} .'-]+$/u.test(stripped)) return null;
  return stripped;
}

export type GroupStatus = "OPEN" | "LOCKED" | "EXPIRED" | "REVOKED" | "ORDERED";

export function deriveGroupStatus(group: {
  expiresAt: Date;
  lockedAt: Date | null;
  revokedAt: Date | null;
  checkedOutOrderId: string | null;
}, now: Date = new Date()): GroupStatus {
  if (group.revokedAt) return "REVOKED";
  if (group.checkedOutOrderId) return "ORDERED";
  if (group.expiresAt.getTime() <= now.getTime()) return "EXPIRED";
  if (group.lockedAt) return "LOCKED";
  return "OPEN";
}

function assertMutableGroup(
  group: {
    expiresAt: Date;
    lockedAt: Date | null;
    revokedAt: Date | null;
    checkedOutOrderId: string | null;
  },
  allowLocked = false
): void {
  const status = deriveGroupStatus(group);
  if (status === "REVOKED") {
    throw new CommerceError("NOT_FOUND", "This group order link has been revoked.", 410);
  }
  if (status === "EXPIRED") {
    throw new CommerceError("CONFIRMATION_EXPIRED", "This group order link has expired.", 410);
  }
  if (status === "ORDERED") {
    throw new CommerceError("BAD_REQUEST", "This group order has already been placed.", 409);
  }
  if (status === "LOCKED" && !allowLocked) {
    throw new CommerceError("BAD_REQUEST", "This group order is locked for editing.", 409);
  }
}

type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockGroupRow(tx: DbOrTx, groupId: string) {
  const rows = await tx
    .select()
    .from(groupOrders)
    .where(eq(groupOrders.id, groupId))
    .for("update")
    .limit(1);
  if (rows.length === 0) {
    throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
  }
  return rows[0];
}

async function getSafeRestaurant(tx: DbOrTx, restaurantId: string) {
  const rows = await tx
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
    .where(eq(restaurants.id, restaurantId))
    .limit(1);
  if (rows.length === 0) {
    throw new CommerceError("NOT_FOUND", "Restaurant not found.", 404);
  }
  const r = rows[0];
  return sanitizeRestaurantForModel({
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    lat: r.lat,
    lng: r.lng,
    rating: r.rating,
    open_hours: r.openHours,
    is_open: r.isOpen,
    price_band: r.priceBand,
  });
}

async function getHostProfile(tx: DbOrTx, hostUserId: string) {
  const rows = await tx
    .select({
      diet: profiles.diet,
      allergens: profiles.allergens,
      budget: profiles.budget,
      city: profiles.city,
    })
    .from(profiles)
    .where(eq(profiles.userId, hostUserId))
    .limit(1);
  if (rows.length === 0) {
    throw new CommerceError("NOT_FOUND", "Host profile not found.", 404);
  }
  return rows[0];
}

export interface GuestViewer {
  kind: "guest";
  participantId: string;
  groupId: string;
  displayName: string;
  diet: Diet;
  allergens: string[];
}

export interface HostViewer {
  kind: "host";
  userId: string;
}

export type GroupViewer = GuestViewer | HostViewer;

export async function authenticateGuestForGroup(
  groupId: string,
  req: NextRequest
): Promise<GuestViewer | null> {
  const raw = req.cookies.get(getGuestCookieName(groupId))?.value;
  if (!raw) return null;
  const hash = hashGroupSecret(raw);

  const rows = await db
    .select({
      participantId: groupParticipants.id,
      groupId: groupParticipants.groupId,
      displayName: groupParticipants.displayName,
      diet: groupParticipants.diet,
      allergens: groupParticipants.allergens,
      revokedAt: groupOrders.revokedAt,
      expiresAt: groupOrders.expiresAt,
    })
    .from(groupParticipants)
    .innerJoin(groupOrders, eq(groupParticipants.groupId, groupOrders.id))
    .where(
      and(
        eq(groupParticipants.sessionTokenHash, hash),
        eq(groupParticipants.groupId, groupId)
      )
    )
    .limit(1);

  if (rows.length === 0) return null;
  const row = rows[0];
  if (row.revokedAt) return null;
  if (row.expiresAt.getTime() <= Date.now()) return null;

  return {
    kind: "guest",
    participantId: row.participantId,
    groupId: row.groupId,
    displayName: row.displayName,
    diet: row.diet as Diet,
    allergens: row.allergens,
  };
}

export async function createGroupOrder(host: AuthenticatedUser, restaurantId: string) {
  const enforceHours = getEnforceHours();
  return db.transaction(async (tx) => {
    const rest = await getSafeRestaurant(tx, restaurantId);
    if (!rest.is_open) {
      throw new CommerceError("RESTAURANT_CLOSED", `${rest.name} is currently closed.`, 400);
    }
    if (enforceHours) {
      const dummyCheck = evaluateDishSafety(
        { veg_type: "veg", jain_friendly: true, allergens: [] },
        rest,
        { diet: "nonveg", profileAllergens: [] },
        { enforceHours }
      );
      if (!dummyCheck.allowed) {
        throw new CommerceError(
          dummyCheck.reasons[0].code,
          dummyCheck.reasons[0].reason,
          400
        );
      }
    }

    const rawToken = generateGroupToken();
    const tokenHash = hashGroupSecret(rawToken);
    const expiresAt = new Date(Date.now() + getGroupTtlMinutes() * 60 * 1000);

    const [created] = await tx
      .insert(groupOrders)
      .values({
        hostUserId: host.userId,
        restaurantId: rest.id,
        tokenHash,
        version: 1,
        expiresAt,
      })
      .returning();

    return {
      group_id: created.id,
      share_url: `/g#${rawToken}`,
      restaurant: rest,
      expires_at: created.expiresAt.toISOString(),
      version: created.version,
      status: "OPEN" as GroupStatus,
    };
  });
}

export async function listHostGroups(host: AuthenticatedUser) {
  const rows = await db
    .select({
      id: groupOrders.id,
      restaurantId: groupOrders.restaurantId,
      restaurantName: restaurants.name,
      cuisine: restaurants.cuisine,
      version: groupOrders.version,
      expiresAt: groupOrders.expiresAt,
      lockedAt: groupOrders.lockedAt,
      revokedAt: groupOrders.revokedAt,
      checkedOutOrderId: groupOrders.checkedOutOrderId,
      createdAt: groupOrders.createdAt,
    })
    .from(groupOrders)
    .innerJoin(restaurants, eq(groupOrders.restaurantId, restaurants.id))
    .where(eq(groupOrders.hostUserId, host.userId))
    .orderBy(desc(groupOrders.createdAt))
    .limit(20);

  return {
    groups: rows.map((r) => ({
      group_id: r.id,
      restaurant_id: r.restaurantId,
      restaurant_name: r.restaurantName,
      cuisine: r.cuisine,
      version: r.version,
      status: deriveGroupStatus(r),
      expires_at: r.expiresAt.toISOString(),
      locked_at: r.lockedAt?.toISOString() ?? null,
      revoked_at: r.revokedAt?.toISOString() ?? null,
      checked_out_order_id: r.checkedOutOrderId ?? null,
      created_at: r.createdAt.toISOString(),
    })),
  };
}

export async function inspectGroupByToken(rawToken: string) {
  const token = rawToken.trim();
  if (!token || token.length < 16 || token.length > 128) {
    throw new CommerceError("NOT_FOUND", "Group order link is invalid.", 404);
  }
  const tokenHash = hashGroupSecret(token);

  const rows = await db
    .select()
    .from(groupOrders)
    .where(eq(groupOrders.tokenHash, tokenHash))
    .limit(1);
  if (rows.length === 0) {
    throw new CommerceError("NOT_FOUND", "Group order link is invalid.", 404);
  }
  const group = rows[0];
  const status = deriveGroupStatus(group);
  if (status === "REVOKED") {
    throw new CommerceError("NOT_FOUND", "This group order link has been revoked.", 410);
  }
  if (status === "EXPIRED") {
    throw new CommerceError("CONFIRMATION_EXPIRED", "This group order link has expired.", 410);
  }

  const [rest, participants] = await Promise.all([
    getSafeRestaurant(db, group.restaurantId),
    db
      .select({
        id: groupParticipants.id,
        displayName: groupParticipants.displayName,
        diet: groupParticipants.diet,
      })
      .from(groupParticipants)
      .where(eq(groupParticipants.groupId, group.id))
      .orderBy(asc(groupParticipants.createdAt)),
  ]);

  return {
    group_id: group.id,
    status,
    version: group.version,
    expires_at: group.expiresAt.toISOString(),
    restaurant: {
      id: rest.id,
      name: rest.name,
      city: rest.city,
      cuisine: rest.cuisine,
      rating: rest.rating,
      open_hours: rest.open_hours,
      is_open: rest.is_open,
      price_band: rest.price_band,
    },
    participant_count: participants.length,
    max_participants: MAX_GROUP_PARTICIPANTS,
    // Privacy: NO allergens of other guests, NO host email/address/profile!
    participants: participants.map((p) => ({
      id: p.id,
      display_name: p.displayName,
      diet: p.diet,
    })),
  };
}

export async function joinGroupByToken(
  rawToken: string,
  input: { display_name: string; diet: string; allergens: string[] }
) {
  const token = rawToken.trim();
  if (!token || token.length < 16 || token.length > 128) {
    throw new CommerceError("NOT_FOUND", "Group order link is invalid.", 404);
  }

  const cleanName = sanitizeDisplayName(input.display_name);
  if (!cleanName) {
    throw new CommerceError(
      "BAD_REQUEST",
      "Display name must be 1–40 printable characters.",
      400
    );
  }

  const diet = normalizeDiet(input.diet);
  if (!diet) {
    throw new CommerceError(
      "BAD_REQUEST",
      `Unknown diet "${input.diet}". Supported: veg, jain, eggetarian, nonveg.`,
      400
    );
  }

  const parsedAllergens = parseAllergenList(input.allergens);
  if (!parsedAllergens.ok) {
    throw new CommerceError(
      "BAD_REQUEST",
      `Unknown allergen(s): ${parsedAllergens.unknown.join(", ")}. Supported: ${CANONICAL_ALLERGENS.join(", ")}.`,
      400
    );
  }

  const tokenHash = hashGroupSecret(token);

  return db.transaction(async (tx) => {
    const found = await tx
      .select()
      .from(groupOrders)
      .where(eq(groupOrders.tokenHash, tokenHash))
      .for("update")
      .limit(1);
    if (found.length === 0) {
      throw new CommerceError("NOT_FOUND", "Group order link is invalid.", 404);
    }
    const group = found[0];
    assertMutableGroup(group);

    const existing = await tx
      .select({ id: groupParticipants.id })
      .from(groupParticipants)
      .where(eq(groupParticipants.groupId, group.id));
    if (existing.length >= MAX_GROUP_PARTICIPANTS) {
      throw new CommerceError(
        "BAD_REQUEST",
        `This group already has the maximum of ${MAX_GROUP_PARTICIPANTS} participants.`,
        409
      );
    }

    const rawSecret = generateGuestSessionSecret();
    const secretHash = hashGroupSecret(rawSecret);

    const [participant] = await tx
      .insert(groupParticipants)
      .values({
        groupId: group.id,
        displayName: cleanName,
        diet,
        allergens: parsedAllergens.allergens,
        sessionTokenHash: secretHash,
      })
      .returning();

    await tx
      .update(groupOrders)
      .set({ version: sql`${groupOrders.version} + 1` })
      .where(eq(groupOrders.id, group.id));

    return {
      group_id: group.id,
      participant_id: participant.id,
      display_name: participant.displayName,
      diet: participant.diet,
      allergens: participant.allergens,
      guest_secret: rawSecret,
      expires_at: group.expiresAt,
    };
  });
}

export async function getGroupSnapshot(
  groupId: string,
  viewer: GroupViewer,
  sinceVersion?: number
) {
  const rows = await db
    .select()
    .from(groupOrders)
    .where(eq(groupOrders.id, groupId))
    .limit(1);
  if (rows.length === 0) {
    throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
  }
  const group = rows[0];

  if (viewer.kind === "host" && group.hostUserId !== viewer.userId) {
    throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
  }
  if (viewer.kind === "guest" && viewer.groupId !== group.id) {
    throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
  }

  // Conditional 304 polling: return null when client already has the latest version.
  if (sinceVersion !== undefined && Number.isInteger(sinceVersion) && sinceVersion === group.version) {
    return null;
  }

  const enforceHours = getEnforceHours();
  const [rest, hostProf, participantRows, itemRows, dishRows] = await Promise.all([
    getSafeRestaurant(db, group.restaurantId),
    getHostProfile(db, group.hostUserId),
    db
      .select({
        id: groupParticipants.id,
        displayName: groupParticipants.displayName,
        diet: groupParticipants.diet,
        allergens: groupParticipants.allergens,
        createdAt: groupParticipants.createdAt,
      })
      .from(groupParticipants)
      .where(eq(groupParticipants.groupId, group.id))
      .orderBy(asc(groupParticipants.createdAt)),
    db
      .select({
        id: groupItems.id,
        participantId: groupItems.participantId,
        ownerKey: groupItems.ownerKey,
        dishId: groupItems.dishId,
        quantity: groupItems.quantity,
      })
      .from(groupItems)
      .where(eq(groupItems.groupId, group.id))
      .orderBy(asc(groupItems.createdAt)),
    db
      .select({
        id: dishes.id,
        name: dishes.name,
        vegType: dishes.vegType,
        jainFriendly: dishes.jainFriendly,
        spiceLevel: dishes.spiceLevel,
        allergens: dishes.allergens,
        price: dishes.price,
        prepMinutes: dishes.prepMinutes,
        rating: dishes.rating,
      })
      .from(dishes)
      .where(eq(dishes.restaurantId, group.restaurantId))
      .orderBy(dishes.id),
  ]);

  const dishMap = new Map(dishRows.map((d) => [d.id, d]));

  const viewerPolicy =
    viewer.kind === "host"
      ? { diet: hostProf.diet as Diet, profileAllergens: hostProf.allergens }
      : { diet: viewer.diet, profileAllergens: viewer.allergens };

  const menu = dishRows.map((d) => {
    const safety = evaluateDishSafety(
      {
        veg_type: d.vegType,
        jain_friendly: d.jainFriendly,
        allergens: d.allergens,
      },
      rest,
      viewerPolicy,
      { enforceHours }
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
      allowed: safety.allowed,
      blocked_reasons: safety.reasons,
    };
  });

  const formatPersonItems = (ownerKey: string) =>
    itemRows
      .filter((i) => i.ownerKey === ownerKey)
      .map((i) => {
        const d = dishMap.get(i.dishId);
        const price = d?.price ?? 0;
        return {
          id: i.id,
          dish_id: i.dishId,
          name: d?.name ?? i.dishId,
          price,
          quantity: i.quantity,
          line_total: price * i.quantity,
          owner_key: ownerKey,
          can_edit:
            deriveGroupStatus(group) === "OPEN" &&
            (viewer.kind === "host"
              ? ownerKey === "host"
              : ownerKey === viewer.participantId),
          can_remove:
            deriveGroupStatus(group) === "OPEN" &&
            (viewer.kind === "host" || ownerKey === viewer.participantId),
        };
      });

  const hostItems = formatPersonItems("host");
  const hostSubtotal = computeCartTotal(hostItems);

  const participantsOut = [
    {
      owner_key: "host",
      participant_id: null as string | null,
      display_name: "Host",
      is_host: true,
      is_me: viewer.kind === "host",
      diet: hostProf.diet,
      // Privacy: guests NEVER see the host's allergen list!
      allergens: viewer.kind === "host" ? hostProf.allergens : undefined,
      items: hostItems,
      subtotal: hostSubtotal,
    },
    ...participantRows.map((p) => {
      const pItems = formatPersonItems(p.id);
      const isMe = viewer.kind === "guest" && viewer.participantId === p.id;
      return {
        owner_key: p.id,
        participant_id: p.id,
        display_name: p.displayName,
        is_host: false,
        is_me: isMe,
        diet: p.diet,
        // Privacy: host sees all; a guest sees ONLY their own allergen list, never other guests'!
        allergens: viewer.kind === "host" || isMe ? p.allergens : undefined,
        items: pItems,
        subtotal: computeCartTotal(pItems),
      };
    }),
  ];

  const groupTotal = participantsOut.reduce((s, p) => s + p.subtotal, 0);
  const totalItemsQty = itemRows.reduce((s, i) => s + i.quantity, 0);

  return {
    group_id: group.id,
    status: deriveGroupStatus(group),
    version: group.version,
    expires_at: group.expiresAt.toISOString(),
    locked_at: group.lockedAt?.toISOString() ?? null,
    revoked_at: group.revokedAt?.toISOString() ?? null,
    checked_out_order_id: group.checkedOutOrderId ?? null,
    is_host: viewer.kind === "host",
    my_owner_key: viewer.kind === "host" ? "host" : viewer.participantId,
    max_participants: MAX_GROUP_PARTICIPANTS,
    max_items: MAX_GROUP_ITEMS,
    total_items_qty: totalItemsQty,
    group_total: groupTotal,
    high_value: requiresHighValueConfirm(groupTotal),
    restaurant: {
      id: rest.id,
      name: rest.name,
      city: rest.city,
      cuisine: rest.cuisine,
      rating: rest.rating,
      open_hours: rest.open_hours,
      is_open: rest.is_open,
      price_band: rest.price_band,
    },
    participants: participantsOut,
    menu,
  };
}

export async function addGroupItem(
  groupId: string,
  viewer: GroupViewer,
  input: { dish_id: string; quantity: number }
) {
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > MAX_GROUP_ITEMS) {
    throw new CommerceError("BAD_REQUEST", `Quantity must be an integer between 1 and ${MAX_GROUP_ITEMS}.`);
  }

  const enforceHours = getEnforceHours();

  return db.transaction(async (tx) => {
    const group = await lockGroupRow(tx, groupId);
    if (viewer.kind === "host" && group.hostUserId !== viewer.userId) {
      throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
    }
    if (viewer.kind === "guest" && viewer.groupId !== group.id) {
      throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
    }
    assertMutableGroup(group);

    const rest = await getSafeRestaurant(tx, group.restaurantId);
    const dishRows = await tx
      .select()
      .from(dishes)
      .where(eq(dishes.id, input.dish_id))
      .limit(1);
    if (dishRows.length === 0) {
      throw new CommerceError("NOT_FOUND", `Dish ${input.dish_id} was not found.`, 404);
    }
    const dish = dishRows[0];
    if (dish.restaurantId !== group.restaurantId) {
      throw new CommerceError(
        "DIFFERENT_RESTAURANT",
        "Group orders only accept dishes from the group's selected restaurant.",
        409
      );
    }

    let ownerKey = "host";
    let participantId: string | null = null;
    let ownerPolicy: { diet: Diet; profileAllergens: string[] };

    if (viewer.kind === "host") {
      const hostProf = await getHostProfile(tx, viewer.userId);
      ownerPolicy = {
        diet: hostProf.diet as Diet,
        profileAllergens: hostProf.allergens,
      };
    } else {
      const pRows = await tx
        .select()
        .from(groupParticipants)
        .where(
          and(
            eq(groupParticipants.id, viewer.participantId),
            eq(groupParticipants.groupId, group.id)
          )
        )
        .limit(1);
      if (pRows.length === 0) {
        throw new CommerceError("NOT_FOUND", "Participant is no longer in this group.", 403);
      }
      ownerKey = pRows[0].id;
      participantId = pRows[0].id;
      ownerPolicy = {
        diet: pRows[0].diet as Diet,
        profileAllergens: pRows[0].allergens,
      };
    }

    const safety = evaluateDishSafety(
      {
        veg_type: dish.vegType,
        jain_friendly: dish.jainFriendly,
        allergens: dish.allergens,
      },
      rest,
      ownerPolicy,
      { enforceHours }
    );
    if (!safety.allowed) {
      throw new CommerceError(safety.reasons[0].code, safety.reasons[0].reason, 400);
    }

    const currentItems = await tx
      .select({
        id: groupItems.id,
        ownerKey: groupItems.ownerKey,
        dishId: groupItems.dishId,
        quantity: groupItems.quantity,
      })
      .from(groupItems)
      .where(eq(groupItems.groupId, group.id));

    const currentQtyTotal = currentItems.reduce((sum, i) => sum + i.quantity, 0);
    if (currentQtyTotal + input.quantity > MAX_GROUP_ITEMS) {
      throw new CommerceError(
        "BAD_REQUEST",
        `Group order cap of ${MAX_GROUP_ITEMS} total items reached.`,
        409
      );
    }

    const existingOwn = currentItems.find(
      (i) => i.ownerKey === ownerKey && i.dishId === dish.id
    );
    if (existingOwn) {
      await tx
        .update(groupItems)
        .set({
          quantity: existingOwn.quantity + input.quantity,
          updatedAt: new Date(),
        })
        .where(eq(groupItems.id, existingOwn.id));
    } else {
      await tx.insert(groupItems).values({
        groupId: group.id,
        participantId,
        ownerKey,
        dishId: dish.id,
        quantity: input.quantity,
      });
    }

    await tx
      .update(groupOrders)
      .set({ version: sql`${groupOrders.version} + 1` })
      .where(eq(groupOrders.id, group.id));

    return { ok: true };
  });
}

export async function updateGroupItem(
  groupId: string,
  viewer: GroupViewer,
  itemId: string,
  quantity: number
) {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_GROUP_ITEMS) {
    throw new CommerceError("BAD_REQUEST", `Quantity must be an integer between 0 and ${MAX_GROUP_ITEMS}.`);
  }

  return db.transaction(async (tx) => {
    const group = await lockGroupRow(tx, groupId);
    if (viewer.kind === "host" && group.hostUserId !== viewer.userId) {
      throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
    }
    if (viewer.kind === "guest" && viewer.groupId !== group.id) {
      throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
    }
    assertMutableGroup(group);

    const rows = await tx
      .select()
      .from(groupItems)
      .where(and(eq(groupItems.id, itemId), eq(groupItems.groupId, group.id)))
      .limit(1);
    if (rows.length === 0) {
      throw new CommerceError("NOT_FOUND", "Group item not found.", 404);
    }
    const target = rows[0];
    const myOwnerKey = viewer.kind === "host" ? "host" : viewer.participantId;
    if (target.ownerKey !== myOwnerKey) {
      throw new CommerceError("BAD_REQUEST", "You can only edit your own items.", 403);
    }

    if (quantity === 0) {
      await tx.delete(groupItems).where(eq(groupItems.id, target.id));
    } else {
      const otherQty = (
        await tx
          .select({ quantity: groupItems.quantity })
          .from(groupItems)
          .where(eq(groupItems.groupId, group.id))
      ).reduce((s, r) => s + r.quantity, 0) - target.quantity;
      if (otherQty + quantity > MAX_GROUP_ITEMS) {
        throw new CommerceError(
          "BAD_REQUEST",
          `Group order cap of ${MAX_GROUP_ITEMS} total items reached.`,
          409
        );
      }
      await tx
        .update(groupItems)
        .set({ quantity, updatedAt: new Date() })
        .where(eq(groupItems.id, target.id));
    }

    await tx
      .update(groupOrders)
      .set({ version: sql`${groupOrders.version} + 1` })
      .where(eq(groupOrders.id, group.id));

    return { ok: true };
  });
}

export async function deleteGroupItem(
  groupId: string,
  viewer: GroupViewer,
  itemId: string
) {
  return db.transaction(async (tx) => {
    const group = await lockGroupRow(tx, groupId);
    if (viewer.kind === "host" && group.hostUserId !== viewer.userId) {
      throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
    }
    if (viewer.kind === "guest" && viewer.groupId !== group.id) {
      throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
    }
    assertMutableGroup(group);

    const rows = await tx
      .select()
      .from(groupItems)
      .where(and(eq(groupItems.id, itemId), eq(groupItems.groupId, group.id)))
      .limit(1);
    if (rows.length === 0) {
      throw new CommerceError("NOT_FOUND", "Group item not found.", 404);
    }
    const target = rows[0];
    // Host can remove ANY item; guests can remove ONLY their own.
    if (viewer.kind === "guest" && target.ownerKey !== viewer.participantId) {
      throw new CommerceError("BAD_REQUEST", "You can only remove your own items.", 403);
    }

    await tx.delete(groupItems).where(eq(groupItems.id, target.id));
    await tx
      .update(groupOrders)
      .set({ version: sql`${groupOrders.version} + 1` })
      .where(eq(groupOrders.id, group.id));

    return { ok: true };
  });
}

export async function removeGroupParticipant(
  groupId: string,
  host: AuthenticatedUser,
  participantId: string
) {
  return db.transaction(async (tx) => {
    const group = await lockGroupRow(tx, groupId);
    if (group.hostUserId !== host.userId) {
      throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
    }
    assertMutableGroup(group, true);

    const deleted = await tx
      .delete(groupParticipants)
      .where(
        and(
          eq(groupParticipants.id, participantId),
          eq(groupParticipants.groupId, group.id)
        )
      )
      .returning({ id: groupParticipants.id });
    if (deleted.length === 0) {
      throw new CommerceError("NOT_FOUND", "Participant not found.", 404);
    }

    // Cascade deletes participant's group_items and invalidates their cookie via session_token_hash removal.
    await tx
      .update(groupOrders)
      .set({ version: sql`${groupOrders.version} + 1` })
      .where(eq(groupOrders.id, group.id));

    return { ok: true };
  });
}

export async function setGroupLocked(
  groupId: string,
  host: AuthenticatedUser,
  locked: boolean
) {
  return db.transaction(async (tx) => {
    const group = await lockGroupRow(tx, groupId);
    if (group.hostUserId !== host.userId) {
      throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
    }
    assertMutableGroup(group, true);

    await tx
      .update(groupOrders)
      .set({
        lockedAt: locked ? (group.lockedAt ?? new Date()) : null,
        version: sql`${groupOrders.version} + 1`,
      })
      .where(eq(groupOrders.id, group.id));

    return { ok: true, status: locked ? "LOCKED" : "OPEN" };
  });
}

export async function revokeGroupOrder(groupId: string, host: AuthenticatedUser) {
  return db.transaction(async (tx) => {
    const group = await lockGroupRow(tx, groupId);
    if (group.hostUserId !== host.userId) {
      throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
    }
    if (!group.revokedAt) {
      await tx
        .update(groupOrders)
        .set({
          revokedAt: new Date(),
          version: sql`${groupOrders.version} + 1`,
        })
        .where(eq(groupOrders.id, group.id));
    }
    return { ok: true, status: "REVOKED" as GroupStatus };
  });
}

export async function checkoutGroupOrder(
  groupId: string,
  host: AuthenticatedUser,
  options?: { replace_cart?: boolean }
) {
  const enforceHours = getEnforceHours();

  return db.transaction(async (tx) => {
    const group = await lockGroupRow(tx, groupId);
    if (group.hostUserId !== host.userId) {
      throw new CommerceError("NOT_FOUND", "Group order not found.", 404);
    }
    assertMutableGroup(group, true);

    const rest = await getSafeRestaurant(tx, group.restaurantId);
    const hostProf = await getHostProfile(tx, host.userId);

    // Ensure host cart exists.
    let [hostCart] = await tx
      .select()
      .from(carts)
      .where(eq(carts.userId, host.userId))
      .limit(1);
    if (!hostCart) {
      const [created] = await tx
        .insert(carts)
        .values({ userId: host.userId, sessionAllergens: [] })
        .onConflictDoNothing({ target: carts.userId })
        .returning();
      hostCart = created ?? (
        await tx.select().from(carts).where(eq(carts.userId, host.userId)).limit(1)
      )[0];
    }

    const existingCartItems = await tx
      .select({ id: cartItems.id })
      .from(cartItems)
      .where(eq(cartItems.cartId, hostCart.id));

    // Idempotent if this exact group is already copied into the host's non-empty cart.
    if (hostCart.groupOrderId === group.id && existingCartItems.length > 0) {
      return { ok: true, idempotent: true, group_id: group.id };
    }

    // If host cart already has other items (normal or another group), require explicit replace_cart.
    if (existingCartItems.length > 0 && options?.replace_cart !== true) {
      throw new CommerceError(
        "CART_NOT_EMPTY",
        "Your cart already has items. Confirm replacing your cart to check out this group order.",
        409
      );
    }

    const [gItems, gParticipants] = await Promise.all([
      tx
        .select()
        .from(groupItems)
        .where(eq(groupItems.groupId, group.id)),
      tx
        .select()
        .from(groupParticipants)
        .where(eq(groupParticipants.groupId, group.id)),
    ]);

    if (gItems.length === 0) {
      throw new CommerceError("EMPTY_CART", "This group order has no items yet.", 400);
    }

    const pMap = new Map(gParticipants.map((p) => [p.id, p]));
    const dRows = await tx
      .select()
      .from(dishes)
      .where(eq(dishes.restaurantId, group.restaurantId));
    const dMap = new Map(dRows.map((d) => [d.id, d]));

    // Re-validate EVERY group line against its owner's constraints + restaurant open.
    const cartRowsToInsert: Array<{
      cartId: string;
      dishId: string;
      quantity: number;
      ownerKey: string;
      ownerName: string | null;
      ownerConstraints: OwnerConstraints | null;
    }> = [];

    let total = 0;
    for (const gi of gItems) {
      const dish = dMap.get(gi.dishId);
      if (!dish) {
        throw new CommerceError("NOT_FOUND", `Dish ${gi.dishId} is no longer available.`, 400);
      }

      const isHost = gi.ownerKey === "host";
      let policy: { diet: Diet; profileAllergens: string[] };
      let ownerName: string | null = null;
      let ownerConstraints: OwnerConstraints | null = null;

      if (isHost) {
        policy = {
          diet: hostProf.diet as Diet,
          profileAllergens: hostProf.allergens,
        };
      } else {
        const p = pMap.get(gi.ownerKey);
        if (!p) continue;
        ownerName = p.displayName;
        ownerConstraints = {
          diet: p.diet as Diet,
          allergens: p.allergens,
        };
        policy = {
          diet: p.diet as Diet,
          profileAllergens: p.allergens,
        };
      }

      const safety = evaluateDishSafety(
        {
          veg_type: dish.vegType,
          jain_friendly: dish.jainFriendly,
          allergens: dish.allergens,
        },
        rest,
        policy,
        { enforceHours }
      );
      if (!safety.allowed) {
        throw new CommerceError(
          safety.reasons[0].code,
          `${dish.name}: ${safety.reasons[0].reason}`,
          400
        );
      }

      total += dish.price * gi.quantity;
      cartRowsToInsert.push({
        cartId: hostCart.id,
        dishId: dish.id,
        quantity: gi.quantity,
        ownerKey: gi.ownerKey,
        ownerName,
        ownerConstraints,
      });
    }

    if (cartRowsToInsert.length === 0) {
      throw new CommerceError("EMPTY_CART", "This group order has no valid items.", 400);
    }

    // Replace host cart atomically with group lines, auto-lock group, void old confirmations.
    await tx.delete(cartItems).where(eq(cartItems.cartId, hostCart.id));
    await tx.insert(cartItems).values(cartRowsToInsert);
    await tx
      .update(carts)
      .set({
        restaurantId: rest.id,
        groupOrderId: group.id,
        sessionAllergens: [],
        // Profile budget is a warning only for group checkout; only explicit max_total blocks.
        maxTotal: null,
        version: hostCart.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(carts.id, hostCart.id));
    await tx
      .update(confirmations)
      .set({ expiresAt: new Date(0) })
      .where(
        and(eq(confirmations.userId, host.userId), isNull(confirmations.usedAt))
      );
    await tx
      .update(groupOrders)
      .set({
        lockedAt: group.lockedAt ?? new Date(),
        version: sql`${groupOrders.version} + 1`,
      })
      .where(eq(groupOrders.id, group.id));

    const warnings: string[] = [];
    if (total > hostProf.budget) {
      warnings.push(
        `Group total ₹${total} exceeds your default profile budget of ₹${hostProf.budget}.`
      );
    }
    if (requiresHighValueConfirm(total)) {
      warnings.push(
        "Orders above ₹2,000 require an extra confirmation before placing."
      );
    }

    return {
      ok: true,
      idempotent: false,
      group_id: group.id,
      total,
      high_value: requiresHighValueConfirm(total),
      warnings,
    };
  });
}
