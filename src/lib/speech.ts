/**
 * Cleans an assistant chat reply before passing it to window.speechSynthesis:
 * strips markdown, fenced code / tool JSON, internal IDs (D1823, R007, UUIDs),
 * and reads ₹ amounts as "<amount> rupees".
 */
export function cleanTextForSpeech(raw: string, maxLen = 400): string {
  if (!raw) return "";

  const text = raw
    // Strip leaked model control tokens if any ever appear.
    .replace(/<\|[^|]*\|>/g, " ")
    // Strip fenced code blocks (e.g. ```json ... ```).
    .replace(/```[\s\S]*?```/g, " ")
    // Strip lines that look like raw JSON objects/arrays or markdown table dividers.
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      if (!t) return false;
      if (/^\|[\s:|-]+\|$/.test(t)) return false;
      if (/^[\[{]/.test(t) && /[\]}]$/.test(t) && /":/.test(t)) return false;
      return true;
    })
    .join(" ")
    // Strip inline JSON blobs containing tool keys.
    .replace(
      /\{[^{}]*"(?:dish_id|error|confirmation_id|order_id|results|eta_minutes|restaurant_id)"[^{}]*\}/g,
      " "
    )
    // Convert markdown links [label](url) to label.
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    // Convert ₹ amounts to spoken rupees.
    .replace(/₹\s*([\d,]+(?:\.\d+)?)/g, "$1 rupees")
    .replace(/₹/g, " rupees ")
    // Strip dish IDs (D1823), restaurant IDs (R007), UUID order IDs, and preview confirmation IDs.
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, " ")
    .replace(/\b(?:PRV|conf)[-_][A-Za-z0-9_-]{3,}\b/gi, " ")
    .replace(/\bD\d{4}\b/g, " ")
    .replace(/\bR\d{3}\b/g, " ")
    // Strip markdown formatting characters and table pipes.
    .replace(/[`*_~#|>]/g, " ")
    // Strip empty parentheses/brackets left after removing IDs.
    .replace(/\(\s*[,:;–—-]*\s*\)/g, " ")
    .replace(/\[\s*[,:;–—-]*\s*\]/g, " ")
    // Tidy punctuation spacing left after stripping IDs.
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/,\s*,+/g, ",")
    .replace(/\s+/g, " ")
    .trim();

  if (text.length <= maxLen) return text;
  const sliced = text.slice(0, maxLen);
  const lastSpace = sliced.lastIndexOf(" ");
  return (lastSpace > 20 ? sliced.slice(0, lastSpace) : sliced).trim();
}
