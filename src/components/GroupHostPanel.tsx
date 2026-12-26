"use client";

import { useCallback, useEffect, useRef, useState } from "react";

interface RestaurantOption {
  id: string;
  name: string;
  cuisine: string;
  rating: number;
  price_band: number;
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
  total_items_qty: number;
  max_items: number;
  max_participants: number;
  group_total: number;
  high_value: boolean;
  restaurant: {
    id: string;
    name: string;
    cuisine: string;
    city: string;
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
    allowed: boolean;
    blocked_reasons: Array<{ code: string; reason: string }>;
  }>;
}

export default function GroupHostPanel({
  defaultRestaurantId,
  onCheckedOut,
}: {
  defaultRestaurantId?: string;
  onCheckedOut: () => Promise<void>;
}) {
  const [openPicker, setOpenPicker] = useState(false);
  const [restaurants, setRestaurants] = useState<RestaurantOption[]>([]);
  const [selectedRestId, setSelectedRestId] = useState(defaultRestaurantId ?? "");
  const [group, setGroup] = useState<GroupSnapshot | null>(null);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showHostMenu, setShowHostMenu] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmReplaceCart, setConfirmReplaceCart] = useState(false);
  const versionRef = useRef(0);

  const pollGroup = useCallback(async (groupId: string, since?: number) => {
    const qs = since !== undefined ? `?since=${since}` : "";
    const res = await fetch(`/api/groups/${encodeURIComponent(groupId)}${qs}`, {
      cache: "no-store",
    });
    if (res.status === 304) return;
    if (!res.ok) return;
    const data = (await res.json()) as GroupSnapshot;
    versionRef.current = data.version;
    setGroup(data);
  }, []);

  // Load most recent active group on mount so refresh preserves the host's group view.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await fetch("/api/groups", { cache: "no-store" });
      if (!res.ok || cancelled) return;
      const data = (await res.json()) as {
        groups: Array<{ group_id: string; status: string }>;
      };
      const active = data.groups.find(
        (g) => g.status === "OPEN" || g.status === "LOCKED"
      );
      if (active && !cancelled) {
        await pollGroup(active.group_id);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pollGroup]);

  // 3 s conditional polling paused when tab is hidden.
  useEffect(() => {
    const groupId = group?.group_id;
    if (!groupId) return;
    if (group.status === "REVOKED" || group.status === "EXPIRED" || group.status === "ORDERED") {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void pollGroup(groupId, versionRef.current);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [group?.group_id, group?.status, pollGroup]);

  const handleOpenPicker = async () => {
    setMsg(null);
    setOpenPicker(true);
    const res = await fetch("/api/groups/restaurants", { cache: "no-store" });
    if (res.ok) {
      const data = (await res.json()) as { restaurants: RestaurantOption[] };
      setRestaurants(data.restaurants);
      if (!selectedRestId) {
        setSelectedRestId(defaultRestaurantId || data.restaurants[0]?.id || "");
      }
    }
  };

  const handleCreate = async () => {
    if (!selectedRestId) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ restaurant_id: selectedRestId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setMsg(data?.error?.reason ?? "Could not start group order.");
        return;
      }
      setShareUrl(`${window.location.origin}${data.share_url}`);
      setOpenPicker(false);
      await pollGroup(data.group_id);
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    if (!shareUrl) return;
    await navigator.clipboard.writeText(shareUrl).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const handleAction = async (
    path: string,
    method: "POST" | "DELETE" = "POST",
    body?: unknown
  ) => {
    if (!group) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(`/api/groups/${encodeURIComponent(group.group_id)}${path}`, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setMsg(data?.error?.reason ?? "Action failed.");
        return;
      }
      await pollGroup(group.group_id);
    } finally {
      setBusy(false);
    }
  };

  const handleHostAdd = async (dishId: string) => {
    if (!group) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(`/api/groups/${encodeURIComponent(group.group_id)}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dish_id: dishId, quantity: 1 }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setMsg(`${data?.error?.code ?? "ERROR"}: ${data?.error?.reason ?? "Could not add."}`);
        return;
      }
      const next = data as GroupSnapshot;
      versionRef.current = next.version;
      setGroup(next);
    } finally {
      setBusy(false);
    }
  };

  const handleCheckout = async (replaceCart = false) => {
    if (!group) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(
        `/api/groups/${encodeURIComponent(group.group_id)}/checkout`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ replace_cart: replaceCart }),
        }
      );
      const data = await res.json().catch(() => null);
      if (res.status === 409 && data?.error?.code === "CART_NOT_EMPTY") {
        setConfirmReplaceCart(true);
        setMsg(data.error.reason);
        return;
      }
      if (!res.ok) {
        setMsg(data?.error?.reason ?? "Checkout failed.");
        return;
      }
      setConfirmReplaceCart(false);
      await Promise.all([pollGroup(group.group_id), onCheckedOut()]);
      setMsg("Group items copied to your Live Cart! Tap Preview Order above to finish.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="tg-card space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-tg-sm font-semibold text-tg-text">Group Order</h2>
        {!group && !openPicker && (
          <button
            type="button"
            onClick={() => void handleOpenPicker()}
            className="tg-btn tg-btn-secondary h-8 px-3 text-tg-xs"
          >
            Start a group order
          </button>
        )}
      </div>

      {msg && (
        <p role="status" className="rounded-tg-sm bg-stone-50 px-2.5 py-2 text-[11px] text-tg-text-secondary">
          {msg}
        </p>
      )}

      {openPicker && !group && (
        <div className="space-y-2">
          <select
            value={selectedRestId}
            onChange={(e) => setSelectedRestId(e.target.value)}
            className="tg-input w-full text-tg-xs"
          >
            {restaurants.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} ({r.cuisine})
              </option>
            ))}
          </select>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy || !selectedRestId}
              onClick={() => void handleCreate()}
              className="tg-btn tg-btn-primary h-8 flex-1 text-tg-xs"
            >
              {busy ? "Creating..." : "Create link"}
            </button>
            <button
              type="button"
              onClick={() => setOpenPicker(false)}
              className="tg-btn tg-btn-secondary h-8 px-3 text-tg-xs"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {group && (
        <div className="space-y-3 text-tg-xs">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="font-semibold text-tg-text">{group.restaurant.name}</p>
              <p className="text-[11px] text-tg-text-muted">
                {group.status} · {group.participants.length - 1}/{group.max_participants} friends ·{" "}
                {group.total_items_qty}/{group.max_items} items
              </p>
            </div>
            <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[10px] font-medium text-stone-700">
              {group.status}
            </span>
          </div>

          {shareUrl && (
            <div className="space-y-1.5 rounded-tg-sm border border-orange-200 bg-orange-50 p-2.5">
              <p className="text-[11px] font-medium text-orange-900">
                Share link (shown once — copy now):
              </p>
              <div className="flex gap-1.5">
                <input
                  readOnly
                  value={shareUrl}
                  aria-label="Group share link"
                  className="tg-input h-8 flex-1 bg-white font-mono text-[11px]"
                />
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="tg-btn tg-btn-secondary h-8 px-2.5 text-[11px]"
                >
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          )}

          <div className="space-y-2">
            {group.participants.map((p) => (
              <div key={p.owner_key} className="rounded-tg-sm border border-tg-border p-2.5 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="font-semibold text-tg-text">{p.display_name}</span>
                    <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] text-emerald-800">
                      {p.diet}
                    </span>
                    {p.allergens && p.allergens.length > 0 && (
                      <span className="rounded bg-red-50 px-1.5 py-0.5 text-[10px] text-red-800">
                        no {p.allergens.join(", ")}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="tg-tabular font-semibold">₹{p.subtotal}</span>
                    {!p.is_host && p.participant_id && group.status !== "ORDERED" && group.status !== "REVOKED" && (
                      <button
                        type="button"
                        onClick={() =>
                          void handleAction(`/participants/${p.participant_id}`, "DELETE")
                        }
                        className="text-[10px] font-medium text-red-700 hover:underline"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
                {p.items.map((item) => (
                  <div key={item.id} className="flex items-center justify-between gap-2 text-[11px] text-tg-text-secondary">
                    <span className="truncate">
                      {item.quantity}× {item.name}
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="tg-tabular">₹{item.line_total}</span>
                      {group.status === "OPEN" && (
                        <button
                          type="button"
                          onClick={() => void handleAction(`/items/${item.id}`, "DELETE")}
                          className="text-red-700 hover:underline"
                        >
                          ×
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between border-t border-tg-border pt-2 font-semibold text-tg-text">
            <span>Group total</span>
            <span className="tg-tabular">₹{group.group_total}</span>
          </div>

          {group.status === "OPEN" && (
            <div className="space-y-2">
              <button
                type="button"
                onClick={() => setShowHostMenu((v) => !v)}
                className="tg-btn tg-btn-secondary h-8 w-full text-tg-xs"
              >
                {showHostMenu ? "Hide my menu picks" : "Add my own items"}
              </button>
              {showHostMenu && (
                <div className="max-h-40 space-y-1 overflow-y-auto rounded-tg-sm border border-tg-border p-2">
                  {group.menu
                    .filter((d) => d.allowed)
                    .map((d) => (
                      <div key={d.id} className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="truncate">{d.name} (₹{d.price})</span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleHostAdd(d.id)}
                          className="tg-btn tg-btn-secondary h-6 px-2 text-[10px]"
                        >
                          Add
                        </button>
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}

          {confirmReplaceCart ? (
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleCheckout(true)}
                className="tg-btn tg-btn-primary h-8 flex-1 text-tg-xs"
              >
                Replace cart & checkout
              </button>
              <button
                type="button"
                onClick={() => setConfirmReplaceCart(false)}
                className="tg-btn tg-btn-secondary h-8 px-2.5 text-tg-xs"
              >
                Cancel
              </button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {(group.status === "OPEN" || group.status === "LOCKED") && (
                <>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleCheckout(false)}
                    className="tg-btn tg-btn-primary h-8 flex-1 text-tg-xs"
                  >
                    Checkout
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void handleAction(group.status === "OPEN" ? "/lock" : "/unlock")
                    }
                    className="tg-btn tg-btn-secondary h-8 px-2.5 text-tg-xs"
                  >
                    {group.status === "OPEN" ? "Lock" : "Unlock"}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleAction("/revoke")}
                    className="tg-btn tg-btn-secondary h-8 px-2.5 text-tg-xs text-red-700"
                  >
                    Revoke
                  </button>
                </>
              )}
              {(group.status === "REVOKED" || group.status === "EXPIRED" || group.status === "ORDERED") && (
                <button
                  type="button"
                  onClick={() => {
                    setGroup(null);
                    setShareUrl(null);
                  }}
                  className="tg-btn tg-btn-secondary h-8 w-full text-tg-xs"
                >
                  Start another group order
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
