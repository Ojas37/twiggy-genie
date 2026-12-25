import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import SafeMarkdown, { parseSafeMarkdown } from "../src/components/SafeMarkdown";

describe("SafeMarkdown", () => {
  it("renders bold, inline code, bullet lists, numbered lists, and line breaks", () => {
    const sample = [
      "Options for **Kadai Paneer (Regular)** `D1815`:",
      "",
      "1. First item",
      "2. Second item",
      "",
      "- **Total:** ₹272",
      "- **ETA:** ~26 min",
    ].join("\n");

    const blocks = parseSafeMarkdown(sample);
    expect(blocks).toHaveLength(3);
    expect(blocks[0].kind).toBe("p");
    expect(blocks[1].kind).toBe("ol");
    expect(blocks[2].kind).toBe("ul");

    const html = renderToStaticMarkup(React.createElement(SafeMarkdown, { content: sample }));
    expect(html).toContain("<strong");
    expect(html).toContain("Kadai Paneer (Regular)");
    expect(html).toContain("<code");
    expect(html).toContain("D1815");
    expect(html).toContain("<ol");
    expect(html).toContain("<ul");
  });

  it("escapes raw HTML tags strictly as plain text (no XSS)", () => {
    const xss = `Hello <img src=x onerror=alert(1)> and <script>alert("xss")</script>`;
    const html = renderToStaticMarkup(React.createElement(SafeMarkdown, { content: xss }));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
  });
});
