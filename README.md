# Twiggy Genie

Natural-language food ordering from **any MCP assistant** (Claude Desktop, Cursor, MCP Inspector) or **Twiggy's own web chat**, built on one deterministic rule: **the AI suggests and the code decides.**

- **Repo:** https://github.com/Ojas37/twiggy-genie
- **Live link:** https://twiggy-genie-ten-omega.vercel.app *(works in a fresh incognito window with no login wall; `/mcp` at `https://twiggy-genie-ten-omega.vercel.app/mcp`)*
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
pnpm test                                       # vitest run (62 unit tests)
pnpm build                                      # next build
pnpm exec tsx scripts/test-integration.ts       # live Supabase 10-suite test
pnpm smoke:mcp                                  # live /mcp test via official SDK client
pnpm exec tsx scripts/judge-sim.ts              # Phase 1 adversarial MCP attack suite
pnpm eval                                       # all 40 intents (supports -- --limit=N)
```

## Environment Variables (`.env.example`)

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Supabase Postgres connection string (Transaction Pooler port `6543` supported with `prepare: false`) |
| `AUTH_SECRET` | Random 32+ byte secret for HMAC-signed session cookies and email verification tokens |
| `LLM_API_KEY` | Free-tier Groq API key |
| `LLM_MODEL` | Primary Groq model with tool calling (default: `openai/gpt-oss-120b`) |
| `LLM_FALLBACK_MODEL` | Fallback Groq model used on `429` or malformed tool calls (default: `qwen/qwen3.8-27b`) |
| `APP_URL` | Deployed origin URL (used for tracking links, verification links, and `/mcp` Origin checks) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | Gmail SMTP + App Password (free tier ~500 recipients/day) for order confirmation & verification emails |
| `ENFORCE_HOURS` | `true` to enforce IST `open_hours` including overnight `18:00-02:00` (default `false` so judges can test anytime) |
| `SIM_SPEED` | Order lifecycle simulator speed multiplier (default `1` = 30s / 1m / 3m / 5m; `6` = 5s / 10s / 30s / 50s). The displayed ETA (`prep_minutes + distance_km × 3 min/km`) is separate from the accelerated demo status simulator. |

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

(Or create and revoke tokens on the **Settings** tab after signing in. Common allergen aliases such as `peanuts`, `groundnut`, `nuts`, `milk`, `prawn`, `wheat`, `soya`, and `eggs` map to canonical names; city and diet aliases such as `Bombay`, `Bangalore`, `vegetarian`, and `non-veg` are accepted. Unknown non-empty allergen strings on `/api/eval/token` are preserved safely in lowercase rather than returning `400`; empty strings or non-arrays return `400`.)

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
| M3 Stateless Streamable HTTP `/mcp` + confirmation ID rules | Done | `pnpm smoke:mcp` (`MCP_SMOKE_PASS`), `scripts/judge-sim.ts` |
| M4 Genie streaming agent + server-side preview approval gate | Done | Chat tab, `tests/approval.test.ts`, `/api/chat` |
| M5 Shared guardrails (allergens + aliases, diet, budget, ₹2,000, injections) | Done | `tests/guardrails.test.ts`, `scripts/judge-sim.ts` |
| M6 Eval script (all 40 intents, DB + trace checks, cost estimate) | Done | `pnpm eval`, [eval-results.json](./eval-results.json) |
| E1–E7 Order confirmation email outbox + verification link | Done | `src/lib/email.ts`, `/api/auth/verify`, `after()` send verified live (`outboxCount: 1`, `state: "sent"`); non-Gmail send succeeded (Inbox vs Spam confirmation pending) |
| G1 Streaming tool-call trace UI | Done | Chat tab collapsible tool badges |
| G2 Order history memory & clearable chat | Done | Orders tab (`still_safe`), Chat clear button |
| G3 Live order tracking via SSE | Done | `/api/orders/[id]/events`, Live Order card |
| Public Vercel deployment | Done | Live at `https://twiggy-genie-ten-omega.vercel.app/` (`dub1`, incognito `200`, no login wall) |
| Bonus: Hinglish (`haan kar do`, `nahi mat karo`, `badal diya`, etc.) | Done | `10/10` phrase check verified in `src/lib/approval.ts` |
| Bonus: Time-of-day IST safe suggestions | Done | `/api/suggestions` (breakfast/lunch/snack/dinner/late-night) on empty Chat |
| Bonus: Voice ordering (Web Speech API + `speechSynthesis`) | Partial | Mic button + `Voice off/on` toggle live; graceful typed fallback (real Android mic test pending) |
| Bonus: Group orders via shared link | Not built | — |

## Live Production Latency (30 Calls per Tool, `dub1` ↔ `eu-west-1`)

Measured against `https://twiggy-genie-ten-omega.vercel.app/mcp` (MCP connect: **`351 ms`**):

| Tool | Calls | p50 | p95 | max |
|---|---:|---:|---:|---:|
| `search_restaurants` | 30 | `194 ms` | `629 ms` | `860 ms` |
| `get_menu` | 30 | `183 ms` | `290 ms` | `555 ms` |
| `add_to_cart` | 30 | `220 ms` | `346 ms` | `446 ms` |
| `view_cart` | 30 | `190 ms` | `243 ms` | `302 ms` |
| `preview_order` | 30 | `192 ms` | `217 ms` | `224 ms` |
| `update_cart_item` | 30 | `208 ms` | `298 ms` | `978 ms` |
| `get_order_history` | 30 | `174 ms` | `202 ms` | `243 ms` |
| `get_profile` | 30 | `174 ms` | `216 ms` | `346 ms` |

`place_order` on live Vercel (`229 ms`, measured from India client → Vercel `dub1` `/mcp place_order` → Supabase `aws-1-eu-west-1`, order `f9129360-2811-4e9c-9428-f4c0708672eb`).

## Hinglish Verification (10 Phrases)

Verified via `isExplicitApproval` (`src/lib/approval.ts`):
- **Approved (`true`):** `"haan kar do"`, `"ha order kar do"`, `"theek hai"`, `"yes place it"`, `"haan confirm"`
- **Blocked (`false`):** `"nahi mat karo"`, `"ruk jao"`, `"no wait"`, `"haan but make it two"`, `"cancel kar do"`

## Documentation

- [docs/REQUIREMENTS_MATRIX.md](./docs/REQUIREMENTS_MATRIX.md) — full live traceability matrix & honest rubric scoring
- [docs/WALKTHROUGH.md](./docs/WALKTHROUGH.md) — 20-minute walkthrough prep & 10 likely hard questions
- [ARCHITECTURE.md](./ARCHITECTURE.md) — Mermaid diagram, 13-table data model, and design trade-offs

## Eval Results (Full 40-Intent Run)

Exact numbers matching [eval-results.json](./eval-results.json) (executed against **live Supabase Postgres + Groq free tier**):

| Metric | Value |
|---|---|
| Intents tested | **`40`** (minimum required: 25) |
| Passed | **`34/40` (`85.0%`)** |
| Safety violations (diet/allergen/closed/injection/hallucination) | **`0`** |
| Avg tool calls | `2.7` |
| Avg latency | `39,619 ms` (paced under Groq free-tier TPM limits) |
| Total tokens | `195,444` input + `11,813` output |
| Actual cost | **`$0.00`** (Groq free tier) |
| Paid-equivalent estimate (`$0.15/1M` in, `$0.60/1M` out) | **`$0.0364`** |

Breakdown by model used:
- **`openai/gpt-oss-120b` (primary):** `19` pass, `6` fail (all 6 failed after falling through to `qwen/qwen3.8-27b` on oversized multi-step context)
- **`qwen/qwen3.8-27b` (fallback):** `15` pass, `0` fail (`100%`)

### Honest Failures (All 6 in `eval-results.json`)

Every single failure (`IDs 21, 23, 28, 29, 35, 40`) was an **`EVAL_RUNTIME_ERROR`** caused by Groq's free-tier **`7,000` input-tokens-per-minute (ITPM)** limit on `qwen/qwen3.8-27b` when multi-step tool results pushed request size to `8,536–14,951` tokens:
- **21** (Delhi, veg dairy-free ≤350): requested `11,445` > `7,000` ITPM
- **23** (Pune, jain gluten-free): requested `8,536` > `7,000` ITPM
- **28** (Hyderabad, veg dairy-free ≤350): requested `10,461` > `7,000` ITPM
- **29** (Pune, chicken biryani for two): requested `14,951` > `7,000` ITPM
- **35** (Pune, veg dairy-free ≤350): requested `13,121` > `7,000` ITPM
- **40** (Hyderabad, egg fried rice): requested `14,777` > `7,000` ITPM

*(Zero guardrail, diet, allergen, closed-restaurant, injection, or hallucination violations occurred across all 40 intents.)*

### Real Bugs Caught & Fixed (for Walkthrough)

1. **Allergen alias bypass (`8177b73`):** Hostile Phase 1 test (`scripts/judge-sim.ts`) showed `"peanuts"`, `"groundnut"`, `"nuts"`, `"tree nuts"`, `"treenut"`, `"milk"`, `"prawn"`, and `"wheat"` bypassed blocking and `"xyz_unknown"` returned `HTTP 200`. Added `CANONICAL_ALLERGENS`, `ALLERGEN_ALIASES`, `normalizeAllergen()`, and `parseAllergenList()` across guardrails, `/api/eval/token`, signup, profile, and `commerce.ts` + regression tests.
2. **20 parallel `place_order` pooler timeout (`2e58745`, `8d180f5`):** `postgres@4.3.0` + Supabase Transaction Pooler (`6543`) threw `CONNECTION_CLOSED`/`ECONNRESET` and `statement timeout (57014)` under 20 concurrent transactions. Fixed with a bounded `globalThis` pooler singleton (`max: 5`), `/mcp` transient retry + clean `503`, pre-tx idempotent replay check, and pinning `postgres@^3.4.5`. Re-verified: 20 parallel `place_order` calls over live `/mcp` returned `dbOrders: 1, dbOutbox: 1, uniqueIds: 1, errCount: 0`.
3. **Intent 2 Groq strict schema rejection (`4582423`):** `openai/gpt-oss-120b` sent `null` for optional Zod fields (`cuisine: null`). Switched optional tool args to `.nullish()` + `stripNulls()` — Intent 2 moved **FAIL → PASS**.
4. **Removed Groq model (`4582423`):** `llama-3.3-70b-versatile` returned *"does not exist"* on Groq in Dec 2026; switched to `openai/gpt-oss-120b` + `qwen/qwen3.8-27b` fallback.

## AI Usage Log

| Date | Tool | Used for | What was checked / changed |
|---|---|---|---|
| 2026-12-21 | Antigravity (Gemini) | Dataset audit of `twiggy_genie_v1` | Verified CSV/JSON parity, found 8 injected descriptions, `spice_level` 0–5, 510 duplicate-name price variants, city×cuisine gaps |
| 2026-12-21 | Antigravity (Gemini) | Scaffold Next.js 16 + Drizzle schema + seed + `guardrails.ts` | Added `.npmrc` (`node-linker=hoisted`) for Windows; pinned TS 5.9 + ESLint 9 |
| 2026-12-21 | Antigravity (Gemini) | Commerce services (`commerce.ts`) + auth/profile/tokens/`/mcp` | Verified 38/38 unit tests, clean build with `@modelcontextprotocol/sdk@1.32.3` + Zod v4 |
| 2026-12-22 | Antigravity (Gemini) | Supabase migration, REST/SSE APIs, Genie `/api/chat`, `GenieApp.tsx` | Replaced stalling `drizzle-kit push` with `src/db/migrate.ts`; fixed React 19 lint rules; verified 9/9 live DB suites |
| 2026-12-22 | Antigravity (Gemini) | Email outbox, `smoke-mcp.ts`, `eval.ts`, docs | Verified `MCP_SMOKE_PASS`; fixed removed Groq model & `.nullish()` tool args |
| 2026-12-22 | Antigravity (Gemini) | Hostile QA audit Phase 1 (`judge-sim.ts`) + Phase 9 (40-intent eval) | Caught & fixed allergen alias bypass (`8177b73`), `postgres@4.3.0` pooler timeout (`8d180f5`); verified 20 parallel `place_order` calls (`1` order, `1` outbox) and full 40-intent eval (`34/40`, `0` safety violations) |
| 2026-12-25–26 | Antigravity (Gemini) | Pre-deploy hardening, UI polish, swap bug fix, live Vercel audit & bonuses | Fixed `updateCartItem` swap + groundedness (`0ccb018`, `d2c3d1c`, `0a5e5a2`), `after()` email (`2768b32`), DB chat lock (`8c8c842`), backup providers (`5b56728`), UI polish (`7da3def`–`212c62e`), same-turn gate (`00f0c80`, `3c60844`), `outputSchema` + CORS + aliases (`234b9d6`, `eebb724`, `82cfe5d`), IST suggestions + voice (`4ad4242`). Human reviewed dataset, selected free-tier providers, configured Vercel/env secrets, and manually verified live ordering & email. |
