import { describe, expect, it } from "vitest";
import {
  calculateEtaMinutes,
  canCancelOrder,
  computeCartHash,
  computeCartTotal,
  computeOrderLifecycle,
  CONFIRMATION_TTL_MS,
  generateConfirmationId,
  haversineKm,
  isConfirmationExpired,
} from "../src/lib/commerce-math";

describe("ETA & distance math", () => {
  it("computes haversine distance near 0 for identical coordinates", () => {
    const p = { lat: 12.9716, lng: 77.5946 };
    expect(haversineKm(p, p)).toBeCloseTo(0, 6);
  });

  it("uses longest dish prep time plus 3 min/km travel", () => {
    const origin = { lat: 12.9716, lng: 77.5946 };
    // ~1.11 km north (0.01 deg latitude) => ~3.33 min travel
    const dest = { lat: 12.9816, lng: 77.5946 };
    expect(calculateEtaMinutes([10, 25, 15], origin, dest)).toBe(28);
    expect(calculateEtaMinutes([], origin, origin)).toBe(0);
  });

  it("computes cart total as price * quantity with no fees", () => {
    expect(
      computeCartTotal([
        { price: 150, quantity: 2 },
        { price: 99, quantity: 1 },
      ])
    ).toBe(399);
  });
});

describe("order lifecycle simulator", () => {
  const placedAt = new Date("2026-12-21T10:00:00.000Z");

  it("transitions across all stages at SIM_SPEED=1", () => {
    expect(
      computeOrderLifecycle(placedAt, null, new Date(placedAt.getTime() + 0)).status
    ).toBe("PLACED");
    expect(
      computeOrderLifecycle(placedAt, null, new Date(placedAt.getTime() + 30_000))
        .status
    ).toBe("ACCEPTED");
    expect(
      computeOrderLifecycle(placedAt, null, new Date(placedAt.getTime() + 60_000))
        .status
    ).toBe("PREPARING");
    expect(
      computeOrderLifecycle(placedAt, null, new Date(placedAt.getTime() + 180_000))
        .status
    ).toBe("OUT_FOR_DELIVERY");
    expect(
      computeOrderLifecycle(placedAt, null, new Date(placedAt.getTime() + 300_000))
        .status
    ).toBe("DELIVERED");
  });

  it("scales transitions with SIM_SPEED", () => {
    // At 10x speed, 30s ACCEPTED happens at 3s and 300s DELIVERED at 30s.
    expect(
      computeOrderLifecycle(placedAt, null, new Date(placedAt.getTime() + 3_000), 10)
        .status
    ).toBe("ACCEPTED");
    expect(
      computeOrderLifecycle(placedAt, null, new Date(placedAt.getTime() + 30_000), 10)
        .status
    ).toBe("DELIVERED");
  });

  it("allows cancellation only while PLACED or ACCEPTED", () => {
    expect(canCancelOrder("PLACED")).toBe(true);
    expect(canCancelOrder("ACCEPTED")).toBe(true);
    expect(canCancelOrder("PREPARING")).toBe(false);
    expect(canCancelOrder("OUT_FOR_DELIVERY")).toBe(false);
    expect(canCancelOrder("DELIVERED")).toBe(false);
    expect(canCancelOrder("CANCELLED")).toBe(false);
  });

  it("treats CANCELLED as terminal with frozen timeline", () => {
    const cancelledAt = new Date(placedAt.getTime() + 40_000);
    const result = computeOrderLifecycle(
      placedAt,
      cancelledAt,
      new Date(placedAt.getTime() + 600_000)
    );
    expect(result.status).toBe("CANCELLED");
    expect(result.canCancel).toBe(false);
    expect(result.timeline.map((t) => t.status)).toEqual([
      "PLACED",
      "ACCEPTED",
      "CANCELLED",
    ]);
  });
});

describe("confirmation ID & hash", () => {
  it("generates unique opaque confirmation IDs", () => {
    const a = generateConfirmationId();
    const b = generateConfirmationId();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(24);
  });

  it("produces order-independent cart hash that changes on item/total/address edit", () => {
    const h1 = computeCartHash({
      restaurantId: "R001",
      items: [
        { dish_id: "D0002", quantity: 1 },
        { dish_id: "D0001", quantity: 2 },
      ],
      total: 600,
      address: "Indiranagar, Bengaluru",
    });
    const h2 = computeCartHash({
      restaurantId: "R001",
      items: [
        { dish_id: "D0001", quantity: 2 },
        { dish_id: "D0002", quantity: 1 },
      ],
      total: 600,
      address: "Indiranagar, Bengaluru",
    });
    const hDiffQty = computeCartHash({
      restaurantId: "R001",
      items: [
        { dish_id: "D0001", quantity: 1 },
        { dish_id: "D0002", quantity: 1 },
      ],
      total: 600,
      address: "Indiranagar, Bengaluru",
    });
    const hDiffTotal = computeCartHash({
      restaurantId: "R001",
      items: [
        { dish_id: "D0001", quantity: 2 },
        { dish_id: "D0002", quantity: 1 },
      ],
      total: 650,
      address: "Indiranagar, Bengaluru",
    });
    const hDiffAddr = computeCartHash({
      restaurantId: "R001",
      items: [
        { dish_id: "D0001", quantity: 2 },
        { dish_id: "D0002", quantity: 1 },
      ],
      total: 600,
      address: "221B Baker Street",
    });

    expect(h1).toBe(h2);
    expect(h1).not.toBe(hDiffQty);
    expect(h1).not.toBe(hDiffTotal);
    expect(h1).not.toBe(hDiffAddr);
  });

  it("enforces 5-minute expiry boundary", () => {
    const createdAt = new Date("2026-12-21T10:00:00.000Z");
    const expiresAt = new Date(createdAt.getTime() + CONFIRMATION_TTL_MS);
    expect(
      isConfirmationExpired(expiresAt, new Date(expiresAt.getTime() - 1))
    ).toBe(false);
    expect(isConfirmationExpired(expiresAt, expiresAt)).toBe(true);
    expect(
      isConfirmationExpired(expiresAt, new Date(expiresAt.getTime() + 1))
    ).toBe(true);
  });
});
