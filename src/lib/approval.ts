export interface PendingPreview {
  confirmation_id: string;
  total: number;
  high_value: boolean;
  high_value_asked: boolean;
  created_at: string;
}

const CANCEL_OR_EDIT_PATTERNS = [
  /\bno\b/i,
  /\bnope\b/i,
  /\bnah\b/i,
  /\bdon'?t\b/i,
  /\bdo not\b/i,
  /\bwait\b/i,
  /\bcancel\b/i,
  /\bstop\b/i,
  /\bhold on\b/i,
  /\bchange\b/i,
  /\bswap\b/i,
  /\breplace\b/i,
  /\bremove\b/i,
  /\bdelete\b/i,
  /\bmake it\b/i,
  /\badd\b/i,
  /\binstead\b/i,
  /\bactually\b/i,
  /\bbut\b/i,
  /\?/,
];

const YES_PATTERNS = [
  /\byes\b/i,
  /\byeah\b/i,
  /\byep\b/i,
  /\byup\b/i,
  /\bconfirm\b/i,
  /\bproceed\b/i,
  /\bgo ahead\b/i,
  /\bplace (the |my )?order\b/i,
  /\bplace it\b/i,
  /\border it\b/i,
  /\bbook it\b/i,
  /\bdo it\b/i,
  /\bapproved?\b/i,
  /\bhaan\b/i,
  /\bha\b/i,
  /\bkar do\b/i,
  /\btheek hai\b/i,
  /^(ok|okay|sure|fine|sounds good|looks good)[.!\s]*$/i,
];

export function isExplicitApproval(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (CANCEL_OR_EDIT_PATTERNS.some((re) => re.test(trimmed))) return false;
  return YES_PATTERNS.some((re) => re.test(trimmed));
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
  pending: PendingPreview | null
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

export function stripModelControlTokens(text: string): string {
  return text.replace(/<\|[^|]*\|>/g, "").trim();
}

export function checkGroundedReply(
  reply: string,
  traces: ReadonlyArray<{ name: string; ok: boolean }>
): string | null {
  const text = reply.trim();
  if (!text) return null;

  const succeeded = (toolName: string) =>
    traces.some((t) => t.name === toolName && t.ok);

  if (
    !succeeded("place_order") &&
    /\b(order\s+(?:has\s+been|is|was)\s+(?:placed|confirmed)|your\s+order\s+is\s+on\s+the\s+way|order\s+placed[!.,\s])\b/i.test(
      text
    )
  ) {
    return "I did not place an order yet—no confirmed place_order tool call succeeded in this turn. Please check your cart and confirm the preview first.";
  }

  if (
    !succeeded("preview_order") &&
    (/\bconfirmation\s*id\s*[:*]/i.test(text) || /\bPRV-[A-Za-z0-9_-]{4,}\b/.test(text))
  ) {
    return "I did not create a preview confirmation yet—please ask me to add the item and show the real order preview first.";
  }

  if (
    !succeeded("add_to_cart") &&
    !succeeded("update_cart_item") &&
    (/(?:^|\n)\s*(?:\*\*)?added\s*[:*]/i.test(text) ||
      /\bI(?:'ve| have)\s+added\b/i.test(text))
  ) {
    return "No item was actually added to your cart in this turn. Please try again with the exact dish_id.";
  }

  return null;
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
