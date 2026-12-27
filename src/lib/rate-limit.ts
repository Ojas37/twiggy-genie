interface RateBucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, RateBucket>();

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now()
): RateLimitResult {
  const existing = buckets.get(key);
  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: Math.max(0, limit - 1), retryAfterSeconds: 0 };
  }

  if (existing.count >= limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }

  existing.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, limit - existing.count),
    retryAfterSeconds: 0,
  };
}

export const DEFAULT_EVAL_TOKEN_RATE_LIMIT = 600;
export const MAX_ACTIVE_EVAL_USERS = 5000;
export const EVAL_COUNT_CACHE_MS = 60_000;

export function getEvalTokenRateLimit(raw?: string): number {
  const value = raw ?? process.env.EVAL_TOKEN_RATE_LIMIT_PER_HOUR;
  if (!value || !value.trim()) return DEFAULT_EVAL_TOKEN_RATE_LIMIT;
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_EVAL_TOKEN_RATE_LIMIT;
  }
  return parsed;
}

export function isEvalUserCapReached(activeCount: number): boolean {
  return activeCount > MAX_ACTIVE_EVAL_USERS;
}

export function resetRateLimits(): void {
  buckets.clear();
}
