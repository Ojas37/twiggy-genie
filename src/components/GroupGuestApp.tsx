"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
const ALLERGEN_OPTIONS = [
  "dairy",
  "egg",
  "gluten",
  "peanut",
  "shellfish",
  "soy",
  "tree_nut",
] as const;

interface GroupInspect {
  group_id: string;
  status: "OPEN" | "LOCKED" | "EXPIRED" | "REVOKED" | "ORDERED";
  version: number;
  expires_at: string;
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    rating: number;
    open_hours: string;
    is_open: boolean;
  };
  participant_count: number;
  max_participants: number;
  participants: Array<{
    id: string;
    display_name: string;
    diet: string;
  }>;
}

interface GroupItemRow {
  id: string;
  dish_id: string;
  name: string;
  price: number;
  quantity: number;
  line_total: number;
  owner_key: string;
  can_edit: boolean;
  can_remove: boolean;
}

interface GroupSnapshot {
  group_id: string;
  status: "OPEN" | "LOCKED" | "EXPIRED" | "REVOKED" | "ORDERED";
  version: number;
  expires_at: string;
  is_host: boolean;
  my_owner_key: string;
  max_participants: number;
  max_items: number;
  total_items_qty: number;
  group_total: number;
  high_value: boolean;
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    rating: number;
    open_hours: string;
    is_open: boolean;
  };
  participants: Array<{
    owner_key: string;
    participant_id: string | null;
    display_name: string;
    is_host: boolean;
    is_me: boolean;
    diet: string;
    allergens?: string[];
    items: GroupItemRow[];
    subtotal: number;
  }>;
  menu: Array<{
    id: string;
    name: string;
    price: number;
    veg_type: string;
    jain_friendly: boolean;
    spice_level: number;
    allergens: string[];
    allowed: boolean;
    blocked_reasons: Array<{ code: string; reason: string }>;
  }>;
}

export default function GroupGuestApp() {
  const [token, setToken] = useState<string>("");
  const [inspect, setInspect] = useState<GroupInspect | null>(null);
  const [snapshot, setSnapshot] = useState<GroupSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  const [displayName, setDisplayName] = useState("");
  const [diet, setDiet] = useState<(typeof DIETS)[number]>("veg");
  const [allergens, setAllergens] = useState<string[]>([]);
  const [joining, setJoining] = useState(false);
  const [busyDishId, setBusyDishId] = useState<string | null>(null);
  const [showBlocked, setShowBlocked] = useState(true);

  const versionRef = useRef<number>(0);

  const fetchSnapshot = useCallback(async (groupId: string, since?: number) => {
    const qs = new URLSearchParams({ as: "guest" });
    if (since !== undefined) qs.set("since", String(since));
    const res = await fetch(`/api/groups/${encodeURIComponent(groupId)}?${qs.toString()}`, {
      cache: "no-store",
    });
    if (res.status === 304) return "unchanged" as const;
    if (res.status === 401 || res.status === 403) return "unjoined" as const;
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as {
        error?: { reason?: string } | string;
      } | null;
      const reason =
        typeof data?.error === "string"
          ? data.error
          : (data?.error?.reason ?? "Could not load group order.");
      setError(reason);
      return "error" as const;
    }
    const data = (await res.json()) as GroupSnapshot;
    versionRef.current = data.version;
    setSnapshot(data);
    setError(null);
    return "updated" as const;
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // Read secret token ONLY from URL fragment (#<token>) so it is never sent in GET requests.
      const rawHash = window.location.hash.replace(/^#/, "").trim();
      if (!rawHash) {
        if (!cancelled) {
          setError("This group invite link is missing its token.");
          setLoading(false);
        }
        return;
      }
      if (!cancelled) setToken(rawHash);

      try {
        const res = await fetch("/api/groups/inspect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: rawHash }),
        });
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok) {
          setError(data?.error?.reason ?? "This group order link is invalid or expired.");
          setLoading(false);
          return;
        }
        const info = data as GroupInspect;
        setInspect(info);
        await fetchSnapshot(info.group_id);
      } catch {
        if (!cancelled) setError("Could not reach the server. Please refresh.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [fetchSnapshot]);

  // 3 s conditional polling (?since=<version>), paused when tab is hidden.
  useEffect(() => {
    const groupId = snapshot?.group_id;
    if (!groupId) return;
    if (snapshot.status === "REVOKED" || snapshot.status === "EXPIRED" || snapshot.status === "ORDERED") {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void fetchSnapshot(groupId, versionRef.current);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [snapshot?.group_id, snapshot?.status, fetchSnapshot]);

  const toggleAllergen = (a: string) => {
    setAllergens((prev) =>
      prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]
    );
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setActionMsg(null);
    if (!displayName.trim()) {
      setError("Please enter your display name.");
      return;
    }
    setJoining(true);
    try {
      const res = await fetch("/api/groups/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token,
          display_name: displayName.trim(),
          diet,
          allergens,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(data?.error?.reason ?? "Could not join group order.");
        return;
      }
      await fetchSnapshot(data.group_id);
    } catch {
      setError("Network error while joining group.");
    } finally {
      setJoining(false);
    }
  };

  const handleAdd = async (dishId: string) => {
    if (!snapshot) return;
    setActionMsg(null);
    setBusyDishId(dishId);
    try {
      const res = await fetch(`/api/groups/${encodeURIComponent(snapshot.group_id)}/items?as=guest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dish_id: dishId, quantity: 1 }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const code = data?.error?.code ? `${data.error.code}: ` : "";
        setActionMsg(`${code}${data?.error?.reason ?? "Could not add item."}`);
        return;
      }
      const next = data as GroupSnapshot;
      versionRef.current = next.version;
      setSnapshot(next);
    } catch {
      setActionMsg("Network error while adding item.");
    } finally {
      setBusyDishId(null);
    }
  };

  const handleQty = async (itemId: string, nextQty: number) => {
    if (!snapshot) return;
    setActionMsg(null);
    try {
      const res = await fetch(
        `/api/groups/${encodeURIComponent(snapshot.group_id)}/items/${encodeURIComponent(itemId)}?as=guest`,
        {
          method: nextQty === 0 ? "DELETE" : "PATCH",
          headers: { "Content-Type": "application/json" },
          body: nextQty === 0 ? undefined : JSON.stringify({ quantity: nextQty }),
        }
      );
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setActionMsg(data?.error?.reason ?? "Could not update item.");
        return;
      }
      const next = data as GroupSnapshot;
      versionRef.current = next.version;
      setSnapshot(next);
    } catch {
      setActionMsg("Network error while updating item.");
    }
  };

  return (
    <div className="min-h-screen bg-tg-canvas text-tg-text">
      <header className="sticky top-0 z-20 border-b border-tg-border bg-tg-surface">
        <div className="mx-auto flex max-w-[1000px] items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="min-w-0">
            <span className="text-tg-lg font-bold tracking-tight text-orange-700">
              Twiggy Genie
            </span>
            <span className="ml-2 text-tg-xs text-tg-text-muted">Group Order</span>
          </div>
          {snapshot && (
            <span className="rounded-full bg-stone-100 px-2.5 py-0.5 text-tg-xs font-medium text-stone-700">
              {snapshot.status}
            </span>
          )}
        </div>
      </header>

      <main className="mx-auto max-w-[1000px] space-y-4 px-4 py-6 sm:px-6">
        {loading && (
          <div className="tg-card p-6 text-center text-tg-sm text-tg-text-muted">
            Loading group order...
          </div>
        )}

        {!loading && error && !snapshot && (
          <div className="tg-card border-red-200 bg-red-50 p-6 text-tg-sm text-red-900">
            {error}
          </div>
        )}

        {/* Join Form (guest without cookie for this group) */}
        {!loading && inspect && !snapshot && (
          <div className="grid gap-4 md:grid-cols-2">
            <section className="tg-card space-y-3 p-6">
              <p className="text-tg-xs font-semibold uppercase tracking-wide text-orange-700">
                You are invited
              </p>
              <h1 className="text-tg-xl font-bold text-tg-text">
                {inspect.restaurant.name}
              </h1>
              <p className="text-tg-sm text-tg-text-secondary">
                {inspect.restaurant.cuisine} · {inspect.restaurant.city} ·{" "}
                {inspect.participant_count}/{inspect.max_participants} friends joined
              </p>
              {inspect.participants.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {inspect.participants.map((p) => (
                    <span
                      key={p.id}
                      className="rounded-full bg-stone-100 px-2.5 py-0.5 text-tg-xs text-stone-700"
                    >
                      {p.display_name} · {p.diet}
                    </span>
                  ))}
                </div>
              )}
              <p className="text-tg-xs text-tg-text-muted">
                No account needed. Only the host checks out and sees delivery details.
              </p>
            </section>

            <section className="tg-card p-6">
              {inspect.status !== "OPEN" ? (
                <div className="rounded-tg-md border border-amber-200 bg-amber-50 p-4 text-tg-sm text-amber-900">
                  This group order is currently <strong>{inspect.status}</strong> and cannot accept new participants.
                </div>
              ) : (
                <form onSubmit={handleJoin} className="space-y-4">
                  <h2 className="text-tg-base font-semibold text-tg-text">
                    Join with your food safety profile
                  </h2>
                  <label className="block space-y-1 text-tg-xs font-medium text-tg-text-secondary">
                    Display name
                    <input
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      maxLength={64}
                      required
                      placeholder="e.g. Aarav"
                      className="tg-input w-full"
                    />
                  </label>
                  <label className="block space-y-1 text-tg-xs font-medium text-tg-text-secondary">
                    Diet
                    <select
                      value={diet}
                      onChange={(e) => setDiet(e.target.value as (typeof DIETS)[number])}
                      className="tg-input w-full"
                    >
                      {DIETS.map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="space-y-1.5">
                    <span className="block text-tg-xs font-medium text-tg-text-secondary">
                      Blocked allergens (private to you & the host)
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {ALLERGEN_OPTIONS.map((a) => {
                        const active = allergens.includes(a);
                        return (
                          <button
                            key={a}
                            type="button"
                            onClick={() => toggleAllergen(a)}
                            aria-pressed={active}
                            className={`rounded-full border px-3 py-1 text-tg-xs font-medium ${
                              active
                                ? "border-red-300 bg-red-50 text-red-800"
                                : "border-tg-border bg-white text-tg-text-secondary"
                            }`}
                          >
                            {a}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  {error && (
                    <p role="alert" className="text-tg-xs font-medium text-red-700">
                      {error}
                    </p>
                  )}
                  <button
                    type="submit"
                    disabled={joining}
                    className="tg-btn tg-btn-primary w-full"
                  >
                    {joining ? "Joining..." : "Join group order"}
                  </button>
                </form>
              )}
            </section>
          </div>
        )}

        {/* Joined Group View */}
        {!loading && snapshot && (
          <div className="grid gap-4 lg:grid-cols-[1fr_340px]">
            <section className="tg-card space-y-4 p-4 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-tg-border pb-3">
                <div>
                  <h1 className="text-tg-lg font-bold text-tg-text">
                    {snapshot.restaurant.name}
                  </h1>
                  <p className="text-tg-xs text-tg-text-muted">
                    {snapshot.restaurant.cuisine} · {snapshot.restaurant.city} ·{" "}
                    {snapshot.total_items_qty}/{snapshot.max_items} items
                  </p>
                </div>
                <label className="flex items-center gap-1.5 text-tg-xs text-tg-text-secondary">
                  <input
                    type="checkbox"
                    checked={showBlocked}
                    onChange={(e) => setShowBlocked(e.target.checked)}
                  />
                  Show blocked dishes
                </label>
              </div>

              {snapshot.status !== "OPEN" && (
                <div className="rounded-tg-md border border-amber-200 bg-amber-50 px-3 py-2 text-tg-xs text-amber-900">
                  This group order is <strong>{snapshot.status}</strong>. Editing is paused.
                </div>
              )}

              {actionMsg && (
                <div
                  role="alert"
                  className="rounded-tg-md border border-red-200 bg-red-50 px-3 py-2 text-tg-xs text-red-900"
                >
                  {actionMsg}
                </div>
              )}

              <div className="space-y-2">
                {snapshot.menu
                  .filter((d) => showBlocked || d.allowed)
                  .map((d) => (
                    <div
                      key={d.id}
                      className={`flex flex-wrap items-center justify-between gap-3 rounded-tg-md border p-3 ${
                        d.allowed
                          ? "border-tg-border bg-white"
                          : "border-red-100 bg-red-50/40"
                      }`}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-tg-sm font-medium text-tg-text">
                            {d.name}
                          </span>
                          <span className="text-tg-xs font-semibold text-tg-text tg-tabular">
                            ₹{d.price}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          <span className="rounded-full bg-stone-100 px-2 py-0.5 text-stone-700">
                            {d.id}
                          </span>
                          <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-emerald-800">
                            {d.veg_type}
                          </span>
                          {d.jain_friendly && (
                            <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-emerald-800">
                              jain
                            </span>
                          )}
                          <span className="rounded-full bg-orange-50 px-2 py-0.5 text-orange-800">
                            spice {d.spice_level}/5
                          </span>
                        </div>
                        {!d.allowed && d.blocked_reasons.length > 0 && (
                          <p className="text-[11px] font-medium text-red-700">
                            {d.blocked_reasons[0].code}: {d.blocked_reasons[0].reason}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={
                          snapshot.status !== "OPEN" ||
                          !d.allowed ||
                          busyDishId === d.id
                        }
                        onClick={() => void handleAdd(d.id)}
                        className="tg-btn tg-btn-primary h-9 px-3 text-tg-xs"
                      >
                        {busyDishId === d.id ? "..." : d.allowed ? "Add" : "Blocked"}
                      </button>
                    </div>
                  ))}
              </div>
            </section>

            <aside className="tg-card h-fit space-y-4 p-4 lg:sticky lg:top-[76px]">
              <h2 className="text-tg-sm font-semibold text-tg-text">
                Merged group cart
              </h2>
              <div className="space-y-3">
                {snapshot.participants.map((p) => (
                  <div
                    key={p.owner_key}
                    className="space-y-1.5 rounded-tg-md border border-tg-border p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-tg-xs font-semibold text-tg-text">
                          {p.display_name}
                          {p.is_me ? " (you)" : ""}
                        </span>
                        <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-800">
                          {p.diet}
                        </span>
                        {p.is_me && p.allergens && p.allergens.length > 0 && (
                          <span className="rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-medium text-red-800">
                            no {p.allergens.join(", ")}
                          </span>
                        )}
                      </div>
                      <span className="text-tg-xs font-semibold text-tg-text tg-tabular">
                        ₹{p.subtotal}
                      </span>
                    </div>
                    {p.items.length === 0 ? (
                      <p className="text-[11px] text-tg-text-muted">No items yet</p>
                    ) : (
                      <ul className="space-y-1">
                        {p.items.map((item) => (
                          <li
                            key={item.id}
                            className="flex items-center justify-between gap-2 text-tg-xs"
                          >
                            <span className="min-w-0 truncate text-tg-text-secondary">
                              {item.quantity}× {item.name}
                            </span>
                            <div className="flex shrink-0 items-center gap-1">
                              {item.can_edit && (
                                <>
                                  <button
                                    type="button"
                                    aria-label={`Decrease ${item.name}`}
                                    onClick={() =>
                                      void handleQty(item.id, item.quantity - 1)
                                    }
                                    className="tg-btn tg-btn-secondary h-6 w-6 px-0 text-[11px]"
                                  >
                                    −
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={`Increase ${item.name}`}
                                    onClick={() =>
                                      void handleQty(item.id, item.quantity + 1)
                                    }
                                    className="tg-btn tg-btn-secondary h-6 w-6 px-0 text-[11px]"
                                  >
                                    +
                                  </button>
                                </>
                              )}
                              <span className="ml-1 font-medium text-tg-text tg-tabular">
                                ₹{item.line_total}
                              </span>
                            </div>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
              <div className="border-t border-tg-border pt-3">
                <div className="flex items-center justify-between text-tg-sm font-bold text-tg-text">
                  <span>Group total</span>
                  <span className="tg-tabular">₹{snapshot.group_total}</span>
                </div>
                <p className="mt-1 text-[11px] text-tg-text-muted">
                  Updates live every 3 s. Only the host can place the order.
                </p>
              </div>
            </aside>
          </div>
        )}
      </main>
    </div>
  );
}
