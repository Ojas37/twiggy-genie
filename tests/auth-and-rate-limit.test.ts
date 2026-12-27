import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSessionValue,
  generateApiToken,
  hashApiToken,
  isAllowedOrigin,
  normalizeCityName,
  verifySessionPayload,
  verifySessionValue,
} from "../src/lib/auth";
import {
  checkRateLimit,
  DEFAULT_EVAL_TOKEN_RATE_LIMIT,
  getEvalTokenRateLimit,
  isEvalUserCapReached,
  MAX_ACTIVE_EVAL_USERS,
  resetRateLimits,
} from "../src/lib/rate-limit";
import {
  acquireMemoryChatLock,
  CHAT_LOCK_TIMEOUT_MS,
  releaseMemoryChatLock,
} from "../src/lib/llm";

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

  it("embeds token_version so logout invalidation detects stale cookies", () => {
    const now = new Date("2026-12-21T10:00:00.000Z");
    const v1 = createSessionValue("user-123", now, 1);
    const v2 = createSessionValue("user-123", now, 2);
    expect(verifySessionPayload(v1, now)).toEqual({ uid: "user-123", tv: 1 });
    expect(verifySessionPayload(v2, now)).toEqual({ uid: "user-123", tv: 2 });
    expect(verifySessionPayload(v1, now)?.tv).not.toBe(
      verifySessionPayload(v2, now)?.tv
    );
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

  it("allows localhost MCP Inspector origin only when opted in and maps city aliases", () => {
    const inspector = new Request("https://twiggy.example/mcp", {
      method: "POST",
      headers: { Origin: "http://localhost:6274" },
    });
    expect(isAllowedOrigin(inspector, { allowLocalhostInspector: true })).toBe(true);
    expect(normalizeCityName("Bangalore")).toBe("bengaluru");
    expect(normalizeCityName("Bombay")).toBe("mumbai");
    expect(normalizeCityName("New Delhi")).toBe("delhi");
    expect(normalizeCityName("Madras")).toBe("chennai");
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

  it("defaults /api/eval/token limit to 600/hr and parses valid overrides safely", () => {
    expect(DEFAULT_EVAL_TOKEN_RATE_LIMIT).toBe(600);
    expect(getEvalTokenRateLimit("")).toBe(600);
    expect(getEvalTokenRateLimit("250")).toBe(250);
    expect(getEvalTokenRateLimit("0")).toBe(600);
    expect(getEvalTokenRateLimit("-10")).toBe(600);
    expect(getEvalTokenRateLimit("abc")).toBe(600);
  });

  it("triggers eval-user safety valve only above 5000 active eval users", () => {
    expect(MAX_ACTIVE_EVAL_USERS).toBe(5000);
    expect(isEvalUserCapReached(5000)).toBe(false);
    expect(isEvalUserCapReached(5001)).toBe(true);
  });
});

describe("per-user chat concurrency guard", () => {
  it("allows one in-flight chat request per user until released or 60s timeout expires", () => {
    expect(acquireMemoryChatLock("u-1", 1000)).toBe(true);
    expect(acquireMemoryChatLock("u-1", 1000 + CHAT_LOCK_TIMEOUT_MS - 1)).toBe(false);
    expect(acquireMemoryChatLock("u-2", 2000)).toBe(true);
    // Crashed request self-heals after 60s TTL.
    expect(acquireMemoryChatLock("u-1", 1000 + CHAT_LOCK_TIMEOUT_MS)).toBe(true);
    releaseMemoryChatLock("u-1");
    expect(acquireMemoryChatLock("u-1", 1000 + CHAT_LOCK_TIMEOUT_MS)).toBe(true);
    releaseMemoryChatLock("u-1");
    releaseMemoryChatLock("u-2");
  });
});
