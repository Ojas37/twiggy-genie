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
