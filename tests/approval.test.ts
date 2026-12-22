import { describe, expect, it } from "vitest";
import {
  checkPlaceOrderGate,
  isExplicitApproval,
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
