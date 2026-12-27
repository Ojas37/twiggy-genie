# Twiggy Genie — Architecture

Core rule: **the AI suggests and the code decides.** Both external MCP assistants and Twiggy's own web chat call the same deterministic commerce services and guardrail policy module.

## System Diagram

```mermaid
flowchart TD
  EXT["Claude / Cursor / MCP Inspector"] -->|"Bearer token"| MCP["/mcp (Stateless Streamable HTTP)"]
  WEB["Browser (Genie UI)"] -->|"HttpOnly session cookie"| CHAT["/api/chat (Groq + Vercel AI SDK)"]
  WEB -->|"HttpOnly session cookie"| REST["/api/cart, /api/orders, /api/orders/:id/events (SSE)"]
  WEB -->|"HttpOnly session cookie"| AUTH["/api/auth/*, /api/profile, /api/tokens"]
  HARNESS["Eval / Judge Harness"] -->|"POST /api/eval/token"| EVAL["Eval User Provisioner"]

  MCP --> SVC["Commerce Services (src/lib/commerce.ts)"]
  CHAT --> GATE["Approval Gate (src/lib/approval.ts)"]
  GATE --> SVC
  REST --> SVC
  SVC --> GUARD["Guardrail Policy (src/lib/guardrails.ts)"]
  SVC --> DB["Supabase Postgres (Drizzle ORM)"]
  SVC --> OUTBOX["email_outbox (same DB transaction)"]
  OUTBOX --> SMTP["Nodemailer (Gmail SMTP)"]
```

## Key Layers

- **Guardrails (`src/lib/guardrails.ts`):** Single policy module invoked across search, menu, add-to-cart, update/swap, preview, place, and order history (`still_safe`). Handles diet (`veg`, `jain`, `eggetarian`, `nonveg`), union-only allergen merging (missing allergen field = unsafe; `egg` allergy blocks `veg_type: "egg"` and `egg` allergens), closed restaurants (`is_open: false` always refused; optional IST overnight `open_hours`), budget hard caps, ₹2,000 high-value threshold, and `sanitizeRestaurantForModel()` stripping untrusted `description` fields.
- **Commerce Math & Lifecycle (`src/lib/commerce-math.ts`):** Haversine distance ETA (`longest prep_minutes + round(km × 3)`), fee-free totals (`price × quantity`), timestamp-derived order lifecycle (`PLACED → ACCEPTED 30s → PREPARING 1m → OUT_FOR_DELIVERY 3m → DELIVERED 5m`, scaled by `SIM_SPEED`; `CANCELLED` terminal), order-independent SHA-256 `cart_hash`, and 5-minute confirmation expiry.
- **Commerce Services (`src/lib/commerce.ts`):** Single transactional DB layer enforcing `userId` isolation on every query. `placeOrder` runs in one DB transaction: idempotent replay check before expiry/hash checks, high-value gate before consuming the confirmation, conditional `used_at IS NULL` claim, order + items insert, `email_outbox` insert, and cart reset.
- **MCP Server (`src/lib/mcp-server.ts`, `src/app/mcp/route.ts`):** Official `@modelcontextprotocol/sdk` using `WebStandardStreamableHTTPServerTransport` in stateless mode (`sessionIdGenerator: undefined`, `enableJsonResponse: true`). Exposes the exact 8 required tools plus 3 optional extra tools.
- **Genie Approval Gate (`src/lib/approval.ts`):** Unlocks `place_order` only when the user's next message explicitly approves the exact `confirmation_id` from `preview_order`—and requires a second explicit approval when the total exceeds ₹2,000.

## Data Model (16 Tables)

| Table | Purpose / Key Fields |
|---|---|
| `users` | `id`, `email` (nullable for eval), `password_hash`, `email_verified`, `is_eval`, `expires_at` |
| `profiles` | `user_id`, `city`, `address`, `lat`, `lng`, `diet`, `allergens`, `budget` |
| `api_tokens` | `id`, `user_id`, `label`, `token_hash` (unique SHA-256), `expires_at`, `revoked_at` |
| `restaurants` | Dataset IDs (`R001`–`R120`), `city`, `cuisine`, `description` (never returned to LLMs), `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band` |
| `dishes` | Dataset IDs (`D0001`–`D3000`), `restaurant_id`, `name`, `veg_type`, `jain_friendly`, `spice_level` (0–5), `allergens`, `price`, `prep_minutes`, `rating` |
| `carts` | `user_id` (unique), `restaurant_id`, `group_order_id`, `session_allergens`, `max_total`, `version` |
| `cart_items` | `cart_id`, `dish_id`, `owner_key`, `owner_name`, `owner_constraints`, `quantity` (unique per cart + dish + owner) |
| `confirmations` | Opaque random `id`, `user_id`, `cart_hash` (includes `owner_key` + constraint hash), `total`, `address`, `expires_at`, `used_at` |
| `orders` | `id`, `user_id`, `restaurant_id`, `total`, `address`, `eta_minutes`, `placed_at`, `cancelled_at`, `confirmation_id` (unique), `group_participant_count` |
| `order_items` | `order_id`, `dish_id`, `name`, `price`, `quantity`, `owner_key`, `owner_name` |
| `group_orders` | `id`, `host_user_id`, `restaurant_id`, `token_hash` (SHA-256), `version`, `expires_at`, `locked_at`, `revoked_at`, `checked_out_order_id`, `participant_count_snapshot` |
| `group_participants` | `id`, `group_id`, `display_name`, `diet`, `allergens`, `session_token_hash` (SHA-256) |
| `group_items` | `id`, `group_id`, `participant_id` (nullable for host), `owner_key`, `dish_id`, `quantity` (unique per group + owner + dish) |
| `chats` | `id`, `user_id`, `title`, timestamps |
| `messages` | `id`, `chat_id`, `user_id`, `role`, `content`, `tool_calls` (traces + `pending_preview`) |
| `email_outbox` | `order_id` (unique), `to_email`, `state` (`pending`/`sent`/`failed`/`skipped`), `attempts`, `last_error` |

## Design Trade-offs

| Choice | Why | Cost |
|---|---|---|
| One Next.js app | Simple deploy on Vercel free tier | Web UI, API, and `/mcp` scale together |
| Status from timestamps | Works cleanly on serverless with zero background workers | Simulated progression rather than a real event bus |
| 3 extra tools beyond the required 8 | Cleaner edits (`update_cart_item`), reorder safety checks (`get_order_history`), and read-only profile context (`get_profile`) | Slightly larger tool surface for the LLM to choose from |
| Static bearer token | Matches the automated `/api/eval/token` test contract | Not full OAuth 2.1, so some connector UIs may require a header bridge (e.g., `mcp-remote`) |
| Straight-line Haversine ETA | Zero paid maps API dependency | Less accurate than live road routing |
| In-memory rate limiter (`600/hr/IP` default on `/api/eval/token`, configurable via `EVAL_TOKEN_RATE_LIMIT_PER_HOUR`) | Zero external Redis cost; `60` live calls in `11.7 s` returned `60/60` `200` (`0` `429`s). Plus 60 s cached `503` safety valve above `5,000` active non-expired eval users (no schema change). | Per-instance on serverless deployments (does not share state across cold-started instances). Low-risk future upgrade: swap `src/lib/rate-limit.ts` for Upstash Redis (free tier) while keeping DB-backed hard caps (10 participants, 40 items, 60 s chat lock, email quotas). |
| Lazy Postgres pooler (`prepare: false`) | Works smoothly with Supabase Transaction Pooler (port `6543`) and build-time static analysis | Requires `src/db/migrate.ts` instead of `drizzle-kit push` over port `6543` |
| Group orders: 3 s `?since=<version>` `304` polling | Avoids holding up to 11 concurrent SSE serverless invocations open on Vercel Hobby | Slight 3 s UI lag vs instant push; order tracker still uses SSE |
| Group invite token in URL fragment (`/g#<token>`) | Token is never sent in HTTP GET requests or server logs; page POSTs it in body with `Referrer-Policy: no-referrer` | Requires JS to read `window.location.hash` |
