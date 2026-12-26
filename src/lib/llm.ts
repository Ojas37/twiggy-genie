import { createGroq } from "@ai-sdk/groq";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { and, eq, isNull, lte, or } from "drizzle-orm";
import { db } from "@/db";
import { users } from "@/db/schema";

export interface LlmCandidate {
  id: string;
  provider: "groq" | "gemini" | "openrouter";
  model: LanguageModel;
}

export const CHAT_LOCK_TIMEOUT_MS = 60_000;

const activeChats = new Map<string, number>();

export function acquireMemoryChatLock(
  userId: string,
  nowMs = Date.now(),
  ttlMs = CHAT_LOCK_TIMEOUT_MS
): boolean {
  const lockedUntil = activeChats.get(userId);
  if (lockedUntil !== undefined && lockedUntil > nowMs) return false;
  activeChats.set(userId, nowMs + ttlMs);
  return true;
}

export function releaseMemoryChatLock(userId: string): void {
  activeChats.delete(userId);
}

/**
 * DB-backed per-user chat lock with a 60s expiring lease so it works across
 * Vercel serverless instances and self-heals if a request crashes.
 */
export async function acquireUserChatLock(
  userId: string,
  now = new Date()
): Promise<boolean> {
  const expiresAt = new Date(now.getTime() + CHAT_LOCK_TIMEOUT_MS);
  const claimed = await db
    .update(users)
    .set({ chatLockedUntil: expiresAt })
    .where(
      and(
        eq(users.id, userId),
        or(isNull(users.chatLockedUntil), lte(users.chatLockedUntil, now))
      )
    )
    .returning({ id: users.id });
  return claimed.length > 0;
}

export async function releaseUserChatLock(userId: string): Promise<void> {
  try {
    await db
      .update(users)
      .set({ chatLockedUntil: null })
      .where(eq(users.id, userId));
  } catch {
    // Lease expires automatically after CHAT_LOCK_TIMEOUT_MS.
  }
}

export function isAnyLlmConfigured(): boolean {
  const groqKey = process.env.LLM_API_KEY;
  const geminiKey = process.env.GEMINI_API_KEY;
  const orKey = process.env.OPENROUTER_API_KEY;
  return Boolean(
    (groqKey && !groqKey.includes("replace_with")) ||
      (geminiKey && !geminiKey.includes("replace_with")) ||
      (orKey && !orKey.includes("replace_with"))
  );
}

export function buildLlmCandidates(): LlmCandidate[] {
  const candidates: LlmCandidate[] = [];

  const groqKey = process.env.LLM_API_KEY;
  const groq =
    groqKey && !groqKey.includes("replace_with")
      ? createGroq({ apiKey: groqKey })
      : null;

  const primary = process.env.LLM_MODEL || "openai/gpt-oss-120b";
  const fallback = process.env.LLM_FALLBACK_MODEL || "qwen/qwen3.8-27b";
  const fastToolModel = "openai/gpt-oss-20b";

  if (groq) {
    // Prefer reliable tool-calling models (gpt-oss-120b, gpt-oss-20b) before qwen/qwen3.8-27b,
    // which has a tighter 7,000 ITPM cap and dropped tool calls during live multi-turn fallback.
    for (const id of [...new Set([primary, fastToolModel])]) {
      candidates.push({ id, provider: "groq", model: groq(id) });
    }
  }

  // Optional second provider: Google Gemini free tier (OpenAI-compatible endpoint).
  const geminiKey = process.env.GEMINI_API_KEY;
  if (geminiKey && !geminiKey.includes("replace_with")) {
    const gemini = createOpenAICompatible({
      name: "gemini",
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
      apiKey: geminiKey,
    });
    const geminiModel = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
    candidates.push({
      id: geminiModel,
      provider: "gemini",
      model: gemini(geminiModel),
    });
  }

  if (groq && fallback && fallback !== primary && fallback !== fastToolModel) {
    candidates.push({ id: fallback, provider: "groq", model: groq(fallback) });
  }

  // Optional backup provider: OpenRouter free models.
  const orKey = process.env.OPENROUTER_API_KEY;
  if (orKey && !orKey.includes("replace_with")) {
    const openrouter = createOpenAICompatible({
      name: "openrouter",
      baseURL: "https://openrouter.ai/api/v1",
      apiKey: orKey,
    });
    const orModel =
      process.env.OPENROUTER_MODEL || "nvidia/nemotron-3.5-super-vl:free";
    candidates.push({
      id: orModel,
      provider: "openrouter",
      model: openrouter(orModel),
    });
  }

  return candidates;
}
