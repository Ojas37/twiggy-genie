import { createHash, randomBytes } from "node:crypto";
import type { GuardrailCode } from "./guardrails";

export type CommerceErrorCode =
  | GuardrailCode
  | "CONFIRMATION_REQUIRED"
  | "CONFIRMATION_EXPIRED"
  | "HIGH_VALUE_CONFIRMATION_REQUIRED"
  | "CANNOT_CANCEL"
  | "NOT_FOUND"
  | "DIFFERENT_RESTAURANT"
  | "CART_NOT_EMPTY"
  | "EMPTY_CART"
  | "BAD_REQUEST";

export class CommerceError extends Error {
  readonly code: CommerceErrorCode;
  readonly status: number;

  constructor(code: CommerceErrorCode, message: string, status = 400) {
    super(message);
    this.name = "CommerceError";
    this.code = code;
    this.status = status;
  }
}

export interface Coordinates {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371;
// 20 km/h average city speed => 3 minutes per km.
const MINUTES_PER_KM = 3;

export function haversineKm(a: Coordinates, b: Coordinates): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function calculateEtaMinutes(
  prepMinutesList: readonly number[],
  restaurantCoords: Coordinates,
  userCoords: Coordinates
): number {
  const longestPrep =
    prepMinutesList.length > 0 ? Math.max(...prepMinutesList) : 0;
  const travelMinutes = haversineKm(restaurantCoords, userCoords) * MINUTES_PER_KM;
  return Math.round(longestPrep + travelMinutes);
}

export function computeCartTotal(
  items: readonly { price: number; quantity: number }[]
): number {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}

export const ORDER_STAGES = [
  { status: "PLACED", offsetSeconds: 0 },
  { status: "ACCEPTED", offsetSeconds: 30 },
  { status: "PREPARING", offsetSeconds: 60 },
  { status: "OUT_FOR_DELIVERY", offsetSeconds: 180 },
  { status: "DELIVERED", offsetSeconds: 300 },
] as const;

export type OrderStatus =
  | (typeof ORDER_STAGES)[number]["status"]
  | "CANCELLED";

export interface TimelineEntry {
  status: OrderStatus;
  at: string;
  reached: boolean;
}

export function computeOrderLifecycle(
  placedAt: Date,
  cancelledAt: Date | null,
  now: Date = new Date(),
  simSpeed = 1
): { status: OrderStatus; timeline: TimelineEntry[]; canCancel: boolean } {
  const speed = Number.isFinite(simSpeed) && simSpeed > 0 ? simSpeed : 1;
  const elapsedSeconds = Math.max(0, (now.getTime() - placedAt.getTime()) / 1000);

  if (cancelledAt) {
    const cancelElapsed = Math.max(
      0,
      (cancelledAt.getTime() - placedAt.getTime()) / 1000
    );
    const timeline: TimelineEntry[] = ORDER_STAGES.filter(
      (stage) => stage.offsetSeconds / speed <= cancelElapsed
    ).map((stage) => ({
      status: stage.status,
      at: new Date(placedAt.getTime() + (stage.offsetSeconds / speed) * 1000).toISOString(),
      reached: true,
    }));
    timeline.push({
      status: "CANCELLED",
      at: cancelledAt.toISOString(),
      reached: true,
    });
    return { status: "CANCELLED", timeline, canCancel: false };
  }

  let status: OrderStatus = "PLACED";
  const timeline: TimelineEntry[] = ORDER_STAGES.map((stage) => {
    const stageSeconds = stage.offsetSeconds / speed;
    const reached = elapsedSeconds >= stageSeconds;
    if (reached) status = stage.status;
    return {
      status: stage.status,
      at: new Date(placedAt.getTime() + stageSeconds * 1000).toISOString(),
      reached,
    };
  });

  return {
    status,
    timeline,
    canCancel: canCancelOrder(status),
  };
}

export function canCancelOrder(status: OrderStatus): boolean {
  return status === "PLACED" || status === "ACCEPTED";
}

export const CONFIRMATION_TTL_MS = 5 * 60 * 1000;

export function generateConfirmationId(): string {
  return randomBytes(24).toString("base64url");
}

export function hashOwnerConstraints(
  constraints: { diet: string; allergens: readonly string[] } | null | undefined
): string | null {
  if (!constraints) return null;
  const canonical = JSON.stringify({
    diet: constraints.diet,
    allergens: [...constraints.allergens].map((a) => a.trim().toLowerCase()).sort(),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function computeCartHash(input: {
  restaurantId: string;
  items: readonly {
    dish_id: string;
    quantity: number;
    owner_key?: string;
    owner_constraints_hash?: string | null;
  }[];
  total: number;
  address: string;
}): string {
  const sortedItems = [...input.items]
    .sort((a, b) => {
      const byDish = a.dish_id.localeCompare(b.dish_id);
      if (byDish !== 0) return byDish;
      return (a.owner_key ?? "host").localeCompare(b.owner_key ?? "host");
    })
    .map(
      (item) =>
        `${item.dish_id}:${item.owner_key ?? "host"}:${item.owner_constraints_hash ?? "host"}:${item.quantity}`
    );
  const payload = JSON.stringify({
    restaurantId: input.restaurantId,
    items: sortedItems,
    total: input.total,
    address: input.address.trim(),
  });
  return createHash("sha256").update(payload).digest("hex");
}

export function isConfirmationExpired(
  expiresAt: Date,
  now: Date = new Date()
): boolean {
  return now.getTime() >= expiresAt.getTime();
}
