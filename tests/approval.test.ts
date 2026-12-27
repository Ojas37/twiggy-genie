import { describe, expect, it } from "vitest";
import {
  checkGroundedReply,
  checkPlaceOrderGate,
  extractOfferedOptions,
  isExplicitApproval,
  resolveNumberedOption,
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
  const approvals = [
    "yes",
    "y",
    "ok",
    "okay",
    "confirm",
    "confirmed",
    "place it",
    "place the order",
    "go ahead",
    "Yes, go ahead!",
    "confirm and place the order",
    "haan",
    "haan kar do",
    "ha kar do",
    "ha order kar do",
    "haan confirm",
    "theek hai",
    "kar do",
    "yes please",
    "yes, place it",
    "ok, confirm",
    "sounds good!",
  ];

  const nonApprovals = [
    "do plate paneer kar do",
    "ek aur kar do",
    "yes but make it two",
    "haan par kam spicy kar do",
    "kar do cancel",
    "yes?",
    "why not",
    "nahi mat karo",
    "add raita kar do",
    "double kar do",
    "no wait",
    "yes, swap the paneer",
    "how long will it take?",
    "order something spicy",
    "haan 2 kar do",
    "ruk jao",
    "teen naan aur daal do",
    "paneer butter masala kar do",
    "yes go ahead please confirm and place my order now",
    "badal diya kya",
    "zyada spicy kar do",
    "haan but remove dosa",
  ];

  it("accepts all 22 short explicit approval phrases including Hinglish", () => {
    for (const phrase of approvals) {
      expect(isExplicitApproval(phrase), `Expected approval: ${phrase}`).toBe(true);
    }
  });

  it("rejects all 22 edits, quantities, negations, questions, and Hinglish non-approvals", () => {
    for (const phrase of nonApprovals) {
      expect(isExplicitApproval(phrase), `Expected rejection: ${phrase}`).toBe(false);
    }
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

  it("blocks same-turn preview_order + place_order even when user typed 'yes'", () => {
    expect(
      checkPlaceOrderGate("yes", "conf-new", normalPreview, null)
    ).toMatchObject({
      allowed: false,
      code: "CONFIRMATION_REQUIRED",
    });
    expect(
      checkPlaceOrderGate("yes", "conf-1", normalPreview, "conf-other")
    ).toMatchObject({
      allowed: false,
      code: "CONFIRMATION_REQUIRED",
    });
    expect(
      checkPlaceOrderGate("yes", "conf-1", normalPreview, "conf-1")
    ).toEqual({
      allowed: true,
      confirmHighValue: false,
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
    ).toContain("confirmation ID");

    expect(
      checkGroundedReply("I've added D2721 to your cart.", [
        { name: "search_restaurants", ok: true },
      ])
    ).toContain("No matching change");

    expect(
      checkGroundedReply("Your order has been placed!", [
        { name: "preview_order", ok: true },
      ])
    ).toContain("not been placed");

    expect(
      checkGroundedReply("Your order has been placed!", [
        { name: "place_order", ok: true },
      ])
    ).toBeNull();
  });

  it("blocks 12+ ungrounded cart/cancel/order claims including Hinglish and mismatches", () => {
    const cartCtx = {
      realCart: {
        items: [{ dish_id: "D1815", name: "Kadai Paneer (Regular)", quantity: 1, price: 272 }],
        total: 272,
      },
      latestError: { code: "OVER_BUDGET", reason: "Projected total ₹409 exceeds ₹300." },
    };

    const ungroundedClaims = [
      "Replaced in your cart (Tadka Cafe 73) — 1× Kadai Paneer (Mild) (D1823, ₹296)",
      "Swapped D1815 for D1823!",
      "Removed D1815 from your cart.",
      "Updated Paneer Butter Masala (Large) [D1819] to quantity 2.",
      "Changed your dish to D1816.",
      "Added D1816 to your cart.",
      "I've put D1823 in your cart.",
      "Your cart now has D1823.",
      "Set to 2 items of D1815.",
      "Maine D1815 ko D1823 se badal diya.",
      "D1815 hata diya aapke cart se.",
      "D1823 add kar diya cart mein.",
      "Order has been cancelled.",
    ];

    for (const claim of ungroundedClaims) {
      const res = checkGroundedReply(
        claim,
        [],
        { ...cartCtx, userMessage: claim }
      );
      expect(res, `Expected grounding block for: ${claim}`).not.toBeNull();
    }

    // Truthful Hinglish fallback includes real cart & error
    const hiFallback = checkGroundedReply(
      "Maine badal diya D1823!",
      [{ name: "update_cart_item", ok: false, output: { error: { code: "OVER_BUDGET", reason: "Projected total ₹409 exceeds ₹300." } } }],
      { ...cartCtx, userMessage: "2 ko badal do" }
    );
    expect(hiFallback).toContain("OVER_BUDGET");
    expect(hiFallback).toContain("D1815");
    expect(hiFallback).toContain("cart");

    // Dish ID mismatch against a successful tool output is caught
    const idMismatch = checkGroundedReply(
      "Replaced with D1823 in your cart.",
      [{ name: "update_cart_item", ok: true, output: { items: [{ dish_id: "D1815", quantity: 1 }] } }],
      cartCtx
    );
    expect(idMismatch).toContain("No matching change");

    // Quantity mismatch against a successful tool output is caught
    const qtyMismatch = checkGroundedReply(
      "Updated [D1819] to quantity 2.",
      [{ name: "update_cart_item", ok: true, output: { items: [{ dish_id: "D1819", quantity: 1 }] } }]
    );
    expect(qtyMismatch).toContain("No matching change");

    // Valid matching swap passes
    expect(
      checkGroundedReply(
        "Replaced with D1819 × 1.",
        [{ name: "update_cart_item", ok: true, output: { items: [{ dish_id: "D1819", quantity: 1 }] } }]
      )
    ).toBeNull();

    // Valid honest negative reply passes
    expect(
      checkGroundedReply("I couldn't replace D1815 because of your ₹300 limit.", [])
    ).toBeNull();

    // Hallucinated "restaurant isn't open" when preview_order actually succeeded is replaced with real preview summary
    const falseClosed = checkGroundedReply(
      "I can't place the order right now because the restaurant isn't open, so I can't preview it.",
      [
        {
          name: "preview_order",
          ok: true,
          output: {
            confirmation_id: "conf-real-123",
            total: 184,
            eta_minutes: 27,
            restaurant: { name: "Urban Junction 109" },
            high_value: false,
          },
        },
      ]
    );
    expect(falseClosed).toContain("conf-real-123");
    expect(falseClosed).toContain("₹184");
    expect(falseClosed).toContain("Urban Junction 109");
  });

  it("extracts and resolves numbered options including English and Hinglish ordinals", () => {
    const offered = extractOfferedOptions(
      "Options:\n1. Keep Kadai Paneer (Regular) (D1815, ₹272)\n2. Replace with Paneer Butter Masala (Large) [D1819] ₹272"
    );
    expect(offered).toHaveLength(2);
    expect(offered[0].dish_id).toBe("D1815");
    expect(offered[1].dish_id).toBe("D1819");

    expect(resolveNumberedOption("2", offered)?.dish_id).toBe("D1819");
    expect(resolveNumberedOption("the second one", offered)?.dish_id).toBe("D1819");
    expect(resolveNumberedOption("doosra", offered)?.dish_id).toBe("D1819");
    expect(resolveNumberedOption("first", offered)?.dish_id).toBe("D1815");
    expect(resolveNumberedOption("pehla", offered)?.dish_id).toBe("D1815");
    expect(resolveNumberedOption("9", offered)).toBeNull();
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
