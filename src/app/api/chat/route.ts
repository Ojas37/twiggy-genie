import { stepCountIs, streamText, tool, type ModelMessage } from "ai";
import { asc, desc, eq } from "drizzle-orm";
import { after, type NextRequest } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { chats, messages, profiles } from "@/db/schema";
import {
  checkGroundedReply,
  checkPlaceOrderGate,
  extractOfferedOptions,
  isExplicitApproval,
  resolveNumberedOption,
  stripModelControlTokens,
  summarizeCompletedMutations,
  type OfferedOption,
  type PendingPreview,
} from "@/lib/approval";
import { getClientIp, getSessionUser, isAllowedOrigin } from "@/lib/auth";
import {
  addToCart,
  cancelOrder,
  getMenu,
  getOrderHistory,
  placeOrder,
  previewOrder,
  searchRestaurants,
  trackOrder,
  updateCartItem,
  viewCart,
  type AuthenticatedUser,
} from "@/lib/commerce";
import { CommerceError } from "@/lib/commerce-math";
import { sendOrderConfirmationEmail } from "@/lib/email";
import { GENIE_SYSTEM_PROMPT } from "@/lib/genie-prompt";
import {
  acquireUserChatLock,
  buildLlmCandidates,
  releaseUserChatLock,
  type LlmCandidate,
} from "@/lib/llm";
import { logToolCall } from "@/lib/logger";
import { checkRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const chatBodySchema = z.object({
  message: z.string().trim().min(1).max(2000),
  chat_id: z.string().uuid().optional(),
});

interface ToolTraceRecord {
  id: string;
  name: string;
  input: unknown;
  output: unknown;
  ok: boolean;
  duration_ms?: number;
}

interface StoredToolMeta {
  traces?: ToolTraceRecord[];
  pending_preview?: PendingPreview | null;
  offered_options?: OfferedOption[];
}

async function getOrCreateChat(userId: string, chatId?: string) {
  if (chatId) {
    const existing = await db
      .select()
      .from(chats)
      .where(eq(chats.id, chatId))
      .limit(1);
    if (existing.length > 0 && existing[0].userId === userId) {
      return existing[0];
    }
  }
  const latest = await db
    .select()
    .from(chats)
    .where(eq(chats.userId, userId))
    .orderBy(desc(chats.updatedAt))
    .limit(1);
  if (latest.length > 0) return latest[0];

  const [created] = await db
    .insert(chats)
    .values({ userId, title: "Genie Chat" })
    .returning();
  return created;
}

function extractPendingPreview(
  history: Array<{ role: string; toolCalls: unknown }>
): PendingPreview | null {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].role === "assistant" && history[i].toolCalls) {
      const meta = history[i].toolCalls as StoredToolMeta;
      if (meta && "pending_preview" in meta) {
        return meta.pending_preview ?? null;
      }
    }
  }
  return null;
}

function extractLastOfferedOptions(
  history: Array<{ role: string; toolCalls: unknown }>
): OfferedOption[] {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].role === "assistant" && history[i].toolCalls) {
      const meta = history[i].toolCalls as StoredToolMeta;
      if (meta && Array.isArray(meta.offered_options) && meta.offered_options.length > 0) {
        return meta.offered_options;
      }
    }
  }
  return [];
}

function stripNulls<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined));
}

function friendlyLlmError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/429|rate.?limit/i.test(msg)) {
    return "The AI service is temporarily rate-limited. Please wait a few seconds and try again (your cart is safe).";
  }
  if (/401|api.?key|invalid.*key/i.test(msg)) {
    return "The AI API key is not configured or invalid. Please check LLM_API_KEY in your environment.";
  }
  return "Genie hit a temporary snag reaching the AI model. Please try again in a moment.";
}

export async function POST(req: NextRequest) {
  if (!isAllowedOrigin(req)) {
    return new Response(JSON.stringify({ error: "Invalid origin." }), {
      status: 403,
    });
  }

  const user = await getSessionUser(req);
  if (!user) {
    return new Response(JSON.stringify({ error: "Unauthorized." }), {
      status: 401,
    });
  }

  const rl = checkRateLimit(
    `chat:${user.userId}:${getClientIp(req)}`,
    60,
    15 * 60 * 1000
  );
  if (!rl.allowed) {
    return new Response(
      JSON.stringify({
        error: "Rate limit reached for chat. Please wait a moment and try again.",
      }),
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }

  const body = await req.json().catch(() => null);
  const parsed = chatBodySchema.safeParse(body);
  if (!parsed.success) {
    return new Response(
      JSON.stringify({ error: "Please enter a valid message." }),
      { status: 400 }
    );
  }

  const candidates = buildLlmCandidates();
  if (candidates.length === 0) {
    return new Response(
      JSON.stringify({
        error:
          "No LLM provider key is configured. Set LLM_API_KEY, GEMINI_API_KEY, or OPENROUTER_API_KEY.",
      }),
      { status: 503 }
    );
  }

  if (!(await acquireUserChatLock(user.userId))) {
    return new Response(
      JSON.stringify({
        error:
          "Genie is still replying to your previous message. Please wait a moment and try again.",
      }),
      { status: 429, headers: { "Retry-After": "3" } }
    );
  }

  const latestUserMessage = parsed.data.message;

  let chat: Awaited<ReturnType<typeof getOrCreateChat>>;
  let historyRows: Array<{ role: string; content: string; toolCalls: unknown }>;
  try {
    chat = await getOrCreateChat(user.userId, parsed.data.chat_id);
    historyRows = await db
      .select({
        role: messages.role,
        content: messages.content,
        toolCalls: messages.toolCalls,
      })
      .from(messages)
      .where(eq(messages.chatId, chat.id))
      .orderBy(asc(messages.createdAt));
  } catch (err) {
    await releaseUserChatLock(user.userId);
    throw err;
  }

  let pendingPreview = extractPendingPreview(historyRows);
  const turnInitialConfirmationId = pendingPreview?.confirmation_id ?? null;
  const lastOfferedOptions = extractLastOfferedOptions(historyRows);
  const resolvedOption = resolveNumberedOption(
    latestUserMessage,
    lastOfferedOptions
  );

  // Persist user message immediately.
  await db.insert(messages).values({
    chatId: chat.id,
    userId: user.userId,
    role: "user",
    content: latestUserMessage,
  });

  const [profileRows, liveCart] = await Promise.all([
    db
      .select({
        city: profiles.city,
        diet: profiles.diet,
        allergens: profiles.allergens,
        budget: profiles.budget,
      })
      .from(profiles)
      .where(eq(profiles.userId, user.userId))
      .limit(1),
    viewCart(user).catch(() => null),
  ]);

  const profile = profileRows[0];
  const cartSummary =
    liveCart && liveCart.items.length > 0
      ? `${liveCart.restaurant?.name ?? "Restaurant"} (${liveCart.restaurant?.id ?? ""}): ${liveCart.items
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
        }`
      : "empty";
  const optionLine = resolvedOption
    ? `\n- Resolved numbered option from previous reply: option ${resolvedOption.index} -> exact dish_id=${resolvedOption.dish_id} (${resolvedOption.label}). Use this exact dish_id (never substitute another dish_id).`
    : lastOfferedOptions.length > 0
      ? `\n- Last offered options: ${lastOfferedOptions.map((o) => `${o.index}=${o.dish_id}`).join(", ")}`
      : "";
  const systemContext = `${GENIE_SYSTEM_PROMPT}

Current signed-in user context (authoritative; enforced in code):
- City: ${profile?.city ?? "Bengaluru"}
- Diet: ${profile?.diet ?? "veg"}
- Blocked allergens: ${profile?.allergens?.length ? profile.allergens.join(", ") : "none"}
- Default profile budget: ₹${profile?.budget ?? 500}
- Current cart in DB: ${cartSummary}
- Pending unconfirmed preview: ${
    pendingPreview
      ? `confirmation_id=${pendingPreview.confirmation_id}, total=₹${pendingPreview.total}, high_value=${pendingPreview.high_value}, high_value_asked=${pendingPreview.high_value_asked}`
      : "none"
  }${optionLine}`;

  const priorMessages: ModelMessage[] = historyRows.slice(-16).map((m) => ({
    role: m.role === "assistant" ? ("assistant" as const) : ("user" as const),
    content: m.content,
  }));
  priorMessages.push({ role: "user", content: latestUserMessage });

  const encoder = new TextEncoder();
  const queuedOrderEmailIds: string[] = [];
  let resolveEmailQueue!: (ids: string[]) => void;
  const emailQueuePromise = new Promise<string[]>((resolve) => {
    resolveEmailQueue = resolve;
  });

  // Register after() synchronously inside the POST handler before returning the stream.
  after(async () => {
    const ids = await emailQueuePromise;
    for (const orderId of ids) {
      await sendOrderConfirmationEmail(orderId).catch(() => {});
    }
  });

  const stream = new ReadableStream({
    async start(controller) {
      const emit = (payload: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
      };

      const traces: ToolTraceRecord[] = [];
      let assistantText = "";
      let mutatingToolSucceeded = false;
      const MUTATING_TOOLS = new Set([
        "add_to_cart",
        "update_cart_item",
        "place_order",
        "cancel_order",
      ]);

      const execTool = async <T,>(
        name: string,
        input: unknown,
        fn: () => Promise<T>,
        hooks?: {
          onSuccess?: (res: T) => Promise<void> | void;
        }
      ) => {
        const callId = `${name}-${Date.now()}-${traces.length}`;
        const started = Date.now();
        emit({ type: "tool_call", id: callId, name, input });

        try {
          const result = await fn();
          const durationMs = Date.now() - started;
          logToolCall({
            userId: user.userId,
            tool: name,
            ok: true,
            durationMs,
            source: "web",
          });
          traces.push({ id: callId, name, input, output: result, ok: true, duration_ms: durationMs });
          if (MUTATING_TOOLS.has(name)) mutatingToolSucceeded = true;
          emit({ type: "tool_result", id: callId, name, output: result, ok: true, duration_ms: durationMs });
          if (hooks?.onSuccess) await hooks.onSuccess(result);
          return result;
        } catch (err) {
          const durationMs = Date.now() - started;
          const code =
            err instanceof CommerceError ? err.code : "INTERNAL_ERROR";
          const reason =
            err instanceof CommerceError
              ? err.message
              : "Something went wrong while running this tool.";
          const errorPayload = { error: { code, reason } };
          logToolCall({
            userId: user.userId,
            tool: name,
            ok: false,
            durationMs,
            errorCode: code,
            source: "web",
          });
          traces.push({
            id: callId,
            name,
            input,
            output: errorPayload,
            ok: false,
            duration_ms: durationMs,
          });
          emit({
            type: "tool_result",
            id: callId,
            name,
            output: errorPayload,
            ok: false,
            duration_ms: durationMs,
          });
          return errorPayload;
        }
      };

      const emitCart = async (u: AuthenticatedUser) => {
        try {
          const cart = await viewCart(u);
          emit({ type: "cart", cart });
        } catch {
          // Ignore non-fatal UI refresh failure.
        }
      };

      const tools = {
        search_restaurants: tool({
          description: "Search safe city dishes (auto-enforces diet/allergens/open). Omit diet/spicy from query.",
          inputSchema: z.object({
            query: z.string().max(100).nullish(),
            cuisine: z.string().max(60).nullish(),
            max_price: z.number().int().positive().nullish(),
            min_rating: z.number().min(0).max(5).nullish(),
            max_eta_minutes: z.number().int().positive().nullish(),
            min_spice: z.number().int().min(0).max(5).nullish(),
            max_spice: z.number().int().min(0).max(5).nullish(),
            exclude_allergens: z.array(z.string().min(1).max(40)).max(20).nullish(),
          }),
          execute: async (args) =>
            execTool("search_restaurants", args, () =>
              searchRestaurants(user, stripNulls(args))
            ),
        }),
        get_menu: tool({
          description: "Get menu with dish_id, price, spice (0-5), allergens, ETA, allowed.",
          inputSchema: z.object({
            restaurant_id: z.string().min(1).max(32),
            exclude_allergens: z.array(z.string().min(1).max(40)).max(20).nullish(),
          }),
          execute: async (args) =>
            execTool("get_menu", args, () =>
              getMenu(user, {
                restaurant_id: args.restaurant_id,
                exclude_allergens: args.exclude_allergens ?? undefined,
              })
            ),
        }),
        add_to_cart: tool({
          description: "Add by exact dish_id. Code enforces guardrails; voids prior preview.",
          inputSchema: z.object({
            dish_id: z.string().min(1).max(32),
            quantity: z.number().int().min(1).max(100),
            exclude_allergens: z.array(z.string().min(1).max(40)).max(20).nullish(),
            max_total: z.number().int().positive().nullish(),
            replace_cart: z.boolean().nullish(),
          }),
          execute: async (args) =>
            execTool(
              "add_to_cart",
              args,
              () =>
                addToCart(user, {
                  dish_id: args.dish_id,
                  quantity: args.quantity,
                  exclude_allergens: args.exclude_allergens ?? undefined,
                  max_total: args.max_total ?? undefined,
                  replace_cart: args.replace_cart ?? undefined,
                }),
              {
                onSuccess: async (cart) => {
                  pendingPreview = null;
                  emit({ type: "cart", cart });
                },
              }
            ),
        }),
        update_cart_item: tool({
          description: "Set quantity (0 removes) or swap dish. Voids prior preview.",
          inputSchema: z.object({
            dish_id: z.string().min(1).max(32),
            quantity: z.number().int().min(0).max(100).nullish(),
            replace_with_dish_id: z.string().min(1).max(32).nullish(),
            exclude_allergens: z.array(z.string().min(1).max(40)).max(20).nullish(),
            max_total: z.number().int().positive().nullish(),
          }),
          execute: async (args) =>
            execTool(
              "update_cart_item",
              args,
              () =>
                updateCartItem(user, {
                  dish_id: args.dish_id,
                  quantity: args.quantity ?? undefined,
                  replace_with_dish_id: args.replace_with_dish_id ?? undefined,
                  exclude_allergens: args.exclude_allergens ?? undefined,
                  max_total: args.max_total ?? undefined,
                }),
              {
                onSuccess: async (cart) => {
                  pendingPreview = null;
                  emit({ type: "cart", cart });
                },
              }
            ),
        }),
        view_cart: tool({
          description: "View cart items, total, ETA, limits, warnings.",
          inputSchema: z.object({}),
          execute: async () =>
            execTool("view_cart", {}, () => viewCart(user), {
              onSuccess: async (cart) => emit({ type: "cart", cart }),
            }),
        }),
        preview_order: tool({
          description: "Validate cart and get 5m confirmation_id; wait for explicit yes.",
          inputSchema: z.object({}),
          execute: async () =>
            execTool(
              "preview_order",
              {},
              async () => {
                // If user already has an active preview from a prior turn and just replied "yes",
                // return the existing confirmation_id instead of replacing it mid-approval.
                if (
                  pendingPreview &&
                  turnInitialConfirmationId &&
                  pendingPreview.confirmation_id === turnInitialConfirmationId &&
                  isExplicitApproval(latestUserMessage)
                ) {
                  return {
                    already_previewed: true,
                    confirmation_id: pendingPreview.confirmation_id,
                    total: pendingPreview.total,
                    high_value: pendingPreview.high_value,
                    note: "Existing preview is already valid and approved—call place_order directly with this confirmation_id.",
                  };
                }
                return previewOrder(user);
              },
              {
                onSuccess: async (preview) => {
                  if ("already_previewed" in preview) return;
                  pendingPreview = {
                    confirmation_id: preview.confirmation_id,
                    total: preview.total,
                    high_value: preview.high_value,
                    high_value_asked: false,
                    created_at: new Date().toISOString(),
                  };
                },
              }
            ),
        }),
        place_order: tool({
          description: "Place order with confirmation_id after explicit user yes (2x above ₹2,000).",
          inputSchema: z.object({
            confirmation_id: z.string().min(1).max(128),
            confirm_high_value: z.boolean().optional(),
          }),
          execute: async (args) =>
            execTool(
              "place_order",
              args,
              async () => {
                const decision = checkPlaceOrderGate(
                  latestUserMessage,
                  args.confirmation_id,
                  pendingPreview,
                  turnInitialConfirmationId
                );
                if (!decision.allowed) {
                  pendingPreview = decision.nextPendingPreview;
                  throw new CommerceError(decision.code, decision.reason, 400);
                }
                const result = await placeOrder(user, {
                  confirmation_id: args.confirmation_id,
                  confirm_high_value:
                    decision.confirmHighValue || args.confirm_high_value,
                });
                let emailStatus: string = result.email_status;
                if (result.email_status === "pending" && !result.idempotent_replay) {
                  queuedOrderEmailIds.push(result.order_id);
                  emailStatus = "queued";
                }
                return { ...result, email_status: emailStatus };
              },
              {
                onSuccess: async (order) => {
                  pendingPreview = null;
                  emit({ type: "order", order });
                  await emitCart(user);
                },
              }
            ),
        }),
        track_order: tool({
          description: "Track order status/ETA (omit order_id for latest).",
          inputSchema: z.object({
            order_id: z.string().uuid().optional(),
          }),
          execute: async (args) =>
            execTool("track_order", args, () => trackOrder(user, args.order_id)),
        }),
        cancel_order: tool({
          description: "Cancel order (PLACED or ACCEPTED only).",
          inputSchema: z.object({
            order_id: z.string().uuid(),
          }),
          execute: async (args) =>
            execTool("cancel_order", args, () => cancelOrder(user, args.order_id), {
              onSuccess: async (res) => emit({ type: "order_cancelled", order: res }),
            }),
        }),
        get_order_history: tool({
          description: "Past orders with still_safe flags.",
          inputSchema: z.object({
            restaurant_id: z.string().min(1).max(32).optional(),
            limit: z.number().int().min(1).max(50).optional(),
          }),
          execute: async (args) =>
            execTool("get_order_history", args, () => getOrderHistory(user, args)),
        }),
        get_profile: tool({
          description: "Read diet, allergens, budget, city.",
          inputSchema: z.object({}),
          execute: async () =>
            execTool("get_profile", {}, async () => {
              const rows = await db
                .select({
                  diet: profiles.diet,
                  allergens: profiles.allergens,
                  budget: profiles.budget,
                  city: profiles.city,
                })
                .from(profiles)
                .where(eq(profiles.userId, user.userId))
                .limit(1);
              if (rows.length === 0) {
                throw new CommerceError("NOT_FOUND", "Profile not found.", 404);
              }
              return rows[0];
            }),
        }),
      };

      try {
        const tryModel = async (candidate: LlmCandidate) => {
          const result = streamText({
            model: candidate.model,
            system: systemContext,
            messages: priorMessages,
            tools,
            stopWhen: stepCountIs(8),
            maxRetries: 0,
          });
          for await (const part of result.fullStream) {
            if (part.type === "text-delta") {
              const chunk =
                "text" in part && typeof part.text === "string"
                  ? part.text
                  : "textDelta" in part && typeof part.textDelta === "string"
                    ? part.textDelta
                    : "";
              if (chunk) {
                assistantText += chunk;
                emit({ type: "text", delta: chunk });
              }
            } else if (part.type === "error") {
              throw part.error instanceof Error
                ? part.error
                : new Error(String(part.error));
            }
          }
        };

        let lastErr: unknown;
        let succeeded = false;
        for (let i = 0; i < candidates.length; i += 1) {
          const candidate = candidates[i];
          if (i > 0) {
            emit({
              type: "status",
              message: `Model busy, retrying on ${candidate.provider} (${candidate.id})...`,
            });
          }
          try {
            await tryModel(candidate);
            succeeded = true;
            break;
          } catch (candidateErr) {
            lastErr = candidateErr;
            const msg =
              candidateErr instanceof Error
                ? candidateErr.message
                : String(candidateErr);
            const canRetry =
              !assistantText.trim() &&
              !mutatingToolSucceeded &&
              /429|rate.?limit|quota|rpd|tpm|itpm|<\|channel\|>|tool call validation/i.test(
                msg
              );
            if (!canRetry) throw candidateErr;
          }
        }
        if (!succeeded && lastErr) throw lastErr;

        if (!assistantText.trim()) {
          assistantText =
            summarizeCompletedMutations(traces) ??
            "Done—please check the cart and tool details.";
          emit({ type: "text", delta: assistantText });
        }
      } catch (err) {
        if (mutatingToolSucceeded) {
          const summary = summarizeCompletedMutations(traces);
          if (summary) {
            assistantText = assistantText.trim()
              ? `${stripModelControlTokens(assistantText)}\n\n${summary}`
              : summary;
            emit({ type: "replace", text: assistantText });
          } else {
            const message = friendlyLlmError(err);
            if (!assistantText.trim()) {
              assistantText = message;
              emit({ type: "text", delta: message });
            }
            emit({ type: "error", message });
          }
        } else {
          const message = friendlyLlmError(err);
          if (!assistantText.trim()) {
            assistantText = message;
            emit({ type: "text", delta: message });
          }
          emit({ type: "error", message });
        }
      } finally {
        const shouldSyncCart = traces.some(
          (t) => MUTATING_TOOLS.has(t.name) || !t.ok
        );
        const authoritativeCart = shouldSyncCart
          ? await viewCart(user).catch(() => null)
          : liveCart;

        if (shouldSyncCart && authoritativeCart) {
          emit({ type: "cart", cart: authoritativeCart });
        }

        const cleaned = stripModelControlTokens(assistantText);
        const groundedCorrection = checkGroundedReply(cleaned, traces, {
          realCart: authoritativeCart
            ? {
                items: authoritativeCart.items.map((i) => ({
                  dish_id: i.dish_id,
                  name: i.name,
                  quantity: i.quantity,
                  price: i.price,
                })),
                total: authoritativeCart.total,
              }
            : null,
          userMessage: latestUserMessage,
        });
        if (groundedCorrection) {
          assistantText = groundedCorrection;
          emit({ type: "replace", text: assistantText });
        } else if (cleaned !== assistantText) {
          assistantText = cleaned;
          emit({ type: "replace", text: assistantText });
        }
        const offeredOptions = extractOfferedOptions(assistantText);
        const meta: StoredToolMeta = {
          traces,
          pending_preview: pendingPreview,
          offered_options: offeredOptions,
        };
        await db.insert(messages).values({
          chatId: chat.id,
          userId: user.userId,
          role: "assistant",
          content: assistantText,
          toolCalls: meta,
        });
        await db
          .update(chats)
          .set({ updatedAt: new Date() })
          .where(eq(chats.id, chat.id));
        emit({ type: "done", chat_id: chat.id });
        await releaseUserChatLock(user.userId);
        resolveEmailQueue(queuedOrderEmailIds);
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
