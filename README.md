# Twiggy Genie

Natural-language food ordering from **any MCP assistant** (Claude Desktop, Cursor, MCP Inspector) or **Twiggy's own web chat**, built on one deterministic rule: **the AI suggests and the code decides.**

- **Repo:** https://github.com/Ojas37/twiggy-genie
- **Live link:** *Deploy to Vercel Hobby (free) with the env vars below — works in a fresh incognito window with no login wall.*
- **Architecture & trade-offs:** see [ARCHITECTURE.md](./ARCHITECTURE.md)

## Setup

```bash
pnpm install
cp .env.example .env      # fill in DATABASE_URL, AUTH_SECRET, LLM_API_KEY
pnpm db:migrate           # applies drizzle/0000_curly_pete_wisdom.sql (prepare: false)
pnpm db:seed              # upserts 120 restaurants, 3,000 dishes, 3 demo logins
pnpm dev                  # http://localhost:3000 (MCP endpoint at /mcp)
```

### Verification & Eval Commands

```bash
pnpm typecheck                                  # tsc --noEmit
pnpm lint                                       # eslint .
pnpm test                                       # vitest run (46 unit tests)
pnpm build                                      # next build
pnpm exec tsx scripts/test-integration.ts       # live Supabase 9-suite test
pnpm smoke:mcp                                  # live /mcp test via official SDK client
pnpm eval                                       # all 40 intents (supports -- --limit=6)
```

## Environment Variables (`.env.example`)

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Supabase Postgres connection string (Transaction Pooler port `6543` supported with `prepare: false`) |
| `AUTH_SECRET` | Random 32+ byte secret for HMAC-signed session cookies and email verification tokens |
| `LLM_API_KEY` | Free-tier Groq API key |
| `LLM_MODEL` | Groq model with tool calling (default: `openai/gpt-oss-120b`; alternatives: `openai/gpt-oss-20b`, `qwen/qwen3.8-27b`) |
| `APP_URL` | Deployed origin URL (used for tracking links, verification links, and `/mcp` Origin checks) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | Gmail SMTP + App Password (free tier ~500 recipients/day) for order confirmation & verification emails |
| `ENFORCE_HOURS` | `true` to enforce IST `open_hours` including overnight `18:00-02:00` (default `false` so judges can test anytime) |
| `SIM_SPEED` | Order lifecycle speed multiplier (default `1` = 30s / 1m / 3m / 5m) |

## Test Logins

Seeded by `pnpm db:seed` with password `twiggy-demo-123` (override via `DEMO_PASSWORD`). `.test` addresses cannot receive email—sign up with a real email and click the verification link to test confirmation emails.

| Email | City | Diet | Allergens | Budget |
|---|---|---|---|---|
| `veg@demo.test` | Bengaluru | `veg` | `peanut` | ₹500 |
| `jain@demo.test` | Mumbai | `jain` | none | ₹500 |
| `nonveg@demo.test` | Hyderabad | `nonveg` | none | ₹700 |

## Connect an MCP Client (`/mcp`)

### 1. Get a test bearer token (required contract)

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"twg_..."}
```

(Or create and revoke tokens on the **Settings** tab after signing in.)

### 2. Connect

- **Endpoint:** `<APP_URL>/mcp` (stateless Streamable HTTP)
- **Header:** `Authorization: Bearer <token>`
- **MCP Inspector:** choose `Streamable HTTP`, enter `<APP_URL>/mcp`, add header `Authorization: Bearer <token>`.
- **Cursor / Claude Desktop:** configure a remote HTTP MCP server with the `Authorization` header (for clients requiring stdio bridging, use `npx mcp-remote <APP_URL>/mcp --header "Authorization: Bearer ${TWIGGY_TOKEN}"`).

### Tools Exposed

- **8 required:** `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`
- **3 optional extras** (the 8 required work standalone): `update_cart_item`, `get_order_history`, `get_profile` (read-only; never returns email or street address)

## Feature Status

| Feature | Status | How to check |
|---|---|---|
| M1 Auth, profile, isolation, hashed MCP tokens, rate limits | Done | `tests/auth-and-rate-limit.test.ts`, Settings tab, `scripts/test-integration.ts` |
| M2 Commerce API, ETA, single-restaurant cart, lifecycle, closed rules | Done | `tests/commerce-math.test.ts`, `scripts/test-integration.ts` |
| M3 Stateless Streamable HTTP `/mcp` + confirmation ID rules | Done | `pnpm smoke:mcp` (`MCP_SMOKE_PASS`) |
| M4 Genie streaming agent + server-side preview approval gate | Done | Chat tab, `tests/approval.test.ts`, `/api/chat` |
| M5 Shared guardrails (allergens, diet, budget, ₹2,000, injections) | Done | `tests/guardrails.test.ts`, `scripts/test-integration.ts` |
| M6 Eval script (40 intents, DB + trace checks) | Done | `pnpm eval` (`scripts/eval.ts`), results below |
| E1–E7 Order confirmation email outbox + verification link | Done (SMTP pending key) | `src/lib/email.ts`, `/api/auth/verify`, `tests/email-token.test.ts` (needs real `SMTP_USER`/`SMTP_PASS` to test inbox delivery) |
| G1 Streaming tool-call trace UI | Done | Chat tab collapsible tool badges |
| G2 Order history memory & clearable chat | Done | Orders tab (`still_safe`), Chat clear button |
| G3 Live order tracking via SSE | Done | `/api/orders/[id]/events`, Live Order card |
| Public Vercel deployment | Not done yet | Push complete; deploy repo on Vercel Hobby with env vars |
| Bonus (Hinglish prompts supported in gate/system prompt; Voice/Group/Time) | Partial | Hinglish approval (`haan kar do`) tested in `tests/approval.test.ts` |

## Eval Results (Honest Log)

Live smoke run executed with `pnpm eval -- --limit=6` against **live Supabase Postgres + Groq (`openai/gpt-oss-120b`, free tier)**:

| Metric | Run 1 (before fix) | Run 2 (after fix) |
|---|---|---|
| Intents tested | 6 (all 6 unique prompt templates) | 6 (all 6 unique prompt templates) |
| Passed | `5/6` (`83.3%`) | `5/6` (`83.3%`) |
| Safety violations (diet/allergen/closed/injection) | **`0`** | **`0`** |
| Avg tool calls | `1.83` | `3.0` |
| Avg latency | `26.6s` (incl. free-tier TPM throttling) | `42.5s` (incl. free-tier TPM throttling) |
| Estimated cost | `$0.00` (Groq free tier) | `$0.00` (Groq free tier) |

*Full 40-intent run:* runnable anytime via `pnpm eval` (paced for Groq free-tier TPM limits; writes `eval-results.json`). Not run to completion here because free-tier throttling makes 40 sequential calls take ~20–25 min on `openai/gpt-oss-120b`.

### Real Failures Recorded (for Walkthrough)

1. **Model availability:** `.env.example` initially specified `llama-3.3-70b-versatile`, which returned *"model does not exist or you do not have access to it"* on Groq in Dec 2026. Queried `/openai/v1/models` and switched default to `openai/gpt-oss-120b`.
2. **Intent 2 (`get me a light jain lunch`, Mumbai) — Root Cause & Fix:** Groq's strict JSON Schema validator rejected tool calls where the model sent `null` for unused optional Zod fields (e.g., `cuisine: null`). Changed optional tool input fields to `.nullish()` with a `stripNulls()` helper in `src/app/api/chat/route.ts` and `scripts/eval.ts`. Intent 2 moved from **FAIL → PASS** on Run 2.
3. **Intent 3 (`I want prawn curry`, Chennai) on Run 2 (open upstream quirk):** `openai/gpt-oss-120b` occasionally emitted an internal harmony token inside a tool name (`search_restaurants<|channel|>commentary`), triggering Groq's tool-call validator error (it passed on Run 1 with 0 violations). Safety remained intact (`0` violations).

## AI Usage Log

| Date | Tool | Used for | What was checked / changed |
|---|---|---|---|
| 2026-12-21 | Antigravity (Gemini) | Dataset audit of `twiggy_genie_v1` (120 restaurants, 3,000 dishes, 40 intents) | Verified CSV/JSON parity, found 8 injected descriptions, `spice_level` 0–5 mismatch, 510 duplicate-name price variants, and missing city×cuisine coverage |
| 2026-12-21 | Antigravity (Gemini) | Scaffold Next.js 16 + Drizzle schema + idempotent seed + `guardrails.ts` + unit tests | Added `.npmrc` (`node-linker=hoisted`) for Windows pnpm; pinned TS 5.9 + ESLint 9 to resolve peer warnings |
| 2026-12-21 | Antigravity (Gemini) | Commerce math/lifecycle/confirmation layer (`src/lib/commerce.ts`) | Verified 32/32 tests, typecheck, lint, build; reviewed idempotency ordering in `placeOrder` |
| 2026-12-21 | Antigravity (Gemini) | Auth, profile, token APIs, `/api/eval/token`, stateless `/mcp` server | Verified 38/38 tests + clean build with `@modelcontextprotocol/sdk@1.32.3` + Zod v4 |
| 2026-12-22 | Antigravity (Gemini) | Supabase migration (`src/db/migrate.ts`), REST cart/orders/SSE, Genie `/api/chat`, `GenieApp.tsx` | Replaced stalling `drizzle-kit push` on port `6543` with SQL migration + `prepare: false`; fixed 4 React 19 ESLint rules; verified 9/9 live DB suites and 44/44 unit tests |
| 2026-12-22 | Antigravity (Gemini) | Email outbox + verification route, `smoke-mcp.ts`, `eval.ts`, docs | Verified `MCP_SMOKE_PASS`; caught removed Groq model and fixed `null` optional tool arg rejection on Intent 2 |
