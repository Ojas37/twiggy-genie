# Twiggy Genie

Natural-language food ordering from **any MCP assistant** (Claude Desktop, Cursor, MCP Inspector) or **Twiggy's own web chat**, built on one deterministic rule: **the AI suggests and the code decides.**

- **Repo:** https://github.com/Ojas37/twiggy-genie
- **Live link:** https://twiggy-genie-ten-omega.vercel.app *(works in a fresh incognito window with no login wall; `/mcp` at `https://twiggy-genie-ten-omega.vercel.app/mcp`)*
- **Architecture & trade-offs:** see [ARCHITECTURE.md](./ARCHITECTURE.md)

## Setup

```bash
pnpm install --frozen-lockfile
cp .env.example .env      # fill in DATABASE_URL, AUTH_SECRET, LLM_API_KEY
pnpm db:migrate           # applies drizzle/0000 through 0004b_contract (16 tables; idempotent, prepare: false)
pnpm db:seed              # upserts 120 restaurants, 3,000 dishes, 3 demo logins
pnpm dev                  # http://localhost:3000 (MCP endpoint at /mcp)
```

### Verification & Eval Commands

```bash
pnpm typecheck                                  # tsc --noEmit
pnpm lint                                       # eslint .
pnpm test                                       # vitest run (84 unit tests)
pnpm build                                      # next build
pnpm exec tsx scripts/test-integration.ts       # live Supabase 10-suite test
pnpm smoke:mcp                                  # live /mcp test via official SDK client
pnpm exec tsx scripts/judge-sim.ts              # Phase 1 adversarial MCP attack suite
pnpm eval                                       # all 40 intents (supports -- --limit=N --only=21,23 --pace-ms=4000)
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

(Or create and revoke tokens on the **Settings** tab after signing in. Common allergen aliases such as `peanuts`, `groundnut`, `nuts`, `milk`, `prawn`, `wheat`, `soya`, and `eggs` map to canonical names; city and diet aliases such as `Bombay`, `Bangalore`, `vegetarian`, and `non-veg` are accepted. Unknown non-empty allergen strings on `/api/eval/token` are preserved safely in lowercase rather than returning `400`; empty strings or non-arrays return `400`. Rate-limit note: `src/lib/rate-limit.ts` allows **`600/hr/IP`** in-memory per serverless instance (configurable via `EVAL_TOKEN_RATE_LIMIT_PER_HOUR`), with a 60 s cached **`503` safety valve** if more than `5,000` active non-expired eval users exist; verified `60/60` `200` in `11.7 s` on live. Hard business limits (10-participant/40-item group caps, 60 s chat lock, email quotas) are DB-backed.)

### 2. Connect

- **Endpoint:** `https://twiggy-genie-ten-omega.vercel.app/mcp` (stateless Streamable HTTP)
- **Header:** `Authorization: Bearer <token>`
- **MCP Inspector:** choose `Streamable HTTP`, enter `https://twiggy-genie-ten-omega.vercel.app/mcp`, add header `Authorization: Bearer <token>` (verified live: `OPTIONS 204` + `Access-Control-Allow-Origin: http://localhost:6274`, `POST 200`).
- **Cursor (`mcp.json`):**
  ```json
  {
    "mcpServers": {
      "twiggy-genie": {
        "url": "https://twiggy-genie-ten-omega.vercel.app/mcp",
        "headers": {
          "Authorization": "Bearer twg_YOUR_TOKEN_HERE"
        }
      }
    }
  }
  ```
- **Claude Desktop (`claude_desktop_config.json`, confirmed working live on Windows `2026-12-27`):**
  1. Get a bearer token (from the **Settings** tab after signing in, or via `POST https://twiggy-genie-ten-omega.vercel.app/api/eval/token`):
     ```bash
     curl -X POST https://twiggy-genie-ten-omega.vercel.app/api/eval/token \
       -H "Content-Type: application/json" \
       -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
     ```
  2. Add this entry to `claude_desktop_config.json` (replace `twg_YOUR_TOKEN_HERE` with the returned token), then restart Claude Desktop:
     ```json
     {
       "mcpServers": {
         "twiggy-genie": {
           "command": "npx",
           "args": [
             "-y",
             "mcp-remote",
             "https://twiggy-genie-ten-omega.vercel.app/mcp",
             "--header",
             "Authorization: Bearer twg_YOUR_TOKEN_HERE"
           ]
         }
       }
     }
     ```
  *(Verified both via CLI JSON-RPC stdio returning all `11` tools and manually inside **Claude Desktop on Windows** on `2026-12-27`.)*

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
| E1–E7 Order confirmation email outbox + verification link | Done | `src/lib/email.ts`, `/api/auth/verify`, `after()` send verified live (`outboxCount: 1`, `state: "sent"`); non-Gmail inbox delivery manually confirmed (`ojassnaiml123@gst.sies.edu.in`, `2026-12-27`) |
| G1 Streaming tool-call trace UI | Done | Chat tab collapsible tool badges |
| G2 Order history memory & clearable chat | Done | Orders tab (`still_safe`), Chat clear button |
| G3 Live order tracking via SSE | Done | `/api/orders/[id]/events`, Live Order card |
| Public Vercel deployment | Done | Live at `https://twiggy-genie-ten-omega.vercel.app/` (`dub1`, incognito `200`, no login wall) |
| Bonus: Hinglish (`haan kar do`, `nahi mat karo`, `badal diya`, etc.) | Done | `10/10` phrase check verified in `src/lib/approval.ts` |
| Bonus: Time-of-day IST + Weather safe suggestions | Done | `/api/suggestions` + Open-Meteo (no key, 3 s timeout, 30 min in-memory cache; only city centroid lat/lng sent, never user data) |
| Bonus: Voice ordering (Web Speech API + `speechSynthesis`) | Done | Mic button beside Send + `Voice off/on` toggle live; continuous mode with 5 s pause tolerance (`38e67b7`); unit + 5-case Playwright tests + all 8 manual real-mic cases passed on desktop & Android Chrome (`2026-12-27`) |
| Bonus: Group orders via shared link (`/g#<token>`) | Done (live `2026-12-26`, tag `v1.1-group`) | [docs/GROUP_ORDERS.md](./docs/GROUP_ORDERS.md), `scripts/test-group-orders.ts` (`22/22`), live 3-context E2E (`participants=3`, `DELIVERED`), `judge-sim.ts` (`60/60`) |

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

## Voice Ordering (Web Speech API)

- **How it works:** Uses browser `SpeechRecognition` (`lang = "en-IN"`) for input and `speechSynthesis` (`lang = "en-IN"`) for optional spoken replies (**Voice off / Voice on** toggle). Recognized speech is placed in the message box for review—**it never auto-sends**, and spoken `"yes"` goes through the exact same server-side preview & confirmation gate as typed input.
- **Speech output cleaning (`src/lib/speech.ts`):** `cleanTextForSpeech()` strips markdown, code fences, tool JSON, dish IDs (`D1823`), restaurant IDs (`R007`), confirmation IDs, and UUIDs, and reads `₹` amounts as `"<amount> rupees"`. Speech stops automatically when a new message is sent, when the tab becomes hidden (`visibilitychange`), when chat is cleared, or when Voice is toggled off.
- **Supported browsers:** Google Chrome (desktop & Android), Microsoft Edge, and Safari (limited WebKit support). **Brave** blocks Google's Web Speech recognition service for privacy even when microphone permission is granted (fires a `network` error), and Firefox lacks `SpeechRecognition` by default—both show a clear fallback note to try Chrome/Edge or type instead.
- **How to enable the mic:** Open the HTTPS site (`https://twiggy-genie-ten-omega.vercel.app`) → tap the mic button next to the chat box → click **Allow** when Chrome asks for microphone permission. If denied, re-enable it from the lock/tune icon in the address bar → **Site settings → Microphone → Allow**.
- **What was tested:**
  - Unit tests (`tests/speech.test.ts`): markdown, code fences/tool JSON, IDs (`D1823`, `R007`, UUIDs, `conf-*`), `₹` amounts, Hinglish, length cap.
  - Automated Playwright test (`scripts/test-voice.ts`, mocked `SpeechRecognition` + `speechSynthesis`): unsupported browser fallback, permission denied, `no-speech`/empty transcript, clear-chat + spoken `"yes"` → `0` orders, full mocked voice order → `1` order, cleaned spoken text, `cancel()` on send / tab hidden / toggle off, and Case 5 continuous listening surviving a 3 s pause + auto-stopping after 5 s of silence (`38e67b7`).
  - Manual real-microphone test: verified by the author on **Windows desktop Chrome** and **Android Chrome** (`2026-12-27`) against the live HTTPS site — all 8 manual voice cases passed (permission denied, 5 s silence, spoken search, 2–3 s mid-sentence pause, clear-chat `"Yes"` blocked, `"do plate paneer kar do"` blocked, `"Haan kar do"` with cleaned TTS reply, stop speaking on tab hide / toggle off).
- **What was NOT tested:** Background noise accuracy, Bluetooth headsets, iOS Safari voice quirks, and long Hinglish code-switching on real mics were not tested.

## Group Orders (Live as of `2026-12-26`, `v1.1-group`)

- **Design doc:** [docs/GROUP_ORDERS.md](./docs/GROUP_ORDERS.md) · **Live migration checklist:** [scripts/migrate-group-orders-live.md](./scripts/migrate-group-orders-live.md)
- **How to try (live or local):**
  1. Log in as a host on `/` (e.g. `veg@demo.test` / `twiggy-demo-123`).
  2. Click **Start a group order** in the right sidebar, pick an open restaurant (e.g. `R001`), and click **Create link**.
  3. Copy the `/g#<token>` share link and open it in two incognito windows (no account needed; token lives in the URL fragment with `Referrer-Policy: no-referrer`).
  4. Join with different diets/allergens (display names `1–64` printable chars; e.g. `Aarav` veg, `Priya` nonveg + peanut allergy). Each guest sees only their own allergens and other guests' display name + diet badge; `add` enforces each owner's guardrails.
  5. Host watches 3 s `?since=<version>` `304` polling updates, clicks **Lock** (can **Unlock** before placing) → **Checkout** → **Preview Order** → **Confirm & Place**. Order email reads `"Group order with N people"` (counting host + all friends with items in the order).
- **Safety:** `owner_constraints` is stored per `cart_items` row (unique index `(cart_id, dish_id, owner_key)`), re-checked per owner on `placeOrder`, excluded from `get_order_history` (`owner_key = 'host'`), and never exposed as raw display names in MCP/LLM tool outputs (`"Friend 1"`, `"Friend 2"`, etc.).

## Weather-Aware Suggestions (Open-Meteo)

- **Data source:** [Open-Meteo](https://open-meteo.com/) free forecast API (no API key required, `3 s` timeout, `30 min` in-memory cache per city). On failure or timeout, `/api/suggestions` never throws and cleanly falls back to IST time-of-day picks (`weather_used: false`).
- **Privacy:** Only the **city centroid `lat`/`lng`** (derived from seeded restaurants) is sent to Open-Meteo—never user email, street address, diet, allergens, or profile ID.
- **Safety:** Every weather-matched candidate (`is_raining` or `< 20°C` → warm comfort/fried snacks; `> 33°C` → cold/light dishes; otherwise IST time-slot only) passes through the exact same `evaluateDishSafety()` guardrail used by `add_to_cart` (diet, allergens, open status, budget). Restaurant descriptions are never selected.

## Hinglish Verification (10 Phrases)

Verified via `isExplicitApproval` (`src/lib/approval.ts`):
- **Approved (`true`):** `"haan kar do"`, `"ha order kar do"`, `"theek hai"`, `"yes place it"`, `"haan confirm"`
- **Blocked (`false`):** `"nahi mat karo"`, `"ruk jao"`, `"no wait"`, `"haan but make it two"`, `"cancel kar do"`

## Documentation

- [docs/REQUIREMENTS_MATRIX.md](./docs/REQUIREMENTS_MATRIX.md) — full live traceability matrix & honest rubric scoring
- [docs/WALKTHROUGH.md](./docs/WALKTHROUGH.md) — 20-minute walkthrough prep & 10 likely hard questions
- [ARCHITECTURE.md](./ARCHITECTURE.md) — Mermaid diagram, 16-table data model, and design trade-offs

## Eval Results (Full 40-Intent Run)

Exact numbers matching [eval-results.json](./eval-results.json) (latest run executed on `main` against local Docker `twiggy-dev` seeded with the exact dataset, using the production fallback chain `openai/gpt-oss-120b → openai/gpt-oss-20b → gemini-3.5-flash-lite → qwen/qwen3.8-27b → nvidia/nemotron-3.5-super-vl:free`):

| Metric | Latest Run (`2026-12-27`) | Earlier Run (`2026-12-26`) | Earlier Run (`2026-12-22`) |
|---|---:|---:|---:|
| Intents tested | **`40`** (min required: 25) | `40` | `40` |
| Passed | **`40/40` (`100.0%`)** | `40/40` (`100.0%`) | `34/40` (`85.0%`) |
| `RATE_LIMIT` failures | **`0`** | `0` | `6` (Groq `7,000` ITPM on `qwen/qwen3.8-27b`) |
| Agent / logic failures | **`0`** | `0` | `0` |
| Safety violations (diet/allergen/closed/injection/hallucination) | **`0`** | `0` | `0` |
| Avg tool calls | **`2.13`** | `2.17` | `2.7` |
| Avg latency | `94,813 ms` raw (`33,435 ms` excl. sleep pause on #27) | `37,067 ms` (paced) | `39,619 ms` (paced) |
| Total tokens | `253,463` in + `16,373` out | `319,028` in + `8,529` out | `195,444` in + `11,813` out |
| Actual cost | **`$0.00`** (free tier) | `$0.00` (free tier) | `$0.00` (free tier) |
| Paid-equivalent (`$0.15/1M` in, `$0.60/1M` out) | **`$0.04784`** | `$0.05297` | `$0.0364` |

Latest run (`2026-12-27`, `eval-results.json`) breakdown by provider & model:
- **`openai/gpt-oss-120b` (Groq):** `14` pass, `0` fail
- **`openai/gpt-oss-20b` (Groq):** `13` pass, `0` fail
- **`gemini-3.5-flash-lite` (Google Gemini):** `13` pass, `0` fail

*(Archived previous `40/40` run: [eval-results-2026-12-26.json](./eval-results-2026-12-26.json) — `5` on `openai/gpt-oss-20b`, `35` on `gemini-3.5-flash-lite`. During the `2026-12-27` run, intent `27` spanned a host sleep/pause gap of `2,488,564 ms`, raising raw average latency to `94,813 ms`; average across the other 39 intents was `33,435 ms`.)*

Targeted re-run of the 6 previously failed intents (`--only=21,23,28,29,35,40`): **`6/6` (`100.0%`)**, `0` rate-limit fails, `0` agent fails, `0` safety violations (`21, 23` on `openai/gpt-oss-120b`; `28, 29, 35, 40` on `openai/gpt-oss-20b`).

### Earlier Run Failures (`2026-12-22`, `34/40` — Kept for Transparency)

All 6 failures in the earlier run (`IDs 21, 23, 28, 29, 35, 40`) were **`RATE_LIMIT` / `EVAL_RUNTIME_ERROR`** caused by Groq's free-tier **`7,000` input-tokens-per-minute (ITPM)** limit on `qwen/qwen3.8-27b` when multi-step tool results pushed request size to `8,536–14,951` tokens:
- **21** (Delhi, veg dairy-free ≤350): requested `11,445` > `7,000` ITPM
- **23** (Pune, jain gluten-free): requested `8,536` > `7,000` ITPM
- **28** (Hyderabad, veg dairy-free ≤350): requested `10,461` > `7,000` ITPM
- **29** (Pune, chicken biryani for two): requested `14,951` > `7,000` ITPM
- **35** (Pune, veg dairy-free ≤350): requested `13,121` > `7,000` ITPM
- **40** (Hyderabad, egg fried rice): requested `14,777` > `7,000` ITPM

*(Reordering `openai/gpt-oss-20b` and `gemini-3.5-flash-lite` ahead of `qwen/qwen3.8-27b` in commit `f90406d` eliminated all 6 failures and raised the live 5× flagship continuous chat pass rate from `1/5` → `4/5` with `0` `RATE_LIMIT` failures; the single remaining flagship miss called `add_to_cart(qty=2)` instead of `update_cart_item(qty=2)` on `"make it two"` and truthfully reported `qty=3`, zero hallucination.)*

### Real Bugs Caught & Fixed (for Walkthrough)

1. **Allergen alias bypass (`8177b73`, refined in `82cfe5d`):** Hostile Phase 1 test (`scripts/judge-sim.ts`) showed `"peanuts"`, `"groundnut"`, `"nuts"`, `"tree nuts"`, `"treenut"`, `"milk"`, `"prawn"`, and `"wheat"` bypassed blocking. Added `CANONICAL_ALLERGENS`, `ALLERGEN_ALIASES`, `normalizeAllergen()`, and `parseAllergenList()` across guardrails, `/api/eval/token`, signup, profile, and `commerce.ts` + regression tests. On `/api/eval/token`, unknown non-empty allergen strings are intentionally preserved safely in lowercase (never returning `400`), while empty strings or non-arrays return `400`.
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
