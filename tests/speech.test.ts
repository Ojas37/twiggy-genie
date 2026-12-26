import { describe, expect, it } from "vitest";
import { cleanTextForSpeech } from "../src/lib/speech";

describe("cleanTextForSpeech", () => {
  it("strips markdown formatting, headings, links, and table dividers", () => {
    const raw = `### Preview Ready
| # | Dish | Price |
|---|---|---|
| 1 | **Kadai Paneer** | ₹272 |
See [order details](https://example.com/orders) and _enjoy_!`;
    const clean = cleanTextForSpeech(raw);
    expect(clean).not.toContain("**");
    expect(clean).not.toContain("###");
    expect(clean).not.toContain("|");
    expect(clean).not.toContain("---");
    expect(clean).not.toContain("https://");
    expect(clean).toContain("Kadai Paneer");
    expect(clean).toContain("272 rupees");
    expect(clean).toContain("order details");
    expect(clean).toContain("enjoy");
  });

  it("strips fenced code blocks, inline tool JSON, and model control tokens", () => {
    const raw = `Added to cart.
\`\`\`json
{"dish_id":"D1823","price":296,"quantity":1}
\`\`\`
{"error":{"code":"OVER_BUDGET","reason":"too expensive"}}
<|channel|>Ready for preview.`;
    const clean = cleanTextForSpeech(raw);
    expect(clean).not.toContain("```");
    expect(clean).not.toContain("dish_id");
    expect(clean).not.toContain("OVER_BUDGET");
    expect(clean).not.toContain("channel");
    expect(clean).toContain("Added to cart.");
    expect(clean).toContain("Ready for preview.");
  });

  it("strips dish IDs, restaurant IDs, confirmation IDs, and UUID order IDs", () => {
    const raw =
      "Order placed! Order ID: 83329340-5e88-4dd6-bb22-5e74f4f578b1 from Urban Junction 109 (R109): 2× Pani Puri (D2721) · conf-abc123 · Total ₹184";
    const clean = cleanTextForSpeech(raw);
    expect(clean).not.toContain("D2721");
    expect(clean).not.toContain("R109");
    expect(clean).not.toContain("83329340-5e88-4dd6-bb22-5e74f4f578b1");
    expect(clean).not.toContain("conf-abc123");
    expect(clean).not.toContain("()");
    expect(clean).toContain("Urban Junction 109");
    expect(clean).toContain("Pani Puri");
    expect(clean).toContain("184 rupees");
  });

  it("reads rupee amounts including commas and handles Hinglish cleanly", () => {
    const raw = "Haan, 2 plate Kadai Paneer (D1815) ₹ 544 ya ₹2,058 total kar diya! Boliye ₹ confirm?";
    const clean = cleanTextForSpeech(raw);
    expect(clean).toContain("Haan, 2 plate Kadai Paneer");
    expect(clean).toContain("544 rupees");
    expect(clean).toContain("2,058 rupees");
    expect(clean).toContain("rupees");
    expect(clean).not.toContain("₹");
    expect(clean).not.toContain("D1815");
    expect(clean).toContain("kar diya!");
  });

  it("handles empty strings and respects maxLen on word boundaries", () => {
    expect(cleanTextForSpeech("")).toBe("");
    const longText = Array.from({ length: 120 }, (_, i) => `dish${i}`).join(" ");
    const clean = cleanTextForSpeech(longText, 80);
    expect(clean.length).toBeLessThanOrEqual(80);
    expect(clean.endsWith(" ")).toBe(false);
  });
});
