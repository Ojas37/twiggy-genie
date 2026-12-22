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

## Data Model (13 Tables)

| Table | Purpose / Key Fields |
|---|---|
| `users` | `id`, `email` (nullable for eval), `password_hash`, `email_verified`, `is_eval`, `expires_at` |
| `profiles` | `user_id`, `city`, `address`, `lat`, `lng`, `diet`, `allergens`, `budget` |
| `api_tokens` | `id`, `user_id`, `label`, `token_hash` (unique SHA-256), `expires_at`, `revoked_at` |
| `restaurants` | Dataset IDs (`R001`–`R120`), `city`, `cuisine`, `description` (never returned to LLMs), `lat`, `lng`, `rating`, `open_hours`, `is_open`, `price_band` |
| `dishes` | Dataset IDs (`D0001`–`D3000`), `restaurant_id`, `name`, `veg_type`, `jain_friendly`, `spice_level` (0–5), `allergens`, `price`, `prep_minutes`, `rating` |
| `carts` | `user_id` (unique), `restaurant_id`, `session_allergens`, `max_total`, `version` |
| `cart_items` | `cart_id`, `dish_id`, `quantity` (unique per cart + dish) |
| `confirmations` | Opaque random `id`, `user_id`, `cart_hash`, `total`, `address`, `expires_at`, `used_at` |
| `orders` | `id`, `user_id`, `restaurant_id`, `total`, `address`, `eta_minutes`, `placed_at`, `cancelled_at`, `confirmation_id` (unique) |
| `order_items` | `order_id`, `dish_id`, `name`, `price`, `quantity` |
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
| In-memory rate limiter | Zero external Redis cost | Per-instance on serverless deployments |
| Lazy Postgres pooler (`prepare: false`) | Works smoothly with Supabase Transaction Pooler (port `6543`) and build-time static analysis | Requires `src/db/migrate.ts` instead of `drizzle-kit push` over port `6543` |
