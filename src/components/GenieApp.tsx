"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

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
}

interface CartSnapshot {
  restaurant: { id: string; name: string; city: string; cuisine: string } | null;
  items: CartItem[];
  total: number;
  eta_minutes: number;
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
  const endRef = useRef<HTMLDivElement | null>(null);
  const msgSeqRef = useRef(0);

  // Cart & live order tracking
  const [cart, setCart] = useState<CartSnapshot | null>(null);
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [hvConfirmStep, setHvConfirmStep] = useState(false);
  const [placingOrder, setPlacingOrder] = useState(false);
  const [activeOrder, setActiveOrder] = useState<TrackedOrder | null>(null);
  const [orders, setOrders] = useState<OrderHistoryEntry[]>([]);

  // Settings / tokens
  const [profileDraft, setProfileDraft] = useState<Profile | null>(null);
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);
  const [tokens, setTokens] = useState<ApiTokenMeta[]>([]);
  const [tokenLabel, setTokenLabel] = useState("");
  const [newRawToken, setNewRawToken] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [verifyNotice, setVerifyNotice] = useState<string | null>(null);
  const [resendingVerify, setResendingVerify] = useState(false);

  const mcpUrl = origin ? `${origin}/mcp` : "/mcp";

  const copyText = (text: string, key: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1500);
  };

  const refreshCart = useCallback(async () => {
    const res = await fetch("/api/cart", { cache: "no-store" });
    if (res.ok) {
      setCart((await res.json()) as CartSnapshot);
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
      await Promise.all([refreshCart(), refreshChat(), refreshOrders(), refreshTokens()]);
    } finally {
      setLoadingAuth(false);
    }
  }, [refreshCart, refreshChat, refreshOrders, refreshTokens]);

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
        await Promise.all([refreshCart(), refreshChat(), refreshOrders(), refreshTokens()]);
      } finally {
        if (active) setLoadingAuth(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [refreshCart, refreshChat, refreshOrders, refreshTokens]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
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
        setVerifyNotice(getErrorText(data, "Could not resend verification email."));
        return;
      }
      setVerifyNotice("Verification email sent! Check your inbox and spam folder.");
    } finally {
      setResendingVerify(false);
    }
  };

  const sendMessage = async (textToSend?: string) => {
    const message = (textToSend ?? input).trim();
    if (!message || sending) return;

    setBannerError(null);
    setRetryStatus(null);
    setInput("");
    setSending(true);
    setPreview(null);
    setHvConfirmStep(false);

    msgSeqRef.current += 1;
    const seq = msgSeqRef.current;
    const userMsg: ChatMessage = {
      id: `u-${seq}`,
      role: "user",
      content: message,
    };
    const assistantId = `a-${seq}`;
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: "assistant",
      content: "",
      traces: [],
    };
    setMessages((prev) => [...prev, userMsg, assistantMsg]);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, chat_id: chatId ?? undefined }),
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        const errMsg = getErrorText(data, "Failed to reach Genie.");
        setBannerError(errMsg);
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, content: errMsg } : m))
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
            cart?: CartSnapshot;
            order?: { order_id: string };
            message?: string;
            chat_id?: string;
          };

          if (ev.type === "status" && ev.message) {
            setRetryStatus(ev.message);
          } else if (ev.type === "replace" && typeof ev.text === "string") {
            const replacement = ev.text;
            setRetryStatus(null);
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId ? { ...m, content: replacement } : m
              )
            );
          } else if (ev.type === "text" && ev.delta) {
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
                          ? { ...t, output: ev.output, ok: ev.ok }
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
  };

  const handleClearChat = async () => {
    await fetch("/api/chats", { method: "DELETE" });
    setMessages([]);
    setChatId(null);
    setPreview(null);
    setHvConfirmStep(false);
  };

  const handlePreviewFromCart = async () => {
    setBannerError(null);
    const res = await fetch("/api/cart/preview", { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setBannerError(getErrorText(data, "Cannot preview order."));
      return;
    }
    setPreview(data as PreviewData);
    setHvConfirmStep(false);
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
      setSettingsMsg(getErrorText(data, "Failed to update profile."));
      return;
    }
    setProfile(data.profile as Profile);
    setProfileDraft(data.profile as Profile);
    setSettingsMsg("Profile saved.");
    void refreshCart();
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

  if (loadingAuth) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-stone-50 text-sm text-stone-500">
        Loading Twiggy Genie...
      </main>
    );
  }

  if (!user) {
    return (
      <main className="mx-auto flex min-h-screen max-w-4xl flex-col justify-center gap-8 px-4 py-12 md:flex-row md:items-center">
        <section className="flex-1 space-y-4">
          <span className="inline-block rounded-full bg-orange-100 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-orange-700">
            Twiggy Genie
          </span>
          <h1 className="text-3xl font-bold tracking-tight text-stone-900 md:text-4xl">
            Order food in plain language—safely.
          </h1>
          <p className="text-stone-600">
            The AI suggests and the code decides. Zero allergen or diet violations,
            no order without preview and confirmation, and full remote MCP support.
          </p>
          <div className="rounded-xl border border-stone-200 bg-white p-4 text-xs text-stone-700 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-stone-900">Remote MCP URL</span>
              <button
                type="button"
                onClick={() => copyText(mcpUrl, "mcp-landing")}
                className="rounded border border-stone-300 px-2 py-0.5 text-xs hover:bg-stone-100"
              >
                {copiedKey === "mcp-landing" ? "Copied" : "Copy"}
              </button>
            </div>
            <code className="block break-all rounded bg-stone-100 px-2 py-1.5 text-[11px]">
              {mcpUrl}
            </code>
            <p className="text-stone-500">
              Demo logins (password <code>twiggy-demo-123</code>, no real email):
            </p>
            <div className="flex flex-wrap gap-1.5">
              {["veg@demo.test", "jain@demo.test", "nonveg@demo.test"].map((em) => (
                <button
                  key={em}
                  type="button"
                  onClick={() => {
                    setAuthMode("login");
                    setEmail(em);
                    setPassword("twiggy-demo-123");
                  }}
                  className="rounded-md bg-stone-100 px-2 py-1 text-[11px] font-medium hover:bg-orange-50 hover:text-orange-700"
                >
                  {em}
                </button>
              ))}
            </div>
          </div>
        </section>

        <section className="w-full max-w-md rounded-2xl border border-stone-200 bg-white p-6 shadow-sm">
          <div className="mb-5 flex rounded-lg bg-stone-100 p-1 text-sm font-medium">
            <button
              type="button"
              onClick={() => setAuthMode("login")}
              className={`flex-1 rounded-md py-1.5 ${
                authMode === "login"
                  ? "bg-white text-stone-900 shadow-sm"
                  : "text-stone-600"
              }`}
            >
              Log in
            </button>
            <button
              type="button"
              onClick={() => setAuthMode("signup")}
              className={`flex-1 rounded-md py-1.5 ${
                authMode === "signup"
                  ? "bg-white text-stone-900 shadow-sm"
                  : "text-stone-600"
              }`}
            >
              Sign up
            </button>
          </div>

          <form onSubmit={handleAuthSubmit} className="space-y-3 text-sm">
            <div>
              <label className="mb-1 block font-medium text-stone-700">Email</label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-lg border border-stone-300 px-3 py-2 focus:border-orange-500 focus:outline-none"
                placeholder="you@example.com"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-stone-700">Password</label>
              <input
                type="password"
                required
                minLength={authMode === "signup" ? 8 : 1}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-lg border border-stone-300 px-3 py-2 focus:border-orange-500 focus:outline-none"
                placeholder={authMode === "signup" ? "Min 8 characters" : "Password"}
              />
            </div>

            {authMode === "signup" && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="mb-1 block font-medium text-stone-700">City</label>
                    <select
                      value={signupCity}
                      onChange={(e) => setSignupCity(e.target.value)}
                      className="w-full rounded-lg border border-stone-300 px-2.5 py-2"
                    >
                      {CITIES.map((c) => (
                        <option key={c}>{c}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block font-medium text-stone-700">Diet</label>
                    <select
                      value={signupDiet}
                      onChange={(e) => setSignupDiet(e.target.value as Diet)}
                      className="w-full rounded-lg border border-stone-300 px-2.5 py-2"
                    >
                      <option value="veg">veg</option>
                      <option value="jain">jain</option>
                      <option value="eggetarian">eggetarian</option>
                      <option value="nonveg">nonveg</option>
                    </select>
                  </div>
                </div>
                <div>
                  <label className="mb-1 block font-medium text-stone-700">
                    Allergens to block
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {ALLERGEN_OPTIONS.map((a) => (
                      <button
                        key={a}
                        type="button"
                        onClick={() =>
                          setSignupAllergens((prev) => toggleAllergen(prev, a))
                        }
                        className={`rounded-full border px-2.5 py-1 text-xs ${
                          signupAllergens.includes(a)
                            ? "border-red-500 bg-red-50 text-red-700"
                            : "border-stone-300 text-stone-600"
                        }`}
                      >
                        {a}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <label className="mb-1 block font-medium text-stone-700">
                    Default budget (₹)
                  </label>
                  <input
                    type="number"
                    min={50}
                    max={50000}
                    value={signupBudget}
                    onChange={(e) => setSignupBudget(Number(e.target.value))}
                    className="w-full rounded-lg border border-stone-300 px-3 py-2"
                  />
                </div>
              </>
            )}

            {authError && (
              <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
                {authError}
              </p>
            )}

            <button
              type="submit"
              disabled={authBusy}
              className="w-full rounded-lg bg-orange-600 py-2.5 font-semibold text-white hover:bg-orange-700 disabled:opacity-60"
            >
              {authBusy
                ? "Please wait..."
                : authMode === "login"
                  ? "Log in"
                  : "Create account"}
            </button>
          </form>
        </section>
      </main>
    );
  }

  return (
    <div className="min-h-screen bg-stone-50 text-stone-900">
      <header className="sticky top-0 z-10 border-b border-stone-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            <span className="text-lg font-bold text-orange-600">Twiggy Genie</span>
            {profile && (
              <div className="hidden flex-wrap items-center gap-1.5 text-xs sm:flex">
                <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 font-medium text-emerald-700">
                  {profile.diet}
                </span>
                <span className="rounded-full bg-stone-100 px-2.5 py-0.5 text-stone-700">
                  {profile.city}
                </span>
                {profile.allergens.map((a) => (
                  <span
                    key={a}
                    className="rounded-full bg-red-50 px-2.5 py-0.5 font-medium text-red-700"
                  >
                    no {a}
                  </span>
                ))}
              </div>
            )}
          </div>
          <nav className="flex items-center gap-1 text-sm">
            {(["chat", "orders", "settings"] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTab(t)}
                className={`rounded-lg px-3 py-1.5 capitalize ${
                  tab === t
                    ? "bg-orange-50 font-semibold text-orange-700"
                    : "text-stone-600 hover:bg-stone-100"
                }`}
              >
                {t}
              </button>
            ))}
            <button
              type="button"
              onClick={handleLogout}
              className="ml-2 rounded-lg border border-stone-200 px-3 py-1.5 text-stone-600 hover:bg-stone-100"
            >
              Log out
            </button>
          </nav>
        </div>
      </header>

      {user.email && !user.email_verified && !user.email.endsWith(".test") && (
        <div className="mx-auto mt-3 max-w-6xl px-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900">
            <span>
              <strong>Email not verified yet ({user.email}).</strong> Ordering works right away, and
              we still send order confirmations to your login email with a verify link. Check your inbox (or spam).
            </span>
            <button
              type="button"
              disabled={resendingVerify}
              onClick={() => void handleResendVerification()}
              className="rounded border border-amber-400 bg-white px-2.5 py-1 font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
            >
              {resendingVerify ? "Sending..." : "Resend link"}
            </button>
          </div>
        </div>
      )}

      {verifyNotice && (
        <div className="mx-auto mt-3 max-w-6xl px-4">
          <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-xs text-emerald-800">
            <span>{verifyNotice}</span>
            <button
              type="button"
              onClick={() => setVerifyNotice(null)}
              className="ml-4 font-semibold"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {bannerError && (
        <div className="mx-auto mt-3 max-w-6xl px-4">
          <div className="flex items-center justify-between rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800">
            <span>{bannerError}</span>
            <button
              type="button"
              onClick={() => setBannerError(null)}
              className="ml-4 font-semibold"
            >
              ×
            </button>
          </div>
        </div>
      )}

      <main className="mx-auto max-w-6xl px-4 py-5">
        {tab === "chat" && (
          <div className="grid gap-5 lg:grid-cols-[1fr_360px]">
            {/* Chat Column */}
            <section className="flex h-[calc(100vh-140px)] min-h-[520px] flex-col overflow-hidden rounded-2xl border border-stone-200 bg-white">
              <div className="flex items-center justify-between border-b border-stone-100 px-4 py-3">
                <div>
                  <h2 className="text-sm font-semibold">Genie Chat</h2>
                  <p className="text-xs text-stone-500">
                    Same 11 MCP tools · code enforces every guardrail & preview
                  </p>
                </div>
                {messages.length > 0 && (
                  <button
                    type="button"
                    onClick={handleClearChat}
                    className="rounded border border-stone-200 px-2.5 py-1 text-xs text-stone-600 hover:bg-stone-100"
                  >
                    Clear chat
                  </button>
                )}
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto p-4">
                {messages.length === 0 && (
                  <div className="space-y-3 py-8 text-center">
                    <p className="text-sm font-medium text-stone-700">
                      Tell Genie what you feel like eating.
                    </p>
                    <div className="flex flex-wrap justify-center gap-2">
                      {STARTER_PROMPTS.map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => void sendMessage(p)}
                          className="rounded-full border border-stone-200 bg-stone-50 px-3 py-1.5 text-xs text-stone-700 hover:border-orange-300 hover:bg-orange-50"
                        >
                          {p}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {messages.map((m) => (
                  <div
                    key={m.id}
                    className={`flex flex-col gap-1.5 ${
                      m.role === "user" ? "items-end" : "items-start"
                    }`}
                  >
                    {m.traces && m.traces.length > 0 && (
                      <div className="flex max-w-[90%] flex-wrap gap-1.5">
                        {m.traces.map((t) => (
                          <details
                            key={t.id}
                            className={`rounded-lg border text-[11px] ${
                              t.ok === false
                                ? "border-red-300 bg-red-50"
                                : "border-stone-200 bg-stone-50"
                            }`}
                          >
                            <summary
                              className={`flex cursor-pointer items-center gap-1.5 px-2.5 py-1 font-mono ${
                                t.ok === false
                                  ? "font-semibold text-red-800"
                                  : "text-stone-700"
                              }`}
                            >
                              <span
                                className={`h-1.5 w-1.5 rounded-full ${
                                  t.ok === undefined
                                    ? "bg-amber-400"
                                    : t.ok
                                      ? "bg-emerald-500"
                                      : "bg-red-600"
                                }`}
                              />
                              {t.name}
                              {t.ok === false && (
                                <span className="rounded bg-red-200 px-1 py-0.5 text-[9px] font-bold text-red-900">
                                  ERROR
                                </span>
                              )}
                            </summary>
                            <pre
                              className={`max-h-48 max-w-md overflow-auto border-t p-2 text-[10px] ${
                                t.ok === false
                                  ? "border-red-200 bg-red-50 text-red-900"
                                  : "border-stone-200 text-stone-600"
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
                    <div
                      className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
                        m.role === "user"
                          ? "bg-orange-600 text-white"
                          : "bg-stone-100 text-stone-900"
                      }`}
                    >
                      {m.content ||
                        (sending && m.id === messages[messages.length - 1]?.id
                          ? retryStatus ?? "Thinking..."
                          : "")}
                    </div>
                  </div>
                ))}
                {activeOrder && (
                  <div
                    data-testid="chat-live-order"
                    className="rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs text-emerald-900"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold">
                        Live order · {activeOrder.restaurant?.name ?? "Restaurant"} (₹
                        {activeOrder.total})
                      </span>
                      <span className="rounded-full bg-white px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                        {activeOrder.status}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] text-emerald-800">
                      ETA ~{activeOrder.eta_minutes} min ·{" "}
                      {activeOrder.timeline
                        .filter((s) => s.reached)
                        .map((s) => s.status)
                        .join(" → ")}
                    </p>
                  </div>
                )}
                <div ref={endRef} />
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void sendMessage();
                }}
                className="flex gap-2 border-t border-stone-100 p-3"
              >
                <input
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  disabled={sending}
                  placeholder='Try: "spicy veg under ₹300, no peanuts" or "yes"'
                  className="flex-1 rounded-xl border border-stone-300 px-3.5 py-2.5 text-sm focus:border-orange-500 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={sending || !input.trim()}
                  className="rounded-xl bg-orange-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-orange-700 disabled:opacity-50"
                >
                  {sending ? "..." : "Send"}
                </button>
              </form>
            </section>

            {/* Cart & Live Tracker Column */}
            <aside className="space-y-4">
              <div className="rounded-2xl border border-stone-200 bg-white p-4">
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="text-sm font-semibold">Live Cart</h2>
                  {cart && cart.items.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearCart}
                      className="text-xs text-stone-500 hover:text-red-600"
                    >
                      Clear
                    </button>
                  )}
                </div>

                {!cart || cart.items.length === 0 ? (
                  <p className="text-xs text-stone-500">Your cart is empty.</p>
                ) : (
                  <div className="space-y-3">
                    {cart.restaurant && (
                      <div className="text-xs">
                        <p className="font-semibold text-stone-900">
                          {cart.restaurant.name}
                        </p>
                        <p className="text-stone-500">
                          {cart.restaurant.cuisine} · ETA ~{cart.eta_minutes} min
                        </p>
                      </div>
                    )}

                    <ul className="divide-y divide-stone-100 text-xs">
                      {cart.items.map((item) => (
                        <li
                          key={item.dish_id}
                          data-dish-id={item.dish_id}
                          data-quantity={item.quantity}
                          className="space-y-1 py-2"
                        >
                          <div className="flex justify-between gap-2">
                            <span className="font-medium text-stone-800">
                              {item.quantity}× {item.name}
                            </span>
                            <span className="font-semibold">₹{item.line_total}</span>
                          </div>
                          <div className="flex flex-wrap gap-1 text-[10px]">
                            <span className="rounded bg-stone-100 px-1.5 py-0.5 font-mono text-stone-600">
                              {item.dish_id}
                            </span>
                            <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-700">
                              {item.veg_type}
                            </span>
                            {item.jain_friendly && (
                              <span className="rounded bg-green-50 px-1.5 py-0.5 text-green-700">
                                jain
                              </span>
                            )}
                            <span className="rounded bg-orange-50 px-1.5 py-0.5 text-orange-700">
                              spice {item.spice_level}/5
                            </span>
                          </div>
                        </li>
                      ))}
                    </ul>

                    {cart.warnings.map((w, idx) => (
                      <p
                        key={idx}
                        className="rounded-lg bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800"
                      >
                        {w}
                      </p>
                    ))}

                    <div className="flex items-center justify-between border-t border-stone-100 pt-2 text-sm font-semibold">
                      <span>Total</span>
                      <span>₹{cart.total}</span>
                    </div>

                    {!preview ? (
                      <button
                        type="button"
                        onClick={handlePreviewFromCart}
                        className="w-full rounded-lg border border-orange-600 py-2 text-xs font-semibold text-orange-700 hover:bg-orange-50"
                      >
                        Preview Order
                      </button>
                    ) : (
                      <div className="space-y-2 rounded-lg border border-orange-200 bg-orange-50 p-3 text-xs">
                        <p className="font-semibold text-orange-900">
                          Ready to place: ₹{preview.total} · ~{preview.eta_minutes} min
                        </p>
                        <p className="text-orange-800">{preview.address}</p>
                        {preview.high_value && (
                          <p className="font-medium text-red-700">
                            Above ₹2,000 — requires double confirmation.
                          </p>
                        )}
                        <div className="flex gap-2">
                          <button
                            type="button"
                            disabled={placingOrder}
                            onClick={handlePlaceFromPreview}
                            className="flex-1 rounded-md bg-orange-600 py-1.5 font-semibold text-white hover:bg-orange-700 disabled:opacity-60"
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
                            className="rounded-md border border-stone-300 bg-white px-2.5 py-1.5 text-stone-700"
                          >
                            Back
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {activeOrder && (
                <div className="rounded-2xl border border-stone-200 bg-white p-4 text-xs space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-sm font-semibold">Live Order</h2>
                    <span className="rounded-full bg-orange-100 px-2.5 py-0.5 text-[11px] font-semibold text-orange-700">
                      {activeOrder.status}
                    </span>
                  </div>
                  <p className="text-stone-600">
                    {activeOrder.restaurant?.name} · ₹{activeOrder.total} · ETA{" "}
                    {activeOrder.eta_minutes} min
                  </p>
                  <ol className="space-y-1.5">
                    {activeOrder.timeline.map((step) => (
                      <li
                        key={step.status}
                        className={`flex items-center gap-2 ${
                          step.reached
                            ? "font-medium text-stone-900"
                            : "text-stone-400"
                        }`}
                      >
                        <span
                          className={`h-2 w-2 rounded-full ${
                            step.status === "CANCELLED"
                              ? "bg-red-500"
                              : step.reached
                                ? "bg-emerald-500"
                                : "bg-stone-200"
                          }`}
                        />
                        {step.status}
                      </li>
                    ))}
                  </ol>
                  {activeOrder.can_cancel && (
                    <button
                      type="button"
                      onClick={() => void handleCancelOrder(activeOrder.order_id)}
                      className="w-full rounded-lg border border-red-300 py-1.5 font-medium text-red-700 hover:bg-red-50"
                    >
                      Cancel order
                    </button>
                  )}
                </div>
              )}
            </aside>
          </div>
        )}

        {tab === "orders" && (
          <section className="space-y-3">
            <h2 className="text-lg font-semibold">Order History</h2>
            {orders.length === 0 ? (
              <p className="rounded-xl border border-stone-200 bg-white p-6 text-sm text-stone-500">
                No orders yet. Place one from the Chat tab!
              </p>
            ) : (
              orders.map((o) => (
                <div
                  key={o.order_id}
                  className="rounded-xl border border-stone-200 bg-white p-4 text-sm space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="font-semibold">
                        {o.restaurant?.name ?? "Restaurant"} · ₹{o.total}
                      </p>
                      <p className="text-xs text-stone-500">
                        {new Date(o.placed_at).toLocaleString()} · {o.order_id}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="rounded-full bg-stone-100 px-2.5 py-0.5 text-xs font-medium">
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
                        className="rounded border border-stone-300 px-2.5 py-1 text-xs hover:bg-stone-100"
                      >
                        Track live
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-xs">
                    {o.items.map((item) => (
                      <span
                        key={`${o.order_id}-${item.dish_id}`}
                        className={`rounded-md px-2 py-0.5 ${
                          item.still_safe
                            ? "bg-emerald-50 text-emerald-700"
                            : "bg-red-50 text-red-700"
                        }`}
                      >
                        {item.quantity}× {item.name} (₹{item.price}){" "}
                        {item.still_safe ? "· safe" : "· unsafe now"}
                      </span>
                    ))}
                  </div>
                </div>
              ))
            )}
          </section>
        )}

        {tab === "settings" && (
          <div className="grid gap-5 md:grid-cols-2">
            <section className="rounded-2xl border border-stone-200 bg-white p-5">
              <h2 className="mb-4 text-base font-semibold">Profile & Safety</h2>
              {profileDraft && (
                <form onSubmit={handleSaveProfile} className="space-y-3 text-sm">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="mb-1 block font-medium text-stone-700">
                        City
                      </label>
                      <select
                        value={profileDraft.city}
                        onChange={(e) =>
                          setProfileDraft({ ...profileDraft, city: e.target.value })
                        }
                        className="w-full rounded-lg border border-stone-300 px-2.5 py-2"
                      >
                        {CITIES.map((c) => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block font-medium text-stone-700">
                        Diet
                      </label>
                      <select
                        value={profileDraft.diet}
                        onChange={(e) =>
                          setProfileDraft({
                            ...profileDraft,
                            diet: e.target.value as Diet,
                          })
                        }
                        className="w-full rounded-lg border border-stone-300 px-2.5 py-2"
                      >
                        <option value="veg">veg</option>
                        <option value="jain">jain</option>
                        <option value="eggetarian">eggetarian</option>
                        <option value="nonveg">nonveg</option>
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className="mb-1 block font-medium text-stone-700">
                      Delivery address
                    </label>
                    <input
                      value={profileDraft.address}
                      onChange={(e) =>
                        setProfileDraft({ ...profileDraft, address: e.target.value })
                      }
                      className="w-full rounded-lg border border-stone-300 px-3 py-2"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-medium text-stone-700">
                      Default budget (₹)
                    </label>
                    <input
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
                      className="w-full rounded-lg border border-stone-300 px-3 py-2"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block font-medium text-stone-700">
                      Blocked allergens
                    </label>
                    <div className="flex flex-wrap gap-1.5">
                      {ALLERGEN_OPTIONS.map((a) => (
                        <button
                          key={a}
                          type="button"
                          onClick={() =>
                            setProfileDraft({
                              ...profileDraft,
                              allergens: toggleAllergen(profileDraft.allergens, a),
                            })
                          }
                          className={`rounded-full border px-2.5 py-1 text-xs ${
                            profileDraft.allergens.includes(a)
                              ? "border-red-500 bg-red-50 text-red-700"
                              : "border-stone-300 text-stone-600"
                          }`}
                        >
                          {a}
                        </button>
                      ))}
                    </div>
                  </div>
                  {settingsMsg && (
                    <p className="text-xs font-medium text-emerald-700">
                      {settingsMsg}
                    </p>
                  )}
                  <button
                    type="submit"
                    className="rounded-lg bg-orange-600 px-4 py-2 font-semibold text-white hover:bg-orange-700"
                  >
                    Save profile
                  </button>
                </form>
              )}
            </section>

            <section className="space-y-4 rounded-2xl border border-stone-200 bg-white p-5">
              <div>
                <h2 className="text-base font-semibold">MCP Bearer Tokens</h2>
                <p className="text-xs text-stone-500">
                  Connect Cursor, Claude Desktop, or MCP Inspector to{" "}
                  <code className="rounded bg-stone-100 px-1">{mcpUrl}</code>.
                </p>
              </div>
              <div className="flex gap-2">
                <input
                  value={tokenLabel}
                  onChange={(e) => setTokenLabel(e.target.value)}
                  placeholder="Token label (e.g. Cursor)"
                  className="flex-1 rounded-lg border border-stone-300 px-3 py-1.5 text-sm"
                />
                <button
                  type="button"
                  onClick={handleCreateToken}
                  className="rounded-lg bg-stone-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-stone-700"
                >
                  Create
                </button>
              </div>

              {newRawToken && (
                <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs space-y-1.5">
                  <p className="font-semibold text-amber-900">
                    Copy this token now—it will not be shown again:
                  </p>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 break-all rounded bg-white px-2 py-1">
                      {newRawToken}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyText(newRawToken, "new-tok")}
                      className="rounded border border-amber-400 bg-white px-2 py-1"
                    >
                      {copiedKey === "new-tok" ? "Copied" : "Copy"}
                    </button>
                  </div>
                </div>
              )}

              <ul className="divide-y divide-stone-100 text-xs">
                {tokens.map((t) => (
                  <li
                    key={t.id}
                    className="flex items-center justify-between gap-2 py-2"
                  >
                    <div>
                      <p className="font-medium text-stone-800">
                        {t.label ?? "Unnamed token"}
                      </p>
                      <p className="text-stone-500">
                        Created {new Date(t.created_at).toLocaleDateString()}
                        {t.revoked_at ? " · Revoked" : ""}
                      </p>
                    </div>
                    {!t.revoked_at && (
                      <button
                        type="button"
                        onClick={() => void handleRevokeToken(t.id)}
                        className="rounded border border-red-200 px-2 py-1 text-red-700 hover:bg-red-50"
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
