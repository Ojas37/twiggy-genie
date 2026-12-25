import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEmailVerifyToken,
  escapeHtml,
  isOrderEmailDailyQuotaAllowed,
  isVerificationEmailAllowed,
  MAX_ORDER_EMAILS_PER_DAY,
  parseEmailVerifyToken,
  stripCrlf,
  VERIFICATION_EMAIL_COOLDOWN_MS,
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

describe("email header & HTML sanitization", () => {
  it("strips CRLF characters from headers/subjects", () => {
    expect(stripCrlf("Cafe\r\nBcc: evil@x.com")).toBe("Cafe Bcc: evil@x.com");
  });

  it("HTML-escapes dynamic fields to prevent XSS in email clients", () => {
    expect(escapeHtml(`<script>alert("x")</script>'&`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&#39;&amp;"
    );
  });
});

describe("email rate limits", () => {
  it("allows 1 verification email per address per hour", () => {
    const now = new Date("2026-12-25T14:00:00.000Z");
    expect(isVerificationEmailAllowed(null, now)).toBe(true);
    expect(
      isVerificationEmailAllowed(
        new Date(now.getTime() - (VERIFICATION_EMAIL_COOLDOWN_MS - 1000)),
        now
      )
    ).toBe(false);
    expect(
      isVerificationEmailAllowed(
        new Date(now.getTime() - VERIFICATION_EMAIL_COOLDOWN_MS),
        now
      )
    ).toBe(true);
  });

  it("enforces max 5 order emails per recipient per day", () => {
    expect(MAX_ORDER_EMAILS_PER_DAY).toBe(5);
    expect(isOrderEmailDailyQuotaAllowed(0)).toBe(true);
    expect(isOrderEmailDailyQuotaAllowed(4)).toBe(true);
    expect(isOrderEmailDailyQuotaAllowed(5)).toBe(false);
    expect(isOrderEmailDailyQuotaAllowed(12)).toBe(false);
  });
});
