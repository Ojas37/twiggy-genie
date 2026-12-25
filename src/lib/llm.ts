import { createGroq } from "@ai-sdk/groq";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";

export interface LlmCandidate {
  id: string;
  provider: "groq" | "gemini" | "openrouter";
  model: LanguageModel;
}

const activeChats = new Set<string>();

export function acquireUserChatLock(userId: string): boolean {
  if (activeChats.has(userId)) return false;
  activeChats.add(userId);
  return true;
}

export function releaseUserChatLock(userId: string): void {
  activeChats.delete(userId);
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
  if (groqKey && !groqKey.includes("replace_with")) {
    const groq = createGroq({ apiKey: groqKey });
    const primary = process.env.LLM_MODEL || "openai/gpt-oss-120b";
    const fallback = process.env.LLM_FALLBACK_MODEL || "qwen/qwen3.8-27b";
    const groqIds = [...new Set([primary, fallback, "openai/gpt-oss-20b"])].filter(
      Boolean
    );
    for (const id of groqIds) {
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
    const geminiModel = process.env.GEMINI_MODEL || "gemini-2.5-flash";
    candidates.push({
      id: geminiModel,
      provider: "gemini",
      model: gemini(geminiModel),
    });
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
      process.env.OPENROUTER_MODEL || "meta-llama/llama-3.3-70b-instruct:free";
    candidates.push({
      id: orModel,
      provider: "openrouter",
      model: openrouter(orModel),
    });
  }

  return candidates;
}
