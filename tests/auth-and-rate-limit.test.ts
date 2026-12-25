import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSessionValue,
  generateApiToken,
  hashApiToken,
  isAllowedOrigin,
  verifySessionValue,
} from "../src/lib/auth";
import { checkRateLimit, resetRateLimits } from "../src/lib/rate-limit";
import { acquireUserChatLock, releaseUserChatLock } from "../src/lib/llm";

describe("session cookie signing", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_SECRET", "0123456789abcdef0123456789abcdef");
  });

  it("round-trips a valid session value and rejects tampered ones", () => {
    const now = new Date("2026-12-21T10:00:00.000Z");
    const cookie = createSessionValue("user-123", now);
    expect(verifySessionValue(cookie, now)).toBe("user-123");
    expect(verifySessionValue(`${cookie}x`, now)).toBeNull();
    expect(verifySessionValue("invalid", now)).toBeNull();
  });

  it("rejects expired session cookies", () => {
    const createdAt = new Date("2026-12-21T10:00:00.000Z");
    const cookie = createSessionValue("user-123", createdAt);
    const eightDaysLater = new Date(createdAt.getTime() + 8 * 24 * 60 * 60 * 1000);
    expect(verifySessionValue(cookie, eightDaysLater)).toBeNull();
  });
});

describe("API token hashing", () => {
  it("generates unique bearer tokens and hashes deterministically", () => {
    const t1 = generateApiToken();
    const t2 = generateApiToken();
    expect(t1).not.toBe(t2);
    expect(t1.startsWith("twg_")).toBe(true);
    expect(hashApiToken(t1)).toBe(hashApiToken(t1));
    expect(hashApiToken(t1)).not.toBe(t1);
    expect(hashApiToken(t1)).toHaveLength(64);
  });
});

describe("Origin check", () => {
  it("allows requests without Origin header (CLI/MCP clients)", () => {
    const req = new Request("https://twiggy.example/mcp", { method: "POST" });
    expect(isAllowedOrigin(req)).toBe(true);
  });

  it("allows same-origin and blocks cross-origin browser requests", () => {
    const same = new Request("https://twiggy.example/mcp", {
      method: "POST",
      headers: { Origin: "https://twiggy.example" },
    });
    const cross = new Request("https://twiggy.example/mcp", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });
    expect(isAllowedOrigin(same)).toBe(true);
    expect(isAllowedOrigin(cross)).toBe(false);
  });
});

describe("rate limiter", () => {
  beforeEach(() => {
    resetRateLimits();
  });

  it("enforces limit within window and resets after window expires", () => {
    expect(checkRateLimit("k", 2, 1000, 0).allowed).toBe(true);
    expect(checkRateLimit("k", 2, 1000, 100).allowed).toBe(true);
    const blocked = checkRateLimit("k", 2, 1000, 200);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(1);
    expect(checkRateLimit("k", 2, 1000, 1001).allowed).toBe(true);
  });
});

describe("per-user chat concurrency guard", () => {
  it("allows one in-flight chat request per user until released", () => {
    expect(acquireUserChatLock("u-1")).toBe(true);
    expect(acquireUserChatLock("u-1")).toBe(false);
    expect(acquireUserChatLock("u-2")).toBe(true);
    releaseUserChatLock("u-1");
    expect(acquireUserChatLock("u-1")).toBe(true);
    releaseUserChatLock("u-1");
    releaseUserChatLock("u-2");
  });
});
