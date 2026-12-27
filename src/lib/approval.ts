export interface PendingPreview {
  confirmation_id: string;
  total: number;
  high_value: boolean;
  high_value_asked: boolean;
  created_at: string;
}

const DISALLOWED_APPROVAL_RE =
  /\?|\d|\b(no|nope|nah|not|don'?t|do\s+not|wait|ruk|jao|cancel|stop|hold|change|swap|replace|remove|delete|make|add|instead|actually|but|par|lekin|aur|badal|hata|kam|zyada|jyada|nahi|mat|why|what|how|when|where|who|ek|teen|char|paanch|one|two|three|four|five|six|seven|eight|nine|ten|double|triple|half|plate|plates|piece|pieces|spicy|mild|less|more|extra|without)\b/i;

const EXACT_APPROVAL_PHRASES = new Set([
  "y",
  "yes",
  "yes please",
  "yes pls",
  "yeah",
  "yeah please",
  "yep",
  "yup",
  "ok",
  "okay",
  "ok please",
  "ok confirm",
  "ok place it",
  "ok place the order",
  "ok go ahead",
  "okay confirm",
  "okay place it",
  "okay place the order",
  "okay go ahead",
  "sure",
  "sure go ahead",
  "sure place it",
  "fine",
  "approve",
  "approved",
  "confirm",
  "confirmed",
  "confirm it",
  "confirm order",
  "confirm the order",
  "confirm my order",
  "confirm please",
  "confirm and place",
  "confirm and place it",
  "confirm and place order",
  "confirm and place the order",
  "confirm and place my order",
  "proceed",
  "please proceed",
  "go ahead",
  "yes go ahead",
  "go ahead and place it",
  "go ahead place it",
  "go ahead confirm",
  "place it",
  "yes place it",
  "please place it",
  "place order",
  "place the order",
  "place my order",
  "yes place the order",
  "yes place my order",
  "yes confirm",
  "yes confirmed",
  "yes confirm it",
  "yes confirm the order",
  "yes proceed",
  "yes do it",
  "yes book it",
  "yes order it",
  "order it",
  "book it",
  "do it",
  "sounds good",
  "looks good",
  "please confirm",
  "please place the order",
  "please place my order",
  "haan",
  "ha",
  "haa",
  "haan ji",
  "ji haan",
  "theek hai",
  "thik hai",
  "haan theek hai",
  "kar do",
  "kardo",
  "order kar do",
  "confirm kar do",
  "place kar do",
  "haan kar do",
  "haan kardo",
  "ha kar do",
  "haa kar do",
  "haan order kar do",
  "ha order kar do",
  "haan confirm",
  "haan confirm kar do",
  "ha confirm kar do",
  "theek hai kar do",
  "thik hai kar do",
  "ok kar do",
  "okay kar do",
  "yes kar do",
]);

export function isExplicitApproval(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (DISALLOWED_APPROVAL_RE.test(trimmed)) return false;

  const normalized = trimmed
    .toLowerCase()
    .replace(/[.,!;:()'"—–-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return false;

  const words = normalized.split(" ");
  if (words.length > 6) return false;

  return EXACT_APPROVAL_PHRASES.has(normalized);
}

export type ApprovalGateDecision =
  | { allowed: true; confirmHighValue: boolean }
  | {
      allowed: false;
      code: "CONFIRMATION_REQUIRED" | "HIGH_VALUE_CONFIRMATION_REQUIRED";
      reason: string;
      nextPendingPreview: PendingPreview | null;
    };

export function checkPlaceOrderGate(
  latestUserMessage: string,
  requestedConfirmationId: string,
  pending: PendingPreview | null,
  turnInitialConfirmationId?: string | null
): ApprovalGateDecision {
  if (!pending || pending.confirmation_id !== requestedConfirmationId) {
    return {
      allowed: false,
      code: "CONFIRMATION_REQUIRED",
      reason:
        "Show the preview_order summary to the user first and wait for their explicit yes before placing the order.",
      nextPendingPreview: pending,
    };
  }

  // Never allow placing an order using a preview generated in the SAME turn —
  // the user must see the preview first and approve in a follow-up message.
  if (
    turnInitialConfirmationId !== undefined &&
    requestedConfirmationId !== turnInitialConfirmationId
  ) {
    return {
      allowed: false,
      code: "CONFIRMATION_REQUIRED",
      reason:
        "A new preview was just created in this turn. Show it to the user and wait for their explicit yes in the next message before calling place_order.",
      nextPendingPreview: pending,
    };
  }

  if (!isExplicitApproval(latestUserMessage)) {
    return {
      allowed: false,
      code: "CONFIRMATION_REQUIRED",
      reason:
        "The user has not explicitly approved this preview yet. Ask them to confirm before calling place_order.",
      nextPendingPreview: pending,
    };
  }

  if (pending.high_value && !pending.high_value_asked) {
    return {
      allowed: false,
      code: "HIGH_VALUE_CONFIRMATION_REQUIRED",
      reason: `This order is ₹${pending.total} (above ₹2,000). Ask the user for a second confirmation before placing it.`,
      nextPendingPreview: { ...pending, high_value_asked: true },
    };
  }

  return { allowed: true, confirmHighValue: pending.high_value };
}

export interface OfferedOption {
  index: number;
  dish_id: string;
  label: string;
}

export interface GroundingContext {
  realCart?: {
    items: Array<{
      dish_id: string;
      name: string;
      quantity: number;
      price: number;
    }>;
    total: number;
  } | null;
  latestError?: { code: string; reason: string } | null;
  userMessage?: string;
}

export interface GroundingTrace {
  name: string;
  ok: boolean;
  output?: unknown;
}

const HINGLISH_RE =
  /\b(kar do|kardo|haan|nahi|mat|mera|meri|badal|hata|daal|nikal|pehla|pahla|doosra|dusra|teesra|kam|teekha|aur|ek|do|bhai|yaar|chahiye)\b/i;

function isHinglish(text?: string): boolean {
  return Boolean(text && HINGLISH_RE.test(text));
}

function formatCartShort(
  realCart: GroundingContext["realCart"],
  hinglish: boolean
): string {
  if (!realCart || realCart.items.length === 0) {
    return hinglish ? "Aapka cart abhi khaali hai." : "Your cart is currently empty.";
  }
  const items = realCart.items
    .map((i) => `${i.quantity}× ${i.name} (${i.dish_id}, ₹${i.price})`)
    .join(", ");
  return hinglish
    ? `Aapke cart mein abhi hai: ${items} · Total ₹${realCart.total}.`
    : `Your cart currently has: ${items} · Total ₹${realCart.total}.`;
}

function buildTruthfulFallback(
  action: "cart" | "order" | "cancel" | "preview",
  ctx: GroundingContext | undefined,
  hinglish: boolean
): string {
  const errLine = ctx?.latestError
    ? ` (${ctx.latestError.code}: ${ctx.latestError.reason})`
    : "";
  const cartLine = formatCartShort(ctx?.realCart, hinglish);

  if (action === "order") {
    return hinglish
      ? `Abhi order place nahi hua hai${errLine}. ${cartLine} Pehle preview check karein aur "yes" bolkar confirm karein.`
      : `Your order has not been placed yet${errLine}. ${cartLine} Please check the preview and reply "yes" to confirm.`;
  }
  if (action === "cancel") {
    return hinglish
      ? `Abhi koi order cancel nahi hua hai${errLine}. Please Orders tab mein status check karein ya sahi order ID dein.`
      : `No order was cancelled in this turn${errLine}. Please check the Orders tab or provide the exact order ID.`;
  }
  if (action === "preview") {
    return hinglish
      ? `Abhi order preview confirmation ID nahi bana hai${errLine}. ${cartLine} Pehle mujhe item add karne aur preview dikhane ko bolein.`
      : `No preview confirmation ID was created yet${errLine}. ${cartLine} Please ask me to add an item and generate a real preview first.`;
  }
  return hinglish
    ? `Cart mein koi badlaav nahi hua${errLine}. ${cartLine} Dusra option chunein ya exact dish_id ke saath phir se bolein.`
    : `No matching change was applied to your cart${errLine}. ${cartLine} Please pick another option or retry with the exact dish_id.`;
}

function getReturnedCartItems(
  traces: ReadonlyArray<GroundingTrace>
): Array<{ dish_id: string; quantity: number; owner_key?: string; is_host?: boolean }> | null {
  for (let i = traces.length - 1; i >= 0; i -= 1) {
    const t = traces[i];
    if (!t.ok || (t.name !== "add_to_cart" && t.name !== "update_cart_item")) {
      continue;
    }
    const out = (t.output ?? {}) as {
      items?: Array<{
        dish_id?: string;
        quantity?: number;
        owner_key?: string;
        is_host?: boolean;
      }>;
    };
    if (Array.isArray(out.items)) {
      return out.items
        .filter((it) => typeof it.dish_id === "string" && it.is_host !== false && (it.owner_key ?? "host") === "host")
        .map((it) => ({
          dish_id: it.dish_id!,
          quantity: typeof it.quantity === "number" ? it.quantity : 1,
          owner_key: it.owner_key ?? "host",
          is_host: true,
        }));
    }
  }
  return null;
}

function findLastToolError(
  traces: ReadonlyArray<GroundingTrace>
): { code: string; reason: string } | null {
  for (let i = traces.length - 1; i >= 0; i -= 1) {
    const t = traces[i];
    if (t.ok) continue;
    const err = (t.output as { error?: { code?: string; reason?: string } } | undefined)?.error;
    if (err?.code && err?.reason) return { code: err.code, reason: err.reason };
  }
  return null;
}

export function stripModelControlTokens(text: string): string {
  return text.replace(/<\|[^|]*\|>/g, "").trim();
}

export function formatCartSummaryForLlm(
  liveCart: {
    restaurant?: { name: string; id: string } | null;
    items: Array<{
      quantity: number;
      name: string;
      dish_id: string;
      price: number;
      spice_level: number;
      is_host?: boolean;
      owner_label?: string;
    }>;
    total: number;
    limits: { max_total: number | null };
  } | null
): string {
  if (!liveCart || liveCart.items.length === 0) return "empty";
  return `${liveCart.restaurant?.name ?? "Restaurant"} (${liveCart.restaurant?.id ?? ""}): ${liveCart.items
    .map(
      (i) =>
        `${i.quantity}× ${i.name} (${i.dish_id}, ₹${i.price} each, spice=${i.spice_level}${
          i.is_host === false ? `, ${i.owner_label ?? "Friend"} [read-only]` : ""
        })`
    )
    .join(", ")} | total=₹${liveCart.total}${
    liveCart.limits.max_total !== null
      ? ` | hard_cap=₹${liveCart.limits.max_total}`
      : ""
  }`;
}

const ORDER_PLACED_CLAIM_RE =
  /\b(order\s+(?:has\s+been|is|was)\s+(?:placed|confirmed)|your\s+order\s+is\s+on\s+the\s+way|order\s+placed[!.,\s]|order\s+(?:ho\s+gaya|kar\s+diya))\b/i;

const ORDER_CANCEL_CLAIM_RE =
  /\b((?:order|it)\s+(?:has\s+been|is|was)\s+cancelled|cancelled\s+(?:your|the)\s+order|order\s+cancel(?:led|\s+ho\s+gaya|\s+kar\s+diya))\b/i;

const CART_REMOVE_CLAIM_RE =
  /\b(removed|hata\s+diya|nikal\s+diya)\b/i;

const CART_MUTATION_CLAIM_RE =
  /\b(replaced|swapped|removed|updated|changed|I(?:'ve| have)\s+(?:added|put|updated|replaced|swapped|removed|changed)|your\s+cart\s+now\s+has|set\s+to|badal\s+diya|hata\s+diya|add\s+kar\s+diya|daal\s+diya|nikal\s+diya)\b|(?:^|\n)\s*(?:\*\*)?(?:added|updated|replaced|swapped|removed)\b/i;

const NEGATED_CLAIM_RE =
  /\b(not|never|couldn'?t|can'?t|cannot|wasn'?t|weren'?t|didn'?t|nahi|nahin|no\s+item|failed|unable)\b/i;

export function checkGroundedReply(
  reply: string,
  traces: ReadonlyArray<GroundingTrace>,
  context?: GroundingContext
): string | null {
  const text = reply.trim();
  if (!text) return null;

  const hinglish = isHinglish(context?.userMessage);
  const mergedCtx: GroundingContext = {
    ...context,
    latestError: context?.latestError ?? findLastToolError(traces),
  };

  const succeeded = (toolName: string) =>
    traces.some((t) => t.name === toolName && t.ok);

  // Skip negative/honest statements like "I did not place an order" or "couldn't replace".
  const isNegatedSentence = (re: RegExp) => {
    const match = text.match(re);
    if (!match || match.index === undefined) return false;
    const prefix = text.slice(Math.max(0, match.index - 32), match.index);
    return NEGATED_CLAIM_RE.test(prefix);
  };

  if (ORDER_PLACED_CLAIM_RE.test(text) && !isNegatedSentence(ORDER_PLACED_CLAIM_RE)) {
    if (!succeeded("place_order")) {
      return buildTruthfulFallback("order", mergedCtx, hinglish);
    }
  }

  if (ORDER_CANCEL_CLAIM_RE.test(text) && !isNegatedSentence(ORDER_CANCEL_CLAIM_RE)) {
    if (!succeeded("cancel_order")) {
      return buildTruthfulFallback("cancel", mergedCtx, hinglish);
    }
  }

  if (
    !succeeded("preview_order") &&
    (/\bconfirmation\s*id\s*[:*]/i.test(text) || /\bPRV-[A-Za-z0-9_-]{4,}\b/.test(text))
  ) {
    return buildTruthfulFallback("preview", mergedCtx, hinglish);
  }

  // Catch hallucinated "restaurant isn't open" / "can't preview" replies when preview_order actually succeeded.
  if (
    succeeded("preview_order") &&
    !traces.some(
      (t) =>
        !t.ok &&
        (t.output as { error?: { code?: string } } | undefined)?.error?.code ===
          "RESTAURANT_CLOSED"
    ) &&
    /\b(isn'?t|is\s+not|currently)\s+(?:open|accepting)|\brestaurant\s+is\s+closed\b|\bcan(?:'t|not)\s+preview\b/i.test(
      text
    )
  ) {
    const okSummary = summarizeCompletedMutations(
      traces.map((t) => ({ name: t.name, ok: t.ok, output: t.output ?? {} }))
    );
    if (okSummary) return okSummary;
  }

  if (CART_MUTATION_CLAIM_RE.test(text) && !isNegatedSentence(CART_MUTATION_CLAIM_RE)) {
    const returnedItems = getReturnedCartItems(traces);
    if (!returnedItems) {
      return buildTruthfulFallback("cart", mergedCtx, hinglish);
    }

    const mentionedIds = [...new Set(text.match(/\bD\d{4}\b/g) ?? [])];
    const isRemovalOnly =
      CART_REMOVE_CLAIM_RE.test(text) &&
      !/\b(replaced|swapped|added|updated|badal\s+diya|add\s+kar\s+diya)\b/i.test(text);

    if (isRemovalOnly) {
      // Every dish ID mentioned as removed must be absent from the resulting cart.
      if (mentionedIds.some((id) => returnedItems.some((it) => it.dish_id === id))) {
        return buildTruthfulFallback("cart", mergedCtx, hinglish);
      }
    } else if (mentionedIds.length > 0) {
      // For replace/swap/add/update claims, at least the claimed target dish_id must be present.
      const hasMatch = mentionedIds.some((id) =>
        returnedItems.some((it) => it.dish_id === id)
      );
      if (!hasMatch) {
        return buildTruthfulFallback("cart", mergedCtx, hinglish);
      }

      // If a specific quantity is claimed ("to quantity 2", "qty 2", "2× D1819", "D1819 × 2"), verify it!
      const qtyMatch =
        text.match(/\b(?:to\s+quantity|set\s+to|qty)\s*[:=]?\s*(\d{1,3})\b/i) ??
        text.match(/\b(\d{1,3})\s*[×x]\s*[^,\n]{0,40}\bD\d{4}\b/i) ??
        text.match(/\bD\d{4}\b[\s\])]*[×x]\s*(\d{1,3})\b/i);
      if (qtyMatch) {
        const claimedQty = Number(qtyMatch[1]);
        const targetItem =
          returnedItems.find((it) => mentionedIds.includes(it.dish_id)) ??
          (returnedItems.length === 1 ? returnedItems[0] : null);
        if (targetItem && targetItem.quantity !== claimedQty) {
          return buildTruthfulFallback("cart", mergedCtx, hinglish);
        }
      }
    }
  }

  return null;
}

export function extractOfferedOptions(assistantText: string): OfferedOption[] {
  const options: OfferedOption[] = [];
  const seen = new Set<number>();

  for (const rawLine of assistantText.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;

    // Match numbered list items: "1. ...", "2) ...", "**2.** ..."
    const listMatch = line.match(/^(?:\*\*)?(\d)[.)](?:\*\*)?\s+(.+)$/);
    // Match markdown table rows: "| 1 | ... D1815 ... |"
    const tableMatch = line.match(/^\|\s*(\d)\s*\|(.+)$/);
    const m = listMatch ?? tableMatch;
    if (!m) continue;

    const index = Number(m[1]);
    if (!Number.isInteger(index) || index < 1 || index > 9 || seen.has(index)) {
      continue;
    }
    const body = m[2];
    const dishMatch = body.match(/\b(D\d{4})\b/);
    if (!dishMatch) continue;

    seen.add(index);
    options.push({
      index,
      dish_id: dishMatch[1],
      label: body.replace(/[*|`]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120),
    });
  }

  return options;
}

export function resolveNumberedOption(
  userMessage: string,
  options: ReadonlyArray<OfferedOption>
): OfferedOption | null {
  if (!options || options.length === 0) return null;
  const msg = userMessage.trim().toLowerCase();
  if (!msg) return null;

  let index: number | null = null;
  const numMatch = msg.match(/^(?:option\s+|#)?([1-9])[.!\s]*$/i);
  if (numMatch) {
    index = Number(numMatch[1]);
  } else if (/^(?:the\s+)?(?:first(?:\s+one)?|1st|pehla|pahla)[.!\s]*$/i.test(msg)) {
    index = 1;
  } else if (/^(?:the\s+)?(?:second(?:\s+one)?|2nd|doosra|dusra)[.!\s]*$/i.test(msg)) {
    index = 2;
  } else if (/^(?:the\s+)?(?:third(?:\s+one)?|3rd|teesra)[.!\s]*$/i.test(msg)) {
    index = 3;
  } else if (/^(?:the\s+)?(?:fourth(?:\s+one)?|4th)[.!\s]*$/i.test(msg)) {
    index = 4;
  } else if (/^(?:the\s+)?(?:fifth(?:\s+one)?|5th)[.!\s]*$/i.test(msg)) {
    index = 5;
  }

  if (index === null) return null;
  return options.find((o) => o.index === index) ?? null;
}

export function summarizeCompletedMutations(
  traces: ReadonlyArray<{ name: string; ok: boolean; output: unknown }>
): string | null {
  const okMutations = traces.filter(
    (t) =>
      t.ok &&
      (t.name === "add_to_cart" ||
        t.name === "update_cart_item" ||
        t.name === "preview_order" ||
        t.name === "place_order" ||
        t.name === "cancel_order")
  );
  if (okMutations.length === 0) return null;

  const lines: string[] = [];
  const last = okMutations[okMutations.length - 1];
  const out = (last.output ?? {}) as Record<string, unknown>;

  if (last.name === "place_order") {
    const orderId = typeof out.order_id === "string" ? out.order_id : "unknown";
    const total = typeof out.total === "number" ? out.total : null;
    lines.push(
      `Your order is placed! Order ID: ${orderId}${total !== null ? ` · Total: ₹${total}` : ""}. You can track it live in the card below or Orders tab.`
    );
  } else if (last.name === "cancel_order") {
    const orderId = typeof out.order_id === "string" ? out.order_id : "unknown";
    lines.push(`Order ${orderId} has been cancelled.`);
  } else if (last.name === "preview_order") {
    const confId =
      typeof out.confirmation_id === "string" ? out.confirmation_id : "";
    const total = typeof out.total === "number" ? out.total : null;
    const eta = typeof out.eta_minutes === "number" ? out.eta_minutes : null;
    const rest = (out.restaurant ?? {}) as { name?: string };
    const highValue = out.high_value === true;
    lines.push(
      `Preview ready${rest.name ? ` from ${rest.name}` : ""}${total !== null ? ` · Total: ₹${total}` : ""}${eta !== null ? ` · ETA: ~${eta} min` : ""}${confId ? ` · Confirmation ID: ${confId}` : ""}.`
    );
    lines.push(
      highValue
        ? 'This order is above ₹2,000, so please confirm twice by replying "yes" to proceed.'
        : 'Reply "yes" to place this order.'
    );
  } else if (last.name === "add_to_cart" || last.name === "update_cart_item") {
    const items = Array.isArray(out.items)
      ? (out.items as Array<{
          dish_id?: string;
          name?: string;
          quantity?: number;
          price?: number;
        }>)
      : [];
    const total = typeof out.total === "number" ? out.total : null;
    const rest = (out.restaurant ?? {}) as { name?: string };
    if (items.length === 0) {
      lines.push("Your cart is now empty.");
    } else {
      const desc = items
        .map(
          (i) =>
            `${i.quantity ?? 1}× ${i.name ?? i.dish_id ?? "item"} (${i.dish_id ?? ""}${typeof i.price === "number" ? `, ₹${i.price} each` : ""})`
        )
        .join(", ");
      lines.push(
        `Cart updated${rest.name ? ` (${rest.name})` : ""}: ${desc}${total !== null ? ` · Total: ₹${total}` : ""}.`
      );
      lines.push("Ask me to preview the order when you're ready.");
    }
  }

  return lines.length > 0 ? lines.join("\n") : null;
}
