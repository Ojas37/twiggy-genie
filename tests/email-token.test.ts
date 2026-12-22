import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEmailVerifyToken,
  parseEmailVerifyToken,
} from "../src/lib/email";

describe("email verification tokens", () => {
  beforeEach(() => {
    vi.stubEnv("AUTH_SECRET", "0123456789abcdef0123456789abcdef");
  });

  it("round-trips valid token and normalizes email", () => {
    const now = new Date("2026-12-22T12:00:00.000Z");
    const token = createEmailVerifyToken("user-1", "User@Example.COM", now);
    expect(parseEmailVerifyToken(token, now)).toEqual({
      userId: "user-1",
      email: "user@example.com",
    });
  });

  it("rejects tampered and expired tokens", () => {
    const now = new Date("2026-12-22T12:00:00.000Z");
    const token = createEmailVerifyToken("user-1", "u@example.com", now);
    expect(parseEmailVerifyToken(`${token}x`, now)).toBeNull();
    const twoDaysLater = new Date(now.getTime() + 48 * 60 * 60 * 1000);
    expect(parseEmailVerifyToken(token, twoDaysLater)).toBeNull();
  });
});
