"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import GroupHostPanel from "./GroupHostPanel";
import OrderStepper from "./OrderStepper";
import SafeMarkdown from "./SafeMarkdown";
import { cleanTextForSpeech } from "@/lib/speech";

type Diet = "veg" | "jain" | "eggetarian" | "nonveg";

interface UserInfo {
  id: string;
  email: string | null;
  email_verified: boolean;
}

interface Profile {
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: string[];
  budget: number;
}

interface CartItem {
  dish_id: string;
  name: string;
  quantity: number;
  price: number;
  line_total: number;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  owner_key?: string;
  owner_label?: string;
  owner_name?: string;
  is_host?: boolean;
}

interface CartSnapshot {
  restaurant: { id: string; name: string; city: string; cuisine: string } | null;
  items: CartItem[];
  total: number;
  eta_minutes: number;
  has_friend_items?: boolean;
  group_order_id?: string | null;
  limits: {
    profile_budget: number;
    max_total: number | null;
    blocked_allergens: string[];
    session_allergens: string[];
  };
  warnings: string[];
}

interface PreviewData {
  confirmation_id: string;
  expires_at: string;
  total: number;
  address: string;
  eta_minutes: number;
  high_value: boolean;
  warnings: string[];
}

interface ToolTrace {
  id: string;
  name: string;
  input: unknown;
  output?: unknown;
  ok?: boolean;
  duration_ms?: number;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  traces?: ToolTrace[];
}

interface OrderTimelineEntry {
  status: string;
  at: string;
  reached: boolean;
}

interface TrackedOrder {
  order_id: string;
  status: string;
  can_cancel: boolean;
  timeline: OrderTimelineEntry[];
  eta_minutes: number;
  total: number;
  address: string;
  restaurant: { id: string; name: string; city: string } | null;
  items: Array<{ dish_id: string; name: string; price: number; quantity: number }>;
}

interface OrderHistoryEntry {
  order_id: string;
  status: string;
  total: number;
  placed_at: string;
  restaurant: { id: string; name: string } | null;
  items: Array<{
    dish_id: string;
    name: string;
    price: number;
    quantity: number;
    still_safe: boolean;
  }>;
}

interface ApiTokenMeta {
  id: string;
  label: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

interface TimeSuggestions {
  slot: string;
  greeting: string;
  label: string;
  city: string;
  weather_used?: boolean;
  reason?: string | null;
  weather?: {
    temp_c: number;
    is_raining: boolean;
    condition: string;
    source: string;
  } | null;
  suggestions: Array<{
    dish_id: string;
    name: string;
    restaurant: string;
    price: number;
    eta_minutes: number;
    prompt: string;
  }>;
}

interface SpeechRecResultLike extends ArrayLike<{ transcript: string }> {
  isFinal?: boolean;
}

interface SpeechRecLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  onresult:
    | ((ev: { resultIndex?: number; results: ArrayLike<SpeechRecResultLike> }) => void)
    | null;
  onerror: ((ev?: { error?: string }) => void) | null;
  onend: (() => void) | null;
}

const VOICE_SILENCE_MS = 5000;

type SpeechRecCtor = new () => SpeechRecLike;

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const ALLERGEN_OPTIONS = [
  "dairy",
  "egg",
  "gluten",
  "peanut",
  "shellfish",
  "soy",
  "tree_nut",
];
const STARTER_PROMPTS = [
  "Order something spicy veg under ₹300 in 30 minutes, no peanuts",
  "Show me my usual or past orders",
  "Something nice",
  "Make it two",
];

function extractTraces(raw: unknown): ToolTrace[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as ToolTrace[];
  if (typeof raw === "object" && "traces" in raw) {
    const traces = (raw as { traces?: unknown }).traces;
    return Array.isArray(traces) ? (traces as ToolTrace[]) : [];
  }
  return [];
}

function getErrorText(data: unknown, fallback: string): string {
  if (data && typeof data === "object" && "error" in data) {
    const err = (data as { error?: unknown }).error;
    if (typeof err === "string") return err;
    if (err && typeof err === "object" && "reason" in err) {
      return String((err as { reason?: unknown }).reason ?? fallback);
    }
  }
  return fallback;
}

function ToolIcon({ name }: { name: string }) {
  const isSearch = name.includes("search") || name.includes("menu");
  const isCart = name.includes("cart");
  const isOrder = name.includes("order");
  return (
    <svg
      className="h-3.5 w-3.5 shrink-0 opacity-75"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {isSearch ? (
        <>
          <circle cx="7" cy="7" r="4.25" />
          <path d="M10.2 10.2 13.5 13.5" />
        </>
      ) : isCart ? (
        <>
          <path d="M2 3h2l1.2 6h6.3l1.1-4.5H5" />
          <circle cx="6.2" cy="12" r="1" />
          <circle cx="10.8" cy="12" r="1" />
        </>
      ) : isOrder ? (
        <>
          <rect x="3" y="2.5" width="10" height="11" rx="1.5" />
          <path d="M5.5 6h5M5.5 8.5h5M5.5 11h3" />
        </>
      ) : (
        <>
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5.2v2.8l2 1.2" />
        </>
      )}
    </svg>
  );
}

export default function GenieApp() {
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [user, setUser] = useState<UserInfo | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const origin = useSyncExternalStore(
    () => () => {},
    () => window.location.origin,
    () => ""
  );
  const [tab, setTab] = useState<"chat" | "orders" | "settings">("chat");

  // Auth form state
  const [authMode, setAuthMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [signupCity, setSignupCity] = useState("Bengaluru");
  const [signupDiet, setSignupDiet] = useState<Diet>("veg");
  const [signupAllergens, setSignupAllergens] = useState<string[]>([]);
  const [signupBudget, setSignupBudget] = useState(500);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);

  // Chat state
  const [chatId, setChatId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [retryStatus, setRetryStatus] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const scrollAreaRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const nearBottomRef = useRef(true);
  const msgSeqRef = useRef(0);

  // Cart & live order tracking
  const [cart, setCart] = useState<CartSnapshot | null>(null);
  const [cartLoading, setCartLoading] = useState(false);
  const [mobileCartOpen, setMobileCartOpen] = useState(false);
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [hvConfirmStep, setHvConfirmStep] = useState(false);
  const [placingOrder, setPlacingOrder] = useState(false);
  const [activeOrder, setActiveOrder] = useState<TrackedOrder | null>(null);
  const [orders, setOrders] = useState<OrderHistoryEntry[]>([]);

  // Settings / tokens
  const [profileDraft, setProfileDraft] = useState<Profile | null>(null);
  const [settingsMsg, setSettingsMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [tokens, setTokens] = useState<ApiTokenMeta[]>([]);
  const [tokenLabel, setTokenLabel] = useState("");
  const [newRawToken, setNewRawToken] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [verifyNotice, setVerifyNotice] = useState<string | null>(null);
  const [resendingVerify, setResendingVerify] = useState(false);

  // Bonus: Time-of-day IST suggestions + Voice ordering (Web Speech API)
  const [timeSuggestions, setTimeSuggestions] = useState<TimeSuggestions | null>(null);
  const [listening, setListening] = useState(false);
  const [speakReplies, setSpeakReplies] = useState(false);
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecLike | null>(null);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceTranscriptRef = useRef("");
  const voiceHadErrorRef = useRef(false);

  const clearSilenceTimer = useCallback(() => {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
  }, []);

  const stopListening = useCallback(() => {
    clearSilenceTimer();
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      try {
        rec.stop();
      } catch {
        // Ignore if already stopped.
      }
    }
    setListening(false);
  }, [clearSilenceTimer]);

  const mcpUrl = origin ? `${origin}/mcp` : "/mcp";
  const cartItemCount = cart?.items.reduce((sum, i) => sum + i.quantity, 0) ?? 0;

  const copyText = (text: string, key: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1500);
  };

  const refreshCart = useCallback(async () => {
    setCartLoading(true);
    try {
      const res = await fetch("/api/cart", { cache: "no-store" });
      if (res.ok) {
        setCart((await res.json()) as CartSnapshot);
      }
    } finally {
      setCartLoading(false);
    }
  }, []);

  const refreshOrders = useCallback(async () => {
    const res = await fetch("/api/orders?limit=20", { cache: "no-store" });
    if (res.ok) {
      const data = (await res.json()) as { orders: OrderHistoryEntry[] };
      setOrders(data.orders);
    }
  }, []);

  const refreshTokens = useCallback(async () => {
    const res = await fetch("/api/tokens", { cache: "no-store" });
    if (res.ok) {
      const data = (await res.json()) as { tokens: ApiTokenMeta[] };
      setTokens(data.tokens);
    }
  }, []);

  const refreshSuggestions = useCallback(async () => {
    const res = await fetch("/api/suggestions", { cache: "no-store" });
    if (res.ok) {
      setTimeSuggestions((await res.json()) as TimeSuggestions);
    }
  }, []);

  const stopSpeaking = useCallback(() => {
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  }, []);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden) {
        stopSpeaking();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stopSpeaking();
      stopListening();
    };
  }, [stopSpeaking, stopListening]);

  const speakText = useCallback(
    (raw: string) => {
      if (!speakReplies || typeof window === "undefined" || !("speechSynthesis" in window)) {
        return;
      }
      const clean = cleanTextForSpeech(raw, 400);
      if (!clean) return;
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(clean);
      utter.lang = "en-IN";
      window.speechSynthesis.speak(utter);
    },
    [speakReplies]
  );

  const handleToggleMic = () => {
    setVoiceNote(null);
    if (listening) {
      const captured = voiceTranscriptRef.current;
      stopListening();
      if (captured) {
        setVoiceNote(`Heard: "${captured}" — review or press Send.`);
      }
      return;
    }
    const w = window as unknown as {
      SpeechRecognition?: SpeechRecCtor;
      webkitSpeechRecognition?: SpeechRecCtor;
    };
    const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!Ctor) {
      setVoiceNote("Voice input is not supported in this browser — please type instead.");
      return;
    }
    try {
      stopSpeaking();
      clearSilenceTimer();
      voiceTranscriptRef.current = "";
      voiceHadErrorRef.current = false;

      const rec = new Ctor();
      rec.lang = "en-IN";
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;

      const resetSilenceTimer = () => {
        clearSilenceTimer();
        silenceTimerRef.current = setTimeout(() => {
          const captured = voiceTranscriptRef.current;
          stopListening();
          if (captured) {
            setVoiceNote(`Heard: "${captured}" — review or press Send.`);
          } else {
            setVoiceNote("No speech heard — try again or type instead.");
          }
        }, VOICE_SILENCE_MS);
      };

      rec.onresult = (ev) => {
        const finals: string[] = [];
        const interims: string[] = [];
        for (let i = 0; i < ev.results.length; i += 1) {
          const res = ev.results[i];
          const text = res?.[0]?.transcript?.trim() ?? "";
          if (!text) continue;
          // Treat missing isFinal (simple mocks) as final so both real Chrome and tests work.
          if (res.isFinal === false) {
            interims.push(text);
          } else {
            finals.push(text);
          }
        }
        const combined = [...finals, ...interims].join(" ").replace(/\s+/g, " ").trim();
        if (combined) {
          voiceTranscriptRef.current = combined;
          setInput(combined);
          setVoiceNote(`Listening… "${combined}" (auto-stops after 5 s pause)`);
          resetSilenceTimer();
        }
      };
      rec.onerror = (ev) => {
        const code = ev?.error ?? "";
        voiceHadErrorRef.current = true;
        clearSilenceTimer();
        recognitionRef.current = null;
        if (code === "not-allowed" || code === "service-not-allowed") {
          setVoiceNote(
            "Microphone permission denied — allow mic access in browser settings or type instead."
          );
        } else if (code === "no-speech") {
          setVoiceNote(
            voiceTranscriptRef.current
              ? `Heard: "${voiceTranscriptRef.current}" — review or press Send.`
              : "No speech heard — try again or type instead."
          );
        } else if (code === "audio-capture") {
          setVoiceNote("No microphone found — please type instead.");
        } else if (code === "network") {
          setVoiceNote(
            "Speech service blocked or unreachable (Brave blocks Web Speech). Try Google Chrome, Edge, or type instead."
          );
        } else if (code === "aborted") {
          setVoiceNote(null);
        } else {
          setVoiceNote(
            `Could not capture audio${code ? ` (${code})` : ""}. Try Chrome or Edge, or type instead.`
          );
        }
        setListening(false);
      };
      rec.onend = () => {
        clearSilenceTimer();
        recognitionRef.current = null;
        setListening(false);
        if (!voiceHadErrorRef.current) {
          if (voiceTranscriptRef.current) {
            setVoiceNote(`Heard: "${voiceTranscriptRef.current}" — review or press Send.`);
          } else {
            setVoiceNote("No speech heard — try again or type instead.");
          }
        }
      };
      recognitionRef.current = rec;
      setListening(true);
      setVoiceNote("Listening… speak freely (auto-stops after 5 s pause).");
      rec.start();
      resetSilenceTimer();
    } catch {
      clearSilenceTimer();
      setVoiceNote("Voice input could not start — please type instead.");
      setListening(false);
    }
  };

  const refreshChat = useCallback(async () => {
    const res = await fetch("/api/chats", { cache: "no-store" });
    if (res.ok) {
      const data = (await res.json()) as {
        chat_id: string | null;
        messages: Array<{
          id: string;
          role: "user" | "assistant";
          content: string;
          tool_calls?: unknown;
        }>;
      };
      setChatId(data.chat_id);
      setMessages(
        data.messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          traces: extractTraces(m.tool_calls),
        }))
      );
    }
  }, []);

  const loadSession = useCallback(async () => {
    setLoadingAuth(true);
    try {
      const res = await fetch("/api/auth/me", { cache: "no-store" });
      if (!res.ok) {
        setUser(null);
        setProfile(null);
        return;
      }
      const data = (await res.json()) as { user: UserInfo | null; profile: Profile | null };
      if (!data.user) {
        setUser(null);
        setProfile(null);
        return;
      }
      setUser(data.user);
      setProfile(data.profile);
      setProfileDraft(data.profile);
      await Promise.all([
        refreshCart(),
        refreshChat(),
        refreshOrders(),
        refreshTokens(),
        refreshSuggestions(),
      ]);
    } finally {
      setLoadingAuth(false);
    }
  }, [refreshCart, refreshChat, refreshOrders, refreshTokens, refreshSuggestions]);

  useEffect(() => {
    let active = true;
    const verifiedParam =
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("verified") === "1";
    void (async () => {
      try {
        const res = await fetch("/api/auth/me", { cache: "no-store" });
        if (!active) return;
        if (!res.ok) {
          setUser(null);
          setProfile(null);
          return;
        }
        const data = (await res.json()) as { user: UserInfo | null; profile: Profile | null };
        if (!active) return;
        if (!data.user) {
          setUser(null);
          setProfile(null);
          return;
        }
        setUser(data.user);
        setProfile(data.profile);
        setProfileDraft(data.profile);
        if (verifiedParam) {
          setVerifyNotice("Email verified! Order confirmation emails are now enabled.");
          window.history.replaceState({}, "", "/");
        }
        await Promise.all([
          refreshCart(),
          refreshChat(),
          refreshOrders(),
          refreshTokens(),
          refreshSuggestions(),
        ]);
      } finally {
        if (active) setLoadingAuth(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [refreshCart, refreshChat, refreshOrders, refreshTokens, refreshSuggestions]);

  // Smart auto-scroll: stay pinned to newest message unless user scrolled up.
  const handleChatScroll = () => {
    const el = scrollAreaRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
  };

  useEffect(() => {
    if (nearBottomRef.current) {
      endRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages, sending]);

  // SSE live tracking with automatic reconnect (G3).
  const activeOrderId = activeOrder?.order_id;
  const activeOrderStatus = activeOrder?.status;
  useEffect(() => {
    if (!activeOrderId) return;
    if (activeOrderStatus === "DELIVERED" || activeOrderStatus === "CANCELLED") {
      return;
    }

    let stopped = false;
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (stopped) return;
      source = new EventSource(`/api/orders/${activeOrderId}/events`);
      source.addEventListener("status", (event) => {
        try {
          const snapshot = JSON.parse((event as MessageEvent).data) as TrackedOrder;
          setActiveOrder(snapshot);
          if (snapshot.status === "DELIVERED" || snapshot.status === "CANCELLED") {
            source?.close();
            void refreshOrders();
          }
        } catch {
          // Ignore malformed event.
        }
      });
      source.onerror = () => {
        source?.close();
        if (!stopped) {
          retryTimer = setTimeout(connect, 2500);
        }
      };
    };

    connect();
    return () => {
      stopped = true;
      source?.close();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [activeOrderId, activeOrderStatus, refreshOrders]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthBusy(true);
    try {
      const endpoint = authMode === "login" ? "/api/auth/login" : "/api/auth/signup";
      const payload =
        authMode === "login"
          ? { email, password }
          : {
              email,
              password,
              city: signupCity,
              diet: signupDiet,
              allergens: signupAllergens,
              budget: Number(signupBudget) || 500,
            };
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAuthError(getErrorText(data, "Authentication failed."));
        return;
      }
      setPassword("");
      setTab("chat");
      setNewRawToken(null);
      setTokenLabel("");
      setSettingsMsg(null);
      setBannerError(null);
      await loadSession();
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    setUser(null);
    setProfile(null);
    setProfileDraft(null);
    setCart(null);
    setMobileCartOpen(false);
    setMessages([]);
    setChatId(null);
    setActiveOrder(null);
    setPreview(null);
    setHvConfirmStep(false);
    setOrders([]);
    setTokens([]);
    setNewRawToken(null);
    setTokenLabel("");
    setSettingsMsg(null);
    setBannerError(null);
    setVerifyNotice(null);
    setTab("chat");
  };

  const handleResendVerification = async () => {
    setResendingVerify(true);
    setVerifyNotice(null);
    try {
      const res = await fetch("/api/auth/verify/resend", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBannerError(getErrorText(data, "Could not resend verification email."));
        return;
      }
      setVerifyNotice(
        data.already_verified
          ? "Your email is already verified."
          : "Verification email sent! Please check your inbox (and spam folder)."
      );
    } finally {
      setResendingVerify(false);
    }
  };

  const sendMessage = async (textOverride?: string) => {
    const content = (textOverride ?? input).trim();
    if (!content || sending) return;
    stopListening();
    stopSpeaking();
    setInput("");
    setBannerError(null);
    setSending(true);
    setRetryStatus(null);
    nearBottomRef.current = true;

    msgSeqRef.current += 1;
    const seq = msgSeqRef.current;
    const userMsg: ChatMessage = {
      id: `local-user-${seq}`,
      role: "user",
      content,
    };
    const assistantId = `local-assistant-${seq}`;
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: "assistant",
      content: "",
      traces: [],
    };
    setMessages((prev) => [...prev, userMsg, assistantMsg]);
    let finalReplyForVoice = "";

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: content, chat_id: chatId ?? undefined }),
      });

      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        const msg = getErrorText(data, "Could not reach Genie. Please try again.");
        setBannerError(msg);
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, content: msg } : m))
        );
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line) as {
            type: string;
            delta?: string;
            text?: string;
            id?: string;
            name?: string;
            input?: unknown;
            output?: unknown;
            ok?: boolean;
            duration_ms?: number;
            cart?: CartSnapshot;
            order?: { order_id: string };
            message?: string;
            chat_id?: string;
          };

          if (ev.type === "status" && ev.message) {
            setRetryStatus(ev.message);
          } else if (ev.type === "replace" && typeof ev.text === "string") {
            const replacement = ev.text;
            finalReplyForVoice = replacement;
            setRetryStatus(null);
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: replacement } : m
              )
            );
          } else if (ev.type === "text" && ev.delta) {
            finalReplyForVoice += ev.delta;
            setRetryStatus(null);
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, content: m.content + ev.delta }
                  : m
              )
            );
          } else if (ev.type === "tool_call" && ev.id && ev.name) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      traces: [
                        ...(m.traces ?? []),
                        { id: ev.id!, name: ev.name!, input: ev.input },
                      ],
                    }
                  : m
              )
            );
          } else if (ev.type === "tool_result" && ev.id) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      traces: (m.traces ?? []).map((t) =>
                        t.id === ev.id
                          ? {
                              ...t,
                              output: ev.output,
                              ok: ev.ok,
                              duration_ms: ev.duration_ms,
                            }
                          : t
                      ),
                    }
                  : m
              )
            );
          } else if (ev.type === "cart" && ev.cart) {
            setCart(ev.cart);
          } else if (ev.type === "order" && ev.order?.order_id) {
            const ordRes = await fetch(`/api/orders/${ev.order.order_id}`);
            if (ordRes.ok) {
              setActiveOrder((await ordRes.json()) as TrackedOrder);
            }
            void refreshOrders();
          } else if (ev.type === "order_cancelled" && ev.order?.order_id) {
            const ordRes = await fetch(`/api/orders/${ev.order.order_id}`);
            if (ordRes.ok) {
              setActiveOrder((await ordRes.json()) as TrackedOrder);
            }
            void refreshOrders();
          } else if (ev.type === "error" && ev.message) {
            setBannerError(ev.message);
          } else if (ev.type === "done" && ev.chat_id) {
            setChatId(ev.chat_id);
          }
        }
      }
    } catch {
      setBannerError("Network interruption while streaming reply. Please retry.");
    } finally {
      // Single source of truth: always sync Live Cart from DB when a stream ends or errors.
      await refreshCart().catch(() => {});
      setSending(false);
      setRetryStatus(null);
    }
    if (finalReplyForVoice) {
      speakText(finalReplyForVoice);
    }
  };

  const handleClearChat = async () => {
    stopSpeaking();
    await fetch("/api/chats", { method: "DELETE" });
    setMessages([]);
    setChatId(null);
    setPreview(null);
    setHvConfirmStep(false);
  };

  const handlePreviewFromCart = async () => {
    setBannerError(null);
    setHvConfirmStep(false);
    const res = await fetch("/api/cart/preview", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setBannerError(getErrorText(data, "Could not create preview."));
      return;
    }
    setPreview(data as PreviewData);
  };

  const handlePlaceFromPreview = async () => {
    if (!preview || placingOrder) return;
    if (preview.high_value && !hvConfirmStep) {
      setHvConfirmStep(true);
      return;
    }
    setBannerError(null);
    setPlacingOrder(true);
    try {
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmation_id: preview.confirmation_id,
          confirm_high_value: preview.high_value ? true : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBannerError(getErrorText(data, "Order could not be placed."));
        return;
      }
      setPreview(null);
      setHvConfirmStep(false);
      const [, ordRes] = await Promise.all([
        refreshCart(),
        fetch(`/api/orders/${data.order_id}`),
      ]);
      if (ordRes.ok) {
        setActiveOrder((await ordRes.json()) as TrackedOrder);
      }
      void refreshOrders();
    } finally {
      setPlacingOrder(false);
    }
  };

  const handleCancelOrder = async (orderId: string) => {
    setBannerError(null);
    const res = await fetch(`/api/orders/${orderId}`, { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setBannerError(getErrorText(data, "Could not cancel order."));
      return;
    }
    const ordRes = await fetch(`/api/orders/${orderId}`);
    if (ordRes.ok) {
      setActiveOrder((await ordRes.json()) as TrackedOrder);
    }
    void refreshOrders();
  };

  const handleClearCart = async () => {
    if (
      cart?.has_friend_items &&
      !window.confirm(
        "This cart contains friends' group order items. Clear the entire cart?"
      )
    ) {
      return;
    }
    setPreview(null);
    setHvConfirmStep(false);
    const res = await fetch("/api/cart", { method: "DELETE" });
    if (res.ok) {
      setCart((await res.json()) as CartSnapshot);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profileDraft) return;
    setSettingsMsg(null);
    const res = await fetch("/api/profile", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profileDraft),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setSettingsMsg({ text: getErrorText(data, "Failed to update profile."), ok: false });
      return;
    }
    setProfile(data.profile as Profile);
    setProfileDraft(data.profile as Profile);
    setSettingsMsg({ text: "Profile saved.", ok: true });
    void refreshCart();
    void refreshSuggestions();
  };

  const handleCreateToken = async () => {
    setNewRawToken(null);
    const res = await fetch("/api/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(tokenLabel.trim() ? { label: tokenLabel.trim() } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      setNewRawToken(data.token as string);
      setTokenLabel("");
      void refreshTokens();
    }
  };

  const handleRevokeToken = async (id: string) => {
    await fetch(`/api/tokens/${id}`, { method: "DELETE" });
    void refreshTokens();
  };

  const toggleAllergen = (list: string[], value: string) =>
    list.includes(value) ? list.filter((a) => a !== value) : [...list, value];

  // Shared Cart + Live Order body (reused in desktop sidebar and mobile bottom sheet)
  const renderCartBody = () => (
    <div className="space-y-4">
      {cartLoading && !cart ? (
        <div className="space-y-2 py-2" aria-busy="true">
          <div className="h-4 w-2/3 animate-pulse rounded bg-stone-200" />
          <div className="h-3 w-full animate-pulse rounded bg-stone-100" />
          <div className="h-3 w-4/5 animate-pulse rounded bg-stone-100" />
        </div>
      ) : !cart || cart.items.length === 0 ? (
        <p className="py-2 text-tg-xs text-tg-text-muted">
          Your cart is empty. Ask Genie for something spicy.
        </p>
      ) : (
        <div className="space-y-3">
          {cart.restaurant && (
            <div className="border-b border-tg-border pb-3">
              <p className="text-tg-sm font-semibold text-tg-text">
                {cart.restaurant.name}
              </p>
              <p className="mt-0.5 text-tg-xs text-tg-text-muted">
                {cart.restaurant.cuisine} · ETA ~{cart.eta_minutes} min
              </p>
            </div>
          )}

          <ul className="divide-y divide-stone-100 text-tg-xs">
            {cart.items.map((item) => (
              <li
                key={`${item.dish_id}:${item.owner_key ?? "host"}`}
                data-dish-id={item.dish_id}
                data-quantity={item.quantity}
                data-owner-key={item.owner_key ?? "host"}
                className="space-y-1.5 py-2.5"
              >
                <div className="flex items-start justify-between gap-3">
                  <span className="font-medium text-tg-text">
                    {item.quantity}× {item.name}
                  </span>
                  <span className="tg-tabular shrink-0 font-semibold text-tg-text">
                    ₹{item.line_total}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  {cart.has_friend_items && (
                    <span className="rounded bg-stone-200 px-1.5 py-0.5 font-medium text-stone-800">
                      {item.is_host === false
                        ? (item.owner_name ?? item.owner_label ?? "Friend")
                        : "Host"}
                    </span>
                  )}
                  <span className="rounded bg-stone-100 px-1.5 py-0.5 font-mono text-stone-700">
                    {item.dish_id}
                  </span>
                  <span className="rounded bg-emerald-50 px-1.5 py-0.5 font-medium text-emerald-800">
                    {item.veg_type}
                  </span>
                  {item.jain_friendly && (
                    <span className="rounded bg-green-50 px-1.5 py-0.5 font-medium text-green-800">
                      jain
                    </span>
                  )}
                  <span className="rounded bg-orange-50 px-1.5 py-0.5 font-medium text-orange-800">
                    spice {item.spice_level}/5
                  </span>
                </div>
              </li>
            ))}
          </ul>

          {cart.warnings.map((w, idx) => (
            <p
              key={idx}
              className="rounded-tg-sm border border-amber-200 bg-amber-50 px-3 py-2 text-tg-xs text-amber-900"
            >
              {w}
            </p>
          ))}

          <div className="flex items-center justify-between border-t border-tg-border pt-3 text-tg-sm font-semibold text-tg-text">
            <span>Total</span>
            <span className="tg-tabular">₹{cart.total}</span>
          </div>

          {!preview ? (
            <button
              type="button"
              onClick={handlePreviewFromCart}
              className="tg-btn tg-btn-primary w-full"
            >
              Preview Order
            </button>
          ) : (
            <div className="space-y-3 rounded-tg-md border border-orange-200 bg-orange-50 p-3 text-tg-xs">
              <div className="space-y-1">
                <p className="font-semibold text-orange-950">
                  Ready to place ·{" "}
                  <span className="tg-tabular">₹{preview.total}</span> · ~
                  {preview.eta_minutes} min
                </p>
                <p className="text-orange-900">{preview.address}</p>
              </div>
              {preview.high_value && (
                <p className="rounded-tg-sm border border-red-200 bg-red-50 px-2.5 py-1.5 font-medium text-red-800">
                  Above ₹2,000 — requires double confirmation.
                </p>
              )}
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={placingOrder}
                  onClick={handlePlaceFromPreview}
                  className="tg-btn tg-btn-primary flex-1"
                >
                  {placingOrder
                    ? "Placing..."
                    : preview.high_value && !hvConfirmStep
                      ? "Continue (above ₹2,000)"
                      : "Confirm & Place"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPreview(null);
                    setHvConfirmStep(false);
                  }}
                  className="tg-btn tg-btn-secondary"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );

  const renderLiveOrderCard = () =>
    activeOrder && (
      <div className="tg-card space-y-3 p-4 text-tg-xs">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-tg-sm font-semibold text-tg-text">Live Order</h2>
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
              activeOrder.status === "CANCELLED"
                ? "bg-red-100 text-red-800"
                : activeOrder.status === "DELIVERED"
                  ? "bg-emerald-100 text-emerald-800"
                  : "bg-orange-100 text-orange-800"
            }`}
          >
            {activeOrder.status}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2 text-tg-text-secondary">
          <span className="font-medium text-tg-text">
            {activeOrder.restaurant?.name ?? "Restaurant"}
          </span>
          <span className="tg-tabular shrink-0 font-semibold text-tg-text">
            ₹{activeOrder.total}
          </span>
        </div>
        <p className="text-tg-text-muted">
          ETA ~{activeOrder.eta_minutes} min · demo status simulator runs faster than real ETA
        </p>
        <OrderStepper status={activeOrder.status} compact />
        {activeOrder.can_cancel && (
          <button
            type="button"
            onClick={() => void handleCancelOrder(activeOrder.order_id)}
            className="tg-btn tg-btn-danger-outline w-full"
          >
            Cancel order
          </button>
        )}
      </div>
    );

  if (loadingAuth) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-tg-canvas text-tg-sm text-tg-text-muted">
        Loading Twiggy Genie...
      </main>
    );
  }

  if (!user) {
    return (
      <main className="mx-auto flex min-h-screen max-w-[1200px] items-center px-4 py-8 sm:px-6 lg:py-12">
        <div className="grid w-full gap-6 md:grid-cols-2 md:items-stretch lg:gap-8">
          <section className="flex flex-col justify-between gap-6 py-2 md:py-6">
            <div className="space-y-4">
              <span className="inline-block rounded-full bg-orange-100 px-3 py-1 text-tg-xs font-semibold uppercase tracking-wider text-orange-800">
                Twiggy Genie
              </span>
              <h1 className="text-tg-xl font-bold tracking-tight text-tg-text">
                Order food in plain language—safely.
              </h1>
              <p className="max-w-lg text-tg-base text-tg-text-secondary">
                The AI suggests and the code decides. Zero allergen or diet violations,
                no order without preview and confirmation, and full remote MCP support.
              </p>
            </div>

            <div className="tg-card space-y-3 p-4 text-tg-xs text-tg-text-secondary">
              <div className="flex items-center justify-between gap-3">
                <span className="text-tg-sm font-semibold text-tg-text">
                  Remote MCP URL
                </span>
                <button
                  type="button"
                  onClick={() => copyText(mcpUrl, "mcp-landing")}
                  className="tg-btn tg-btn-secondary h-8 px-3 text-tg-xs"
                >
                  {copiedKey === "mcp-landing" ? "Copied" : "Copy"}
                </button>
              </div>
              <code className="block break-all rounded-tg-sm bg-stone-100 px-3 py-2 font-mono text-[12px] text-stone-800">
                {mcpUrl}
              </code>
              <p className="text-tg-text-muted">
                Demo logins (password{" "}
                <code className="rounded bg-stone-100 px-1 py-0.5 font-mono text-stone-800">
                  twiggy-demo-123
                </code>
                , no real email):
              </p>
              <div className="flex flex-wrap gap-2">
                {["veg@demo.test", "jain@demo.test", "nonveg@demo.test"].map((em) => (
                  <button
                    key={em}
                    type="button"
                    onClick={() => {
                      setAuthMode("login");
                      setEmail(em);
                      setPassword("twiggy-demo-123");
                    }}
                    className="rounded-tg-sm border border-tg-border bg-stone-50 px-3 py-1.5 text-tg-xs font-medium text-tg-text-secondary hover:border-orange-300 hover:bg-orange-50 hover:text-orange-800"
                  >
                    {em}
                  </button>
                ))}
              </div>
            </div>
          </section>

          <section className="tg-card flex flex-col justify-center p-6">
            <div
              role="tablist"
              aria-label="Authentication mode"
              className="mb-6 flex rounded-tg-sm bg-stone-100 p-1 text-tg-sm font-medium"
            >
              <button
                type="button"
                role="tab"
                aria-selected={authMode === "login"}
                onClick={() => {
                  setAuthMode("login");
                  setAuthError(null);
                }}
                className={`h-9 flex-1 rounded-tg-sm transition ${
                  authMode === "login"
                    ? "bg-white font-semibold text-tg-text shadow-[var(--tg-shadow-sm)]"
                    : "text-tg-text-muted hover:text-tg-text"
                }`}
              >
                Log in
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={authMode === "signup"}
                onClick={() => {
                  setAuthMode("signup");
                  setAuthError(null);
                }}
                className={`h-9 flex-1 rounded-tg-sm transition ${
                  authMode === "signup"
                    ? "bg-white font-semibold text-tg-text shadow-[var(--tg-shadow-sm)]"
                    : "text-tg-text-muted hover:text-tg-text"
                }`}
              >
                Sign up
              </button>
            </div>

            <form onSubmit={handleAuthSubmit} className="space-y-4 text-tg-sm">
              <div>
                <label htmlFor="auth-email" className="mb-1.5 block font-medium text-tg-text-secondary">
                  Email
                </label>
                <input
                  id="auth-email"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="tg-input"
                  placeholder="you@example.com"
                />
              </div>
              <div>
                <label htmlFor="auth-password" className="mb-1.5 block font-medium text-tg-text-secondary">
                  Password
                </label>
                <input
                  id="auth-password"
                  type="password"
                  required
                  minLength={authMode === "signup" ? 8 : 1}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="tg-input"
                  placeholder={authMode === "signup" ? "Min 8 characters" : "Password"}
                />
              </div>

              {authMode === "signup" && (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="signup-city" className="mb-1.5 block font-medium text-tg-text-secondary">
                        City
                      </label>
                      <select
                        id="signup-city"
                        value={signupCity}
                        onChange={(e) => setSignupCity(e.target.value)}
                        className="tg-input"
                      >
                        {CITIES.map((c) => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="signup-diet" className="mb-1.5 block font-medium text-tg-text-secondary">
                        Diet
                      </label>
                      <select
                        id="signup-diet"
                        value={signupDiet}
                        onChange={(e) => setSignupDiet(e.target.value as Diet)}
                        className="tg-input"
                      >
                        <option value="veg">veg</option>
                        <option value="jain">jain</option>
                        <option value="eggetarian">eggetarian</option>
                        <option value="nonveg">nonveg</option>
                      </select>
                    </div>
                  </div>
                  <div>
                    <span className="mb-1.5 block font-medium text-tg-text-secondary">
                      Allergens to block
                    </span>
                    <div className="flex flex-wrap gap-2">
                      {ALLERGEN_OPTIONS.map((a) => {
                        const selected = signupAllergens.includes(a);
                        return (
                          <button
                            key={a}
                            type="button"
                            aria-pressed={selected}
                            onClick={() =>
                              setSignupAllergens((prev) => toggleAllergen(prev, a))
                            }
                            className={`rounded-full border px-3 py-1 text-tg-xs font-medium ${
                              selected
                                ? "border-red-500 bg-red-50 text-red-800"
                                : "border-tg-border-strong bg-white text-tg-text-secondary hover:bg-stone-50"
                            }`}
                          >
                            {a}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div>
                    <label htmlFor="signup-budget" className="mb-1.5 block font-medium text-tg-text-secondary">
                      Default budget (₹)
                    </label>
                    <input
                      id="signup-budget"
                      type="number"
                      min={50}
                      max={50000}
                      value={signupBudget}
                      onChange={(e) => setSignupBudget(Number(e.target.value))}
                      className="tg-input tg-tabular"
                    />
                  </div>
                </>
              )}

              {authError && (
                <p
                  role="alert"
                  className="rounded-tg-sm border border-red-200 bg-red-50 px-3 py-2 text-tg-xs text-red-800"
                >
                  {authError}
                </p>
              )}

              <button
                type="submit"
                disabled={authBusy}
                className="tg-btn tg-btn-primary h-11 w-full"
              >
                {authBusy
                  ? "Please wait..."
                  : authMode === "login"
                    ? "Log in"
                    : "Create account"}
              </button>
            </form>
          </section>
        </div>
      </main>
    );
  }

  return (
    <div className="min-h-screen bg-tg-canvas text-tg-text">
      <header className="sticky top-0 z-30 border-b border-tg-border bg-tg-surface">
        <div className="mx-auto flex max-w-[1200px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <span className="shrink-0 text-tg-lg font-bold tracking-tight text-orange-700">
              Twiggy Genie
            </span>
            {profile && (
              <div className="hidden flex-wrap items-center gap-1.5 text-tg-xs md:flex">
                <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 font-medium text-emerald-800">
                  {profile.diet}
                </span>
                <span className="rounded-full bg-stone-100 px-2.5 py-0.5 font-medium text-stone-700">
                  {profile.city}
                </span>
                {timeSuggestions?.weather && (
                  <span
                    data-testid="header-weather"
                    title={`Live weather in ${timeSuggestions.city} via Open-Meteo`}
                    className="rounded-full bg-stone-100 px-2.5 py-0.5 font-medium text-stone-600 tg-tabular"
                  >
                    {Math.round(timeSuggestions.weather.temp_c)}°C · {timeSuggestions.weather.condition}
                  </span>
                )}
                {profile.allergens.map((a) => (
                  <span
                    key={a}
                    className="rounded-full bg-red-50 px-2.5 py-0.5 font-medium text-red-800"
                  >
                    no {a}
                  </span>
                ))}
              </div>
            )}
          </div>

          <nav aria-label="Main navigation" className="flex items-center gap-1">
            {(["chat", "orders", "settings"] as const).map((t) => {
              const active = tab === t;
              return (
                <button
                  key={t}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => setTab(t)}
                  className={`tg-btn capitalize ${
                    active
                      ? "bg-orange-50 text-orange-800 border border-orange-200"
                      : "tg-btn-quiet"
                  }`}
                >
                  {t}
                </button>
              );
            })}
            <button
              type="button"
              onClick={handleLogout}
              className="tg-btn tg-btn-secondary ml-1"
            >
              Log out
            </button>
          </nav>
        </div>
      </header>

      {user.email && !user.email_verified && !user.email.endsWith(".test") && (
        <div className="mx-auto mt-4 max-w-[1200px] px-4 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-tg-md border border-amber-200 bg-amber-50 px-4 py-2.5 text-tg-xs text-amber-900">
            <span>
              <strong>Email not verified yet ({user.email}).</strong> Ordering works right away,
              and order confirmations are sent to your login email with a verify link.
            </span>
            <button
              type="button"
              disabled={resendingVerify}
              onClick={() => void handleResendVerification()}
              className="tg-btn tg-btn-secondary h-8 border-amber-400 px-3 text-tg-xs text-amber-950"
            >
              {resendingVerify ? "Sending..." : "Resend link"}
            </button>
          </div>
        </div>
      )}

      {verifyNotice && (
        <div className="mx-auto mt-4 max-w-[1200px] px-4 sm:px-6">
          <div
            role="status"
            className="flex items-center justify-between rounded-tg-md border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-tg-xs font-medium text-emerald-900"
          >
            <span>{verifyNotice}</span>
            <button
              type="button"
              aria-label="Dismiss notice"
              onClick={() => setVerifyNotice(null)}
              className="tg-btn tg-btn-quiet h-7 px-2"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {bannerError && (
        <div className="mx-auto mt-4 max-w-[1200px] px-4 sm:px-6">
          <div
            role="alert"
            className="flex items-center justify-between rounded-tg-md border border-red-200 bg-red-50 px-4 py-2.5 text-tg-sm text-red-900"
          >
            <span>{bannerError}</span>
            <button
              type="button"
              aria-label="Dismiss error"
              onClick={() => setBannerError(null)}
              className="tg-btn tg-btn-quiet h-7 px-2 text-red-900"
            >
              ×
            </button>
          </div>
        </div>
      )}

      <main className="mx-auto max-w-[1200px] px-4 py-4 pb-24 sm:px-6 lg:py-6 lg:pb-6">
        {tab === "chat" && (
          <div className="grid gap-6 lg:grid-cols-[1fr_360px] lg:items-start">
            {/* Chat Column */}
            <section className="tg-card flex h-[calc(100dvh-160px)] min-h-[480px] flex-col overflow-hidden lg:h-[calc(100dvh-112px)]">
              <div className="flex items-center justify-between gap-3 border-b border-tg-border px-4 py-3">
                <div className="min-w-0">
                  <h2 className="text-tg-sm font-semibold text-tg-text">Genie Chat</h2>
                  <p className="truncate text-tg-xs text-tg-text-muted">
                    Same 11 MCP tools · code enforces every guardrail & preview
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    aria-pressed={speakReplies}
                    title="Toggle spoken replies"
                    onClick={() => {
                      setSpeakReplies((prev) => {
                        if (prev) stopSpeaking();
                        return !prev;
                      });
                    }}
                    className={`tg-btn h-8 px-2.5 text-tg-xs ${
                      speakReplies
                        ? "border border-orange-200 bg-orange-50 text-orange-800"
                        : "tg-btn-secondary"
                    }`}
                  >
                    {speakReplies ? "Voice on" : "Voice off"}
                  </button>
                  {messages.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearChat}
                      className="tg-btn tg-btn-secondary h-8 px-3 text-tg-xs"
                    >
                      Clear chat
                    </button>
                  )}
                </div>
              </div>

              <div
                ref={scrollAreaRef}
                onScroll={handleChatScroll}
                className="flex-1 space-y-3 overflow-y-auto p-4"
              >
                {messages.length === 0 && (
                  <div className="mx-auto flex max-w-lg flex-col items-center justify-center gap-4 py-6 text-center">
                    <div className="space-y-1">
                      <p className="text-tg-base font-semibold text-tg-text">
                        {timeSuggestions
                          ? `${/[!?]$/.test(timeSuggestions.greeting) ? timeSuggestions.greeting : `${timeSuggestions.greeting}!`} What would you like to eat?`
                          : "Welcome! What would you like to eat?"}
                      </p>
                      <p className="text-tg-xs text-tg-text-muted">
                        {timeSuggestions
                          ? `${timeSuggestions.label} safe for your profile in ${timeSuggestions.city}, or type your own craving.`
                          : "Pick a prompt below or type your own craving."}
                      </p>
                      {timeSuggestions?.weather_used && timeSuggestions.reason && (
                        <p
                          data-testid="weather-reason"
                          className="text-tg-xs font-medium text-orange-700"
                        >
                          {timeSuggestions.reason}
                        </p>
                      )}
                    </div>

                    {timeSuggestions && timeSuggestions.suggestions.length > 0 && (
                      <div className="grid w-full grid-cols-1 gap-2 sm:grid-cols-3">
                        {timeSuggestions.suggestions.map((s) => (
                          <button
                            key={s.dish_id}
                            type="button"
                            onClick={() => void sendMessage(s.prompt)}
                            className="rounded-tg-md border border-orange-200 bg-orange-50/70 px-3 py-2.5 text-left text-tg-xs transition hover:border-orange-400 hover:bg-orange-50"
                          >
                            <p className="font-semibold text-tg-text">{s.name}</p>
                            <p className="mt-0.5 text-[11px] text-tg-text-secondary">
                              {s.restaurant}
                            </p>
                            <p className="tg-tabular mt-1 text-[11px] font-medium text-orange-800">
                              ₹{s.price} · ~{s.eta_minutes} min
                            </p>
                          </button>
                        ))}
                      </div>
                    )}

                    <div className="grid w-full grid-cols-1 gap-2 sm:grid-cols-2">
                      {STARTER_PROMPTS.map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => void sendMessage(p)}
                          className="rounded-tg-md border border-tg-border bg-stone-50 px-3 py-2.5 text-left text-tg-xs font-medium text-tg-text-secondary transition hover:border-orange-300 hover:bg-orange-50 hover:text-orange-900"
                        >
                          {p}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {messages.map((m, mIdx) => {
                  const isStreamingThis =
                    sending && m.role === "assistant" && mIdx === messages.length - 1;
                  return (
                    <div
                      key={m.id}
                      className={`flex flex-col gap-1.5 ${
                        m.role === "user" ? "items-end" : "items-start"
                      }`}
                    >
                      {m.traces && m.traces.length > 0 && (
                        <div className="flex max-w-[85%] flex-wrap gap-1.5">
                          {m.traces.map((t) => (
                            <details
                              key={t.id}
                              className={`rounded-tg-md border text-[11px] ${
                                t.ok === false
                                  ? "border-red-300 bg-red-50"
                                  : "border-tg-border bg-stone-50/90"
                              }`}
                            >
                              <summary
                                className={`flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-1 font-mono ${
                                  t.ok === false
                                    ? "font-semibold text-red-900"
                                    : "text-tg-text-secondary"
                                }`}
                              >
                                <span
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                    t.ok === undefined
                                      ? "animate-pulse bg-amber-500"
                                      : t.ok
                                        ? "bg-emerald-600"
                                        : "bg-red-600"
                                  }`}
                                  aria-hidden="true"
                                />
                                <ToolIcon name={t.name} />
                                <span>{t.name}</span>
                                {typeof t.duration_ms === "number" && (
                                  <span className="tg-tabular text-[10px] text-tg-text-muted">
                                    {t.duration_ms}ms
                                  </span>
                                )}
                                {t.ok === false && (
                                  <span className="rounded bg-red-200 px-1 py-0.5 text-[9px] font-bold text-red-950">
                                    ERROR
                                  </span>
                                )}
                              </summary>
                              <pre
                                className={`max-h-48 max-w-md overflow-auto border-t p-2 font-mono text-[11px] ${
                                  t.ok === false
                                    ? "border-red-200 bg-red-50 text-red-950"
                                    : "border-tg-border text-tg-text-secondary"
                                }`}
                              >
                                {JSON.stringify(
                                  { input: t.input, output: t.output },
                                  null,
                                  2
                                )}
                              </pre>
                            </details>
                          ))}
                        </div>
                      )}

                      {m.role === "user" ? (
                        <div className="max-w-[75%] whitespace-pre-wrap rounded-tg-md bg-orange-700 px-4 py-3 text-tg-sm leading-relaxed text-white sm:max-w-[640px]">
                          {m.content}
                        </div>
                      ) : (
                        <div
                          aria-live={isStreamingThis ? "polite" : undefined}
                          className="max-w-[75%] whitespace-pre-wrap rounded-tg-md border border-tg-border bg-stone-100 px-4 py-3 text-tg-sm leading-relaxed text-tg-text sm:max-w-[640px]"
                        >
                          {m.content ? (
                            <SafeMarkdown content={m.content} />
                          ) : isStreamingThis ? (
                            <span className="inline-flex items-center gap-2 text-tg-xs text-tg-text-muted">
                              <span
                                className="h-2 w-2 animate-pulse rounded-full bg-orange-600"
                                aria-hidden="true"
                              />
                              {retryStatus ?? "Thinking..."}
                            </span>
                          ) : null}
                          {isStreamingThis && m.content && (
                            <span
                              className="ml-1 inline-block h-2 w-2 animate-pulse rounded-full bg-orange-600 align-middle"
                              aria-label="Streaming response"
                            />
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}

                {activeOrder && (
                  <div
                    data-testid="chat-live-order"
                    className="space-y-2 rounded-tg-md border border-emerald-200 bg-emerald-50 p-3 text-tg-xs text-emerald-950"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold">
                        Live order · {activeOrder.restaurant?.name ?? "Restaurant"} (
                        <span className="tg-tabular">₹{activeOrder.total}</span>)
                      </span>
                      <span className="rounded-full bg-white px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800">
                        {activeOrder.status}
                      </span>
                    </div>
                    <OrderStepper status={activeOrder.status} compact />
                    <p className="text-[11px] text-emerald-900">
                      ETA ~{activeOrder.eta_minutes} min · demo status simulator runs faster than real ETA
                    </p>
                  </div>
                )}
                <div ref={endRef} />
              </div>

              <div className="border-t border-tg-border bg-tg-surface p-3">
                {voiceNote && (
                  <p role="status" className="mb-2 text-tg-xs text-tg-text-muted">
                    {voiceNote}
                  </p>
                )}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    setVoiceNote(null);
                    void sendMessage();
                  }}
                  className="flex items-center gap-2"
                >
                  <input
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    disabled={sending}
                    aria-label="Message Genie"
                    placeholder='Try: "spicy veg under ₹300, no peanuts" or "yes"'
                    className="tg-input flex-1"
                  />
                  <button
                    type="button"
                    onClick={handleToggleMic}
                    disabled={sending}
                    aria-label={listening ? "Stop voice input" : "Start voice input"}
                    aria-pressed={listening}
                    title={listening ? "Listening..." : "Speak your order"}
                    className={`tg-btn h-11 w-11 shrink-0 px-0 ${
                      listening
                        ? "border border-red-400 bg-red-50 text-red-700"
                        : "tg-btn-secondary"
                    }`}
                  >
                    <svg
                      className={`h-4 w-4 ${listening ? "animate-pulse" : ""}`}
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <rect x="9" y="2" width="6" height="12" rx="3" />
                      <path d="M5 10a7 7 0 0 0 14 0" />
                      <path d="M12 19v3" />
                    </svg>
                  </button>
                  <button
                    type="submit"
                    disabled={sending || !input.trim()}
                    className="tg-btn tg-btn-primary h-11 px-5"
                  >
                    {sending ? "..." : "Send"}
                  </button>
                </form>
              </div>
            </section>

            {/* Desktop Sticky Cart & Live Tracker Column */}
            <aside className="hidden space-y-4 lg:sticky lg:top-[84px] lg:block lg:self-start">
              <div className="tg-card p-4">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <h2 className="text-tg-sm font-semibold text-tg-text">Live Cart</h2>
                  {cart && cart.items.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearCart}
                      className="tg-btn tg-btn-quiet h-7 pr-0 pl-2 text-tg-xs"
                    >
                      Clear
                    </button>
                  )}
                </div>
                {renderCartBody()}
              </div>
              {renderLiveOrderCard()}
              <GroupHostPanel
                defaultRestaurantId={cart?.restaurant?.id}
                onCheckedOut={refreshCart}
              />
            </aside>

            {/* Mobile/Tablet Collapsible Bottom Cart Bar & Sheet (<1024px) */}
            <div className="fixed inset-x-0 bottom-0 z-20 border-t border-tg-border bg-tg-surface shadow-[var(--tg-shadow-md)] lg:hidden">
              {mobileCartOpen && (
                <div className="max-h-[60vh] overflow-y-auto border-b border-tg-border px-4 py-4">
                  <div className="mb-3 flex items-center justify-between">
                    <h2 className="text-tg-sm font-semibold text-tg-text">Live Cart</h2>
                    <div className="flex items-center gap-2">
                      {cart && cart.items.length > 0 && (
                        <button
                          type="button"
                          onClick={handleClearCart}
                          className="tg-btn tg-btn-quiet h-7 pr-0 pl-2 text-tg-xs"
                        >
                          Clear
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setMobileCartOpen(false)}
                        className="tg-btn tg-btn-secondary h-7 px-2.5 text-tg-xs"
                      >
                        Hide
                      </button>
                    </div>
                  </div>
                  <div className="space-y-4">
                    {renderCartBody()}
                    {renderLiveOrderCard()}
                  </div>
                </div>
              )}
              <button
                type="button"
                data-testid="mobile-cart-toggle"
                aria-expanded={mobileCartOpen}
                onClick={() => setMobileCartOpen((prev) => !prev)}
                className="flex w-full items-center justify-between px-4 py-3 text-tg-sm font-semibold text-tg-text"
              >
                <span>
                  Cart ({cartItemCount} {cartItemCount === 1 ? "item" : "items"})
                </span>
                <span className="tg-tabular flex items-center gap-2 text-orange-700">
                  ₹{cart?.total ?? 0}
                  <span className="text-tg-xs font-medium text-tg-text-muted">
                    {mobileCartOpen ? "▼" : "▲"}
                  </span>
                </span>
              </button>
            </div>
          </div>
        )}

        {tab === "orders" && (
          <section className="space-y-4">
            <h2 className="text-tg-lg font-semibold text-tg-text">Order History</h2>
            {orders.length === 0 ? (
              <div className="tg-card p-6 text-tg-sm text-tg-text-muted">
                No orders yet. Place one from the Chat tab!
              </div>
            ) : (
              orders.map((o) => (
                <article key={o.order_id} className="tg-card space-y-3 p-4 text-tg-sm">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-0.5">
                      <p className="font-semibold text-tg-text">
                        {o.restaurant?.name ?? "Restaurant"} ·{" "}
                        <span className="tg-tabular">₹{o.total}</span>
                      </p>
                      <p className="text-tg-xs text-tg-text-muted">
                        {new Date(o.placed_at).toLocaleString()} ·{" "}
                        <span className="font-mono">{o.order_id}</span>
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-tg-xs font-semibold ${
                          o.status === "CANCELLED"
                            ? "bg-red-100 text-red-800"
                            : o.status === "DELIVERED"
                              ? "bg-emerald-100 text-emerald-800"
                              : "bg-orange-100 text-orange-800"
                        }`}
                      >
                        {o.status}
                      </span>
                      <button
                        type="button"
                        onClick={async () => {
                          const r = await fetch(`/api/orders/${o.order_id}`);
                          if (r.ok) {
                            setActiveOrder((await r.json()) as TrackedOrder);
                            setTab("chat");
                          }
                        }}
                        className="tg-btn tg-btn-secondary h-8 px-3 text-tg-xs"
                      >
                        Track live
                      </button>
                    </div>
                  </div>
                  <OrderStepper status={o.status} compact />
                  <div className="flex flex-wrap gap-1.5 text-tg-xs">
                    {o.items.map((item) => (
                      <span
                        key={`${o.order_id}-${item.dish_id}`}
                        className={`rounded-tg-sm px-2 py-1 font-medium ${
                          item.still_safe
                            ? "bg-emerald-50 text-emerald-800"
                            : "bg-red-50 text-red-800"
                        }`}
                      >
                        {item.quantity}× {item.name}{" "}
                        <span className="tg-tabular">(₹{item.price})</span>{" "}
                        {item.still_safe ? "· safe" : "· unsafe now"}
                      </span>
                    ))}
                  </div>
                </article>
              ))
            )}
          </section>
        )}

        {tab === "settings" && (
          <div className="grid gap-6 md:grid-cols-2 md:items-start">
            <section className="tg-card space-y-5 p-6">
              <div>
                <h2 className="text-tg-lg font-semibold text-tg-text">
                  Profile & Safety
                </h2>
                <p className="mt-0.5 text-tg-xs text-tg-text-muted">
                  Enforced in code across web chat and remote MCP tools.
                </p>
              </div>
              {profileDraft && (
                <form onSubmit={handleSaveProfile} className="space-y-5 text-tg-sm">
                  {/* Profile group */}
                  <div className="space-y-3">
                    <h3 className="border-b border-tg-border pb-1 text-tg-xs font-semibold uppercase tracking-wide text-tg-text-muted">
                      Profile
                    </h3>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label htmlFor="pref-city" className="mb-1.5 block font-medium text-tg-text-secondary">
                          City
                        </label>
                        <select
                          id="pref-city"
                          value={profileDraft.city}
                          onChange={(e) =>
                            setProfileDraft({ ...profileDraft, city: e.target.value })
                          }
                          className="tg-input"
                        >
                          {CITIES.map((c) => (
                            <option key={c}>{c}</option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label htmlFor="pref-diet" className="mb-1.5 block font-medium text-tg-text-secondary">
                          Diet
                        </label>
                        <select
                          id="pref-diet"
                          value={profileDraft.diet}
                          onChange={(e) =>
                            setProfileDraft({
                              ...profileDraft,
                              diet: e.target.value as Diet,
                            })
                          }
                          className="tg-input"
                        >
                          <option value="veg">veg</option>
                          <option value="jain">jain</option>
                          <option value="eggetarian">eggetarian</option>
                          <option value="nonveg">nonveg</option>
                        </select>
                      </div>
                    </div>
                    <div>
                      <label htmlFor="pref-address" className="mb-1.5 block font-medium text-tg-text-secondary">
                        Delivery address
                      </label>
                      <input
                        id="pref-address"
                        value={profileDraft.address}
                        onChange={(e) =>
                          setProfileDraft({ ...profileDraft, address: e.target.value })
                        }
                        className="tg-input"
                      />
                    </div>
                  </div>

                  {/* Allergens group */}
                  <div className="space-y-2.5">
                    <h3 className="border-b border-tg-border pb-1 text-tg-xs font-semibold uppercase tracking-wide text-tg-text-muted">
                      Allergens
                    </h3>
                    <div className="flex flex-wrap gap-2">
                      {ALLERGEN_OPTIONS.map((a) => {
                        const selected = profileDraft.allergens.includes(a);
                        return (
                          <button
                            key={a}
                            type="button"
                            aria-pressed={selected}
                            onClick={() =>
                              setProfileDraft({
                                ...profileDraft,
                                allergens: toggleAllergen(profileDraft.allergens, a),
                              })
                            }
                            className={`rounded-full border px-3 py-1 text-tg-xs font-medium ${
                              selected
                                ? "border-red-500 bg-red-50 text-red-800"
                                : "border-tg-border-strong bg-white text-tg-text-secondary hover:bg-stone-50"
                            }`}
                          >
                            {a}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Budget group */}
                  <div className="space-y-2.5">
                    <h3 className="border-b border-tg-border pb-1 text-tg-xs font-semibold uppercase tracking-wide text-tg-text-muted">
                      Budget
                    </h3>
                    <div>
                      <label htmlFor="pref-budget" className="mb-1.5 block font-medium text-tg-text-secondary">
                        Default budget (₹)
                      </label>
                      <input
                        id="pref-budget"
                        type="number"
                        min={50}
                        max={50000}
                        value={profileDraft.budget}
                        onChange={(e) =>
                          setProfileDraft({
                            ...profileDraft,
                            budget: Number(e.target.value),
                          })
                        }
                        className="tg-input tg-tabular"
                      />
                    </div>
                  </div>

                  {settingsMsg && (
                    <p
                      role={settingsMsg.ok ? "status" : "alert"}
                      className={`rounded-tg-sm border px-3 py-2 text-tg-xs font-medium ${
                        settingsMsg.ok
                          ? "border-emerald-200 bg-emerald-50 text-emerald-900"
                          : "border-red-200 bg-red-50 text-red-900"
                      }`}
                    >
                      {settingsMsg.text}
                    </p>
                  )}

                  <button type="submit" className="tg-btn tg-btn-primary">
                    Save profile
                  </button>
                </form>
              )}
            </section>

            <section className="tg-card space-y-5 p-6">
              <div>
                <h2 className="text-tg-lg font-semibold text-tg-text">
                  MCP Bearer Tokens
                </h2>
                <p className="mt-0.5 text-tg-xs text-tg-text-muted">
                  Connect Cursor, Claude Desktop, or MCP Inspector to{" "}
                  <code className="rounded bg-stone-100 px-1.5 py-0.5 font-mono text-stone-800">
                    {mcpUrl}
                  </code>
                  .
                </p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  value={tokenLabel}
                  onChange={(e) => setTokenLabel(e.target.value)}
                  aria-label="Token label"
                  placeholder="Token label (e.g. Cursor)"
                  className="tg-input flex-1"
                />
                <button
                  type="button"
                  onClick={handleCreateToken}
                  className="tg-btn tg-btn-primary h-11"
                >
                  Create
                </button>
              </div>

              {newRawToken && (
                <div className="space-y-2 rounded-tg-md border border-amber-300 bg-amber-50 p-3 text-tg-xs">
                  <p className="font-semibold text-amber-950">
                    Copy this token now—it will not be shown again:
                  </p>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 break-all rounded-tg-sm bg-white px-2.5 py-1.5 font-mono text-stone-900">
                      {newRawToken}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyText(newRawToken, "new-tok")}
                      className="tg-btn tg-btn-secondary h-8 px-3 text-tg-xs"
                    >
                      {copiedKey === "new-tok" ? "Copied" : "Copy"}
                    </button>
                  </div>
                </div>
              )}

              <ul className="divide-y divide-stone-100 text-tg-xs">
                {tokens.map((t) => (
                  <li
                    key={t.id}
                    className="flex items-center justify-between gap-3 py-3"
                  >
                    <div>
                      <p className="font-medium text-tg-text">
                        {t.label ?? "Unnamed token"}
                      </p>
                      <p className="text-tg-text-muted">
                        Created {new Date(t.created_at).toLocaleDateString()}
                        {t.revoked_at ? " · Revoked" : ""}
                      </p>
                    </div>
                    {!t.revoked_at && (
                      <button
                        type="button"
                        onClick={() => void handleRevokeToken(t.id)}
                        className="tg-btn tg-btn-danger-outline h-8 px-3 text-tg-xs"
                      >
                        Revoke
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
