import { describe, expect, it } from "vitest";
import {
  checkGroundedReply,
  checkPlaceOrderGate,
  isExplicitApproval,
  stripModelControlTokens,
  summarizeCompletedMutations,
  type PendingPreview,
} from "../src/lib/approval";

const normalPreview: PendingPreview = {
  confirmation_id: "conf-1",
  total: 343,
  high_value: false,
  high_value_asked: false,
  created_at: "2026-12-22T12:00:00.000Z",
};

const highValuePreview: PendingPreview = {
  confirmation_id: "conf-hv",
  total: 2400,
  high_value: true,
  high_value_asked: false,
  created_at: "2026-12-22T12:00:00.000Z",
};

describe("isExplicitApproval", () => {
  it("accepts clear yes / confirm phrases including Hinglish", () => {
    expect(isExplicitApproval("yes")).toBe(true);
    expect(isExplicitApproval("Yes, go ahead!")).toBe(true);
    expect(isExplicitApproval("confirm and place the order")).toBe(true);
    expect(isExplicitApproval("haan kar do")).toBe(true);
    expect(isExplicitApproval("ok")).toBe(true);
  });

  it("rejects negations, questions, edits, and unrelated text", () => {
    expect(isExplicitApproval("no wait")).toBe(false);
    expect(isExplicitApproval("yes, but make it two")).toBe(false);
    expect(isExplicitApproval("yes, swap the paneer")).toBe(false);
    expect(isExplicitApproval("how long will it take?")).toBe(false);
    expect(isExplicitApproval("order something spicy")).toBe(false);
  });
});

describe("checkPlaceOrderGate", () => {
  it("blocks place_order when there is no pending preview or id mismatch", () => {
    expect(checkPlaceOrderGate("yes", "conf-1", null)).toMatchObject({
      allowed: false,
      code: "CONFIRMATION_REQUIRED",
    });
    expect(checkPlaceOrderGate("yes", "other", normalPreview)).toMatchObject({
      allowed: false,
      code: "CONFIRMATION_REQUIRED",
    });
  });

  it("blocks place_order when user message is not an explicit approval", () => {
    expect(checkPlaceOrderGate("make it two", "conf-1", normalPreview)).toMatchObject({
      allowed: false,
      code: "CONFIRMATION_REQUIRED",
    });
  });

  it("unlocks normal preview on first explicit yes", () => {
    expect(checkPlaceOrderGate("yes, place it", "conf-1", normalPreview)).toEqual({
      allowed: true,
      confirmHighValue: false,
    });
  });

  it("requires a SECOND yes for orders above ₹2,000", () => {
    const first = checkPlaceOrderGate("yes", "conf-hv", highValuePreview);
    expect(first.allowed).toBe(false);
    if (!first.allowed) {
      expect(first.code).toBe("HIGH_VALUE_CONFIRMATION_REQUIRED");
      expect(first.nextPendingPreview?.high_value_asked).toBe(true);
      const second = checkPlaceOrderGate(
        "yes, confirmed",
        "conf-hv",
        first.nextPendingPreview
      );
      expect(second).toEqual({ allowed: true, confirmHighValue: true });
    }
  });
});

describe("groundedness and fallback summary guards", () => {
  it("strips leaked model control tokens", () => {
    expect(stripModelControlTokens("<|channel|>commentary Hello<|end|>")).toBe(
      "commentary Hello"
    );
  });

  it("flags hallucinated add, preview confirmation id, and order placement", () => {
    expect(
      checkGroundedReply("Added: Pani Puri (D2721) × 1\nConfirmation ID: PRV-1234", [
        { name: "search_restaurants", ok: true },
      ])
    ).toContain("preview confirmation");

    expect(
      checkGroundedReply("I've added D2721 to your cart.", [
        { name: "search_restaurants", ok: true },
      ])
    ).toContain("No item was actually added");

    expect(
      checkGroundedReply("Your order has been placed!", [
        { name: "preview_order", ok: true },
      ])
    ).toContain("did not place an order");

    expect(
      checkGroundedReply("Your order has been placed!", [
        { name: "place_order", ok: true },
      ])
    ).toBeNull();
  });

  it("builds truthful continuation summaries when a mutating tool succeeded before a rate limit", () => {
    const cartSummary = summarizeCompletedMutations([
      {
        name: "add_to_cart",
        ok: true,
        output: {
          restaurant: { name: "Urban Junction 109" },
          items: [{ dish_id: "D2721", name: "Pani Puri (Special)", quantity: 1, price: 92 }],
          total: 92,
        },
      },
    ]);
    expect(cartSummary).toContain("Urban Junction 109");
    expect(cartSummary).toContain("D2721");
    expect(cartSummary).toContain("₹92");

    const orderSummary = summarizeCompletedMutations([
      { name: "place_order", ok: true, output: { order_id: "ord-1", total: 184 } },
    ]);
    expect(orderSummary).toContain("ord-1");
    expect(orderSummary).toContain("₹184");
  });
});
