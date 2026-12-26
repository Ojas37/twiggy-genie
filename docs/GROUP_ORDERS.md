# Group Orders — Design Doc (`feat/group-orders`)

**Status:** Draft for review — **no code written yet; waiting for `"go"`.**  
**Core invariant:** The existing 8 required MCP tools, confirmation flow, guardrails, and normal (non-group) order path stay unchanged. Only the host can ever preview or place an order.

---

## 1. End-to-End Flow

```mermaid
sequenceDiagram
  actor Host
  actor Friend as Friend (no account)
  participant App as Twiggy API & /g/[token]
  participant DB as Supabase Postgres
  participant Email as Order Email (after())

  Host->>App: POST /api/groups { restaurant_id }
  App->>DB: Insert group_orders (token_hash, 2h TTL)
  App-->>Host: { group_id, share_url: "/g/<raw_token>" } (shown once)

  Friend->>App: GET /g/<raw_token> -> GET /api/groups/join/<token>
  App-->>Friend: Safe group metadata (restaurant name, cuisine, open status, menu w/o description, participants + items) — NO host email/address
  Friend->>App: POST /api/groups/join/<token> { display_name, diet, allergens }
  App->>DB: Atomic cap check (< 10 participants), insert group_participants
  App-->>Friend: Set HttpOnly twiggy_guest cookie (scoped ONLY to this group)

  Friend->>App: POST /api/groups/<groupId>/items { dish_id, quantity }
  App->>DB: Check not locked/expired/revoked, cap <= 40 items, run evaluateDishSafety(dish, rest, FRIEND_POLICY)
  App-->>Friend: Updated group snapshot (or ALLERGEN_BLOCKED / DIET_BLOCKED / RESTAURANT_CLOSED)

  Host->>App: POST /api/groups/<groupId>/lock
  Host->>App: POST /api/groups/<groupId>/checkout
  App->>DB: Copy group_items -> host's carts/cart_items with per-line owner_constraints & owner_name
  Note over Host,DB: Normal preview_order -> confirmation_id -> (>₹2,000 2nd yes) -> place_order
  App->>DB: placeOrder re-checks EVERY line against line.owner_constraints ?? host_profile
  App->>Email: after() sends confirmation with "Group order with N people"
```

---

## 2. Data Model (`src/db/schema.ts` + new migration `drizzle/0004_group_orders.sql`)

### New Tables
1. **`group_orders`**
   - `id` (`uuid`, PK)
   - `host_user_id` (`uuid`, FK → `users.id` ON DELETE CASCADE, indexed)
   - `restaurant_id` (`text`, FK → `restaurants.id`) — single-restaurant rule enforced from creation
   - `token_hash` (`text`, UNIQUE, SHA-256 hex of raw token — **raw token never stored in DB or logs**)
   - `expires_at` (`timestamptz`, NOT NULL — `created_at + 2 hours`)
   - `locked_at` (`timestamptz`, nullable — set by host; blocks all participant adds/edits/removes and joins)
   - `revoked_at` (`timestamptz`, nullable — set by host; immediately invalidates link & guest cookies)
   - `checked_out_order_id` (`uuid`, nullable, FK → `orders.id`) — linked once placed
   - `participant_count_snapshot` (`integer`, nullable) — frozen at checkout for `"Group order with N people"` email
   - `created_at` (`timestamptz`, NOT NULL, default now)

2. **`group_participants`**
   - `id` (`uuid`, PK)
   - `group_id` (`uuid`, FK → `group_orders.id` ON DELETE CASCADE, indexed)
   - `display_name` (`text`, NOT NULL — validated length `1–40`, trimmed, control/CRLF chars stripped)
   - `diet` (`diet` enum, NOT NULL — validated via `normalizeDiet`)
   - `allergens` (`jsonb string[]`, NOT NULL, default `[]` — validated via `parseAllergenList`, same aliases as profile)
   - `session_token_hash` (`text`, UNIQUE — SHA-256 hex of random 256-bit guest cookie secret)
   - `created_at` (`timestamptz`, NOT NULL, default now)

3. **`group_items`**
   - `id` (`uuid`, PK)
   - `group_id` (`uuid`, FK → `group_orders.id` ON DELETE CASCADE, indexed)
   - `participant_id` (`uuid`, FK → `group_participants.id` ON DELETE CASCADE, indexed)
   - `dish_id` (`text`, FK → `dishes.id`)
   - `quantity` (`integer`, NOT NULL, `CHECK (quantity >= 1 AND quantity <= 40)`)
   - `created_at` / `updated_at` (`timestamptz`)
   - **Unique index:** `(group_id, participant_id, dish_id)` — each person has at most one line per dish, while two friends CAN both order the same dish with different constraints!

### Minimal Changes to Existing Tables (Zero Impact on Normal Orders)
4. **`cart_items`** (nullable columns; `null` = normal host order):
   - `owner_constraints` (`jsonb`, nullable): `{ diet: Diet; allergens: string[] } | null`
   - `owner_name` (`text`, nullable): display name snapshot for merged-cart display (untrusted data; escaped in UI/email)
   - `owner_key` (`text`, NOT NULL, default `'host'`): `'host'` for normal lines, `participant_id` for group lines
   - **Important design catch spotted during grounding:** Currently `cart_items` has `uniqueIndex("cart_items_cart_dish_uidx").on(cartId, dishId)`. If a veg host AND a nonveg friend (or peanut-allergic friend A and non-allergic friend B) both add the *same* `dish_id`, that unique index would collide and erase one person's constraints! **Proposed fix:** change the unique index to `(cart_id, dish_id, owner_key)`. Normal orders always use `owner_key = 'host'`, preserving exact existing behavior (`null` `owner_constraints` → host profile).
5. **`carts`**:
   - `group_order_id` (`uuid`, nullable, FK → `group_orders.id` ON DELETE SET NULL) — tracks which group was checked out into this cart so checkout twice is idempotent and `placeOrder` records `orders.group_participant_count` cleanly.
6. **`orders`**:
   - `group_participant_count` (`integer`, nullable) — when `>= 1`, `src/lib/email.ts` adds `"Group order with N people"` to text and HTML order emails.

**Why separate `group_items` instead of only columns on `cart_items`?**
- Guests never write into the host's live `carts` table; the host's active normal cart stays untouched until the host explicitly clicks **Checkout**.
- Locking, revoking, 2-hour expiry, and the 10-participant / 40-item caps stay cleanly isolated in `group_*` tables.

---

## 3. Security & Privacy Rules

- **Share link token:** `randomBytes(24).toString("base64url")` (**192 bits** entropy, ≥ 128-bit rule). Only SHA-256 `token_hash` is stored in Postgres; raw token is never logged or returned in list endpoints after creation.
- **Guest session cookie (`twiggy_guest`):** Random 256-bit secret, SHA-256 hashed in `group_participants.session_token_hash`, set `HttpOnly`, `SameSite=Lax`, `Secure` in prod, **`Path=/api/groups`** (plus checked server-side on every group route!).
  - It is a **completely different cookie name and table** from `twiggy_session` and `api_tokens`. Therefore a guest cookie can **never** authenticate `/api/cart`, `/api/orders`, `/api/chat`, `/api/profile`, `/api/tokens`, `/api/suggestions`, or `/mcp` (all return `401`).
  - Scoped strictly to `participant.groupId === route groupId` — a guest cookie for group A returns `403`/`404` on group B.
- **Display name hygiene:** Strip CRLF/control chars (`[\r\n\x00-\x1F\x7F]`), require `1–40` chars, allow printable letters/numbers/spaces/basic punctuation (`' . -`). Always render as React text (never `dangerouslySetInnerHTML`), escape in email via `escapeHtml(stripCrlf(...))`. Never interpolated into LLM system prompts as instructions (only plain JSON data if Genie summarizes a cart).
- **Privacy boundary:** Guest endpoints return **only** `{ group_id, restaurant (no description), status, expires_at, participants (display_name, diet, allergens — no cookies/hashes), items, per_person_subtotals, group_total, my_participant_id }`. Host's `email`, `address`, `lat`/`lng`, `profile`, `orders`, and other groups are **never** returned to guests.
- **Guardrails on every write:**
  - `POST/PATCH /api/groups/[id]/items` runs `evaluateDishSafety(dish, rest, { diet: participant.diet, profileAllergens: participant.allergens })` — same function, same aliases, same error codes (`ALLERGEN_BLOCKED`, `DIET_BLOCKED`, `RESTAURANT_CLOSED`).
  - On `placeOrder()`, **every** `cart_items` row is re-checked against `item.ownerConstraints ?? hostProfile`. A veg host does **not** block a nonveg friend's chicken line at checkout, while a line violating its **owner's** constraints is still blocked at place time.
- **Origin / CSRF:** Every mutating route (`POST`, `PATCH`, `DELETE`) enforces `isAllowedOrigin(req)` (`403` on hostile Origin).
- **Caps & expiry:** Enforced atomically **inside DB transactions** with `SELECT ... FOR UPDATE` on the `group_orders` row so 20 parallel adds/joins can never pass the 10-participant cap, the 40-item cap, or mutate a locked/expired/revoked group.
- **Rate limits (`src/lib/rate-limit.ts`):**
  - Create group (`POST /api/groups`): `20 / hr` per IP + `10 / hr` per host user.
  - Join group (`POST /api/groups/join/[token]`): `30 / hr` per IP + `40 / hr` per group.
  - Add/update item (`POST/PATCH/DELETE /api/groups/[id]/items`): `120 / min` per IP + `180 / min` per group.
  - *(Note: `src/lib/rate-limit.ts` is per-instance in-memory; the hard caps of 10 participants, 40 items, 2 h expiry, lock, and revoke are enforced atomically in Postgres and cannot be bypassed across Vercel instances.)*

---

## 4. API List & UI Pages

### API Routes (`/api/groups/...`)
| Method & Path | Auth | Purpose |
|---|---|---|
| `POST /api/groups` | Host session | Create group for one open restaurant; returns `{ group_id, share_url, expires_at }` (raw token returned once) |
| `GET /api/groups` | Host session | List host's active/recent groups (no raw token, no hashes) |
| `GET /api/groups/[id]` | Host session **or** matching guest cookie | Poll merged group snapshot (items grouped by person, per-person subtotals, group total, `is_host`, `my_participant_id`) |
| `POST /api/groups/[id]/lock` | Host session only | Set `locked_at = now()` (idempotent) |
| `POST /api/groups/[id]/revoke` | Host session only | Set `revoked_at = now()` (immediately blocks link & guest cookies) |
| `DELETE /api/groups/[id]/items/[itemId]` | Host (any item) **or** guest (**own item only**) | Remove an item while unlocked |
| `POST /api/groups/[id]/checkout` | Host session only | Copies group items into host cart with `owner_constraints` & `owner_name` (idempotent if already copied; auto-locks if unlocked); returns cart snapshot so normal preview/confirm flow takes over |
| `GET /api/groups/join/[token]` | Public (valid, unexpired, unrevoked token) | Metadata + safe menu (no `description`, no host info) for join page |
| `POST /api/groups/join/[token]` | Public (valid token) | Join with `{ display_name, diet, allergens }`; sets `twiggy_guest` HttpOnly cookie |
| `POST /api/groups/[id]/items` | Matching guest cookie | Add dish to **own** items (runs participant's guardrails, enforces 40-item cap) |
| `PATCH /api/groups/[id]/items/[itemId]` | Matching guest cookie (**own item only**) | Update quantity (`0` deletes) while unlocked |

### Pages & UI
- **`/g/[token]`** (`src/app/g/[token]/page.tsx` + client component): Mobile-first guest page using the exact same design tokens (`tg-*`, brand orange `#c2410c`, stone palette). Join form → live menu with `allowed` / `blocked_reasons` badges → own items stepper → merged group summary → status banner when locked/expired/revoked/checked out.
- **Host UI** (`src/components/GenieApp.tsx`): `"Start a group order"` button in the cart panel (opens compact modal/drawer to pick restaurant if cart is empty, or pre-selects current cart's restaurant) → share link with **Copy**, participant list, merged cart grouped by person, **Lock**, **Revoke**, and **Checkout** (hands off straight to the existing `preview_order` → confirmation → `₹2,000` 2nd-yes → `place_order` flow).
- **MCP/Genie hook:** **Skipped** per your recommendation (*"If unsure, skip"*), keeping the 8 required tools and 3 extras completely untouched.

---

## 5. Key Trade-offs & Answers to Your 5 Questions

1. **Why does each cart line carry its owner's constraints, and what stops a friend from bypassing them?**  
   In a mixed-diet group (e.g., veg host + nonveg friend), running `placeOrder`'s re-check against the host's profile would either wrongly reject the friend's chicken or tempt someone to skip guardrails for group orders. Storing nullable `owner_constraints` directly on `cart_items` lets `placeOrder` re-verify *every* line against its actual owner—never skipping a check. Guests cannot bypass them because: (a) constraints are saved server-side at join with no guest edit endpoint, (b) every add/edit runs `evaluateDishSafety()` server-side inside the DB transaction, and (c) only the host can check out and guests can never call `/api/cart`, `/api/orders`, or `/mcp`.

2. **What can a guest-link holder do, and what can they never reach?**  
   A guest can view that single group's restaurant menu (no description), join once with their display name + diet + allergens, add/update/remove **their own** items while unlocked, and view the merged group items and subtotals. They can **never** see the host's email, address, lat/lng, profile, past orders, or other groups; can **never** touch another person's items; can **never** lock, revoke, preview, or place an order; and their `twiggy_guest` cookie cannot authenticate `/api/cart`, `/api/orders`, `/api/chat`, `/api/tokens`, `/api/suggestions`, or `/mcp`.

3. **What happens if the host's profile changes between preview and place?**  
   - **Host-owned lines** (`owner_constraints IS NULL`) are re-checked against the host's *current* profile at `placeOrder` time (e.g., adding a peanut allergy blocks a host peanut dish even if previewed earlier).
   - **Friend-owned lines** (`owner_constraints IS NOT NULL`) continue to be re-checked against that *friend's* saved constraints (changing the host's diet from nonveg to veg does not invalidate a friend's chicken line).
   - **Host address change:** `previewOrder` hashes `address` into `cart_hash`, so changing the delivery address invalidates the old `confirmation_id` and forces a fresh preview.

4. **Why short polling (every 3 s) instead of SSE for group updates on Vercel serverless?**  
   On Vercel Hobby serverless, each SSE connection holds a running function invocation open for up to `maxDuration` (`60 s`), exhausting concurrency and DB connections quickly when up to 11 people (host + 10 guests) watch one group simultaneously. **3 s short polling** on `GET /api/groups/[id]` (paused when `document.hidden`) is stateless, reconnect-free, finishes in `< 200 ms` on `dub1 ↔ eu-west-1`, works reliably across multiple Vercel instances with zero Redis/pub-sub, and stays well within our "within a few seconds" target. *(Live order tracking keeps its existing SSE route unchanged.)*

5. **How do you stop someone from guessing or farming links?**  
   Tokens are **192 bits** of cryptographic randomness (`crypto.randomBytes(24)`), stored only as SHA-256 hashes (so even a DB dump reveals zero working links), expire after **2 hours**, can be **revoked** instantly by the host, and link creation/joining are rate-limited by IP and by group. Unknown, expired, and revoked tokens all return clean `404`/`410` responses without leaking group existence or host info.

---

## 6. Test Plan (Before Merge)

- **Unit + DB integration (`tests/group-orders.test.ts` + `scripts/test-group-orders.ts`):**
  - Peanut-allergic friend blocked on peanut dish (`ALLERGEN_BLOCKED`); veg friend blocked on chicken (`DIET_BLOCKED`); nonveg friend allowed chicken while host is veg; checkout does not let veg host block friend's chicken line, AND still blocks a line violating its *owner's* constraints at `placeOrder` time.
  - Security: guest cookie rejected (`401`) on `/api/cart`, `/api/orders`, `/api/chat`, `/mcp`, and `403`/`404` on other groups; expired/revoked/locked links; 11th participant rejected; 41st item rejected; zero host address/email leak; hostile Origin returns `403`; XSS/CRLF display name escaped in UI & email.
  - Concurrency: 20 parallel adds never exceed cap or corrupt totals; checkout twice yields one consistent cart; `₹2,000` second-confirmation applies to merged group total.
  - Regression: `scripts/judge-sim.ts` (`60/60`), `scripts/ui-e2e.ts`, `scripts/test-s2.ts`, full unit tests all green; normal `place_order` latency measured before/after.
- **Playwright E2E (headed, 3 contexts: host, friend A veg, friend B peanut-allergic nonveg):** start group → both join → allowed & blocked adds → live polling updates → lock → checkout → preview → confirm → 1 order + 1 email (`"Group order with 2 people"`) → `DELIVERED`.

---

**Ready when you are — reply `"go"` (or tell me any design tweaks you want) and I'll start Step 1 (schema + migration).**
