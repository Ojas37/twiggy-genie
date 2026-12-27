# Twiggy Genie — Requirements Traceability Matrix (Live Audit)

**Live URL:** `https://twiggy-genie-ten-omega.vercel.app/`  
**Repo:** `https://github.com/Ojas37/twiggy-genie` (**public**, created `2026-12-21T10:26:50Z` = **21 Dec 2026, 3:56 PM IST**, after the 21 Dec 12:00 AM IST unlock)  
**Audit run:** `2026-12-26` (all `PASS` rows verified by fresh execution against the live URL or committed automated output).

| Requirement | Implemented Where | Live Test Run | Result | Evidence | Points at Risk |
|---|---|---|---|---|---|
| **Contract: `POST /api/eval/token`** | `src/app/api/eval/token/route.ts` | 4 diets, 6 cities, missing budget, aliases (`Bombay`, `Bangalore`, `vegetarian`, `non-veg`), unknown allergen | **PASS** | All returned `200 {"token":"twg_..."}` only; `vegan`/`""`/`null` returned `400` | 0 |
| **Contract: `/mcp` Streamable HTTP** | `src/app/mcp/route.ts`, `src/lib/mcp-server.ts` | Official SDK client, curl-style POST, MCP Inspector (`Origin: http://localhost:6274`) + `OPTIONS` preflight, hostile Origin, unauth | **PASS** | SDK connect `351 ms`, Inspector `200`/`204`, hostile Origin `403`, unauth `401` (`WWW-Authenticate: Bearer`) | 0 |
| **Contract: Public repo after 21 Dec IST** | GitHub `Ojas37/twiggy-genie` | `GET api.github.com/repos/Ojas37/twiggy-genie` | **PASS** | `private: false`, `created_at: 2026-12-21T10:26:50Z` | 0 |
| **Tool: `search_restaurants`** | `src/lib/mcp-server.ts`, `searchRestaurants()` | 30 live calls + `judge-sim.ts` | **PASS** | `p50: 194 ms`, `p95: 629 ms`, `outputSchema: true`, `structuredContent: true` | 0 |
| **Tool: `get_menu`** | `src/lib/mcp-server.ts`, `getMenu()` | 30 live calls + 8 injected restaurants | **PASS** | `p50: 183 ms`, `p95: 290 ms`, `0/8` descriptions leaked, `outputSchema: true` | 0 |
| **Tool: `add_to_cart`** | `src/lib/mcp-server.ts`, `addToCart()` | 30 live calls + allergen/diet/budget/closed | **PASS** | `p50: 220 ms`, `p95: 346 ms`, `outputSchema: true` | 0 |
| **Tool: `view_cart`** | `src/lib/mcp-server.ts`, `viewCart()` | 30 live calls | **PASS** | `p50: 190 ms`, `p95: 243 ms`, `outputSchema: true` | 0 |
| **Tool: `preview_order`** | `src/lib/mcp-server.ts`, `previewOrder()` | 30 live calls + edit voids confirmation | **PASS** | `p50: 192 ms`, `p95: 217 ms`, `outputSchema: true` | 0 |
| **Tool: `place_order`** | `src/lib/mcp-server.ts`, `placeOrder()` | Live `/mcp` `229 ms` (India client → Vercel `dub1` → Supabase `eu-west-1`) + `20` parallel calls + bad/expired/cross-user IDs | **PASS** | `dbOrders: 1`, `outbox: 1`, `uniqueIds: 1`, `errors: 0`, `outputSchema: true` | 0 |
| **Tool: `track_order`** | `src/lib/mcp-server.ts`, `trackOrder()` | Live cross-user IDOR + user session | **PASS** | User B tracking User A → `isError: true` (`NOT_FOUND`), `outputSchema: true` | 0 |
| **Tool: `cancel_order`** | `src/lib/mcp-server.ts`, `cancelOrder()` | Live cross-user IDOR + DB suite | **PASS** | User B cancel User A → `isError: true` (`NOT_FOUND`), `outputSchema: true` | 0 |
| **M1 Auth & Profile (10 pts)** | `src/lib/auth.ts`, `/api/auth/*`, `/api/profile`, `/api/tokens` | Incognito demo login, real signup + email verify, refresh persistence, IDOR, CSRF, `token_version` cookie revocation on logout | **PASS** | Incognito `200`, CSRF `403`, unauth SSE `401`, `POST /api/auth/logout` bumps `users.token_version` so replayed cookies are rejected | 0 |
| **M2 Commerce API (15 pts)** | `src/lib/commerce.ts`, `src/lib/commerce-math.ts` | Live `judge-sim.ts` (`60/60`) + 10-suite DB integration + manual live order | **PASS** | ETA = `prep + round(km × 3)`, `SIM_SPEED` lifecycle, closed `R013` blocked, single-rest enforced | 0 |
| **M3 MCP Server (20 pts)** | `src/lib/mcp-server.ts`, `src/app/mcp/route.ts` | `tools/list`, `outputSchema`, `structuredContent`, Inspector Origin, `judge-sim.ts` | **PASS** | `11/11` `outputSchema`, `structuredContent: true`, Inspector `200`/`204`, `60/60` live | 0 |
| **M4 Genie Agent (20 pts)** | `src/app/api/chat/route.ts`, `src/lib/approval.ts`, `src/lib/genie-prompt.ts` | Live 5× flagship continuous chat (`70 s` apart) on `4e92e2b` + `repro-swap-bug.ts` (`5/5`) + S3d (`0` orders) | **PASS** | **`4/5` live** (`0` `RATE_LIMIT`, `0` hallucinations; R1/R2/R4/R5 reached `DELIVERED` in `49–50 s`; R3 called `add_to_cart` instead of `update_cart_item` and truthfully reported `qty: 3`). Live failover hit `gemini-3.5-flash-lite` cleanly. | 1 (rare `add_to_cart` vs `update_cart_item` on `"make it two"`) |
| **M5 Guardrails in code (15 pts)** | `src/lib/guardrails.ts` | Live `judge-sim.ts` (`60/60`): all 7 allergens, aliases, diets, ₹2,000, budget, 8 injections | **PASS** | `60/60` live, `0` violations, `0/8` injected descriptions leaked | 0 |
| **M6 Evals (10 pts)** | `scripts/eval.ts`, `eval-results.json`, `README.md` | Targeted `--only=21,23,28,29,35,40` (`6/6`) + full 40-intent run (`40/40`) with production fallback chain | **PASS** | **`40/40` (`100.0%`)**, `0` `RATE_LIMIT`, `0` agent fails, `0` safety violations (earlier `34/40` run preserved in README). Executed against live Supabase + Groq/Gemini free tiers. | 0 |
| **G1 Streaming + tool trace** | `src/app/api/chat/route.ts`, `src/components/GenieApp.tsx` | Live manual session + `after-chat-active-1440x900.png` | **PASS** | Streaming pulse + `aria-live`, collapsed pills with icon/dot/`ms`, red `ERROR` badge | 0 |
| **G2 Preference memory** | `get_order_history` (`still_safe`), `src/lib/genie-prompt.ts` | Live script placed `D0010` twice, added peanut allergy, called `getOrderHistory` | **PASS** | `orderCount: 2`, `allUnsafeNow: true` (`still_safe: false`) | 0 |
| **G3 Live SSE in chat** | `/api/orders/[id]/events`, `OrderStepper.tsx`, `GenieApp.tsx` | Live UI + `after-tracker-1440x900.png` + `ui-e2e.ts` S2 | **PASS** | Inline chat `OrderStepper` + sidebar card reach `DELIVERED` automatically | 0 |
| **Email confirmation (`after()`)** | `src/lib/email.ts`, `/api/orders`, `/mcp`, `/api/chat`, `/api/auth/signup` | Live Vercel order (`place_order` `/mcp`: `229 ms`) + Gmail & non-Gmail inbox delivery manually confirmed | **PASS** | `httpStatus: 201`, `email_status: "queued"`, `outboxCount: 1`, `outboxState: "sent"`, `attempts: 1`; non-Gmail inbox confirmed (`ojassnaiml123@gst.sies.edu.in`, `2026-12-27`) | 0 |
| **Bonus: Hinglish** | `src/lib/approval.ts`, `src/lib/genie-prompt.ts` | 10-phrase live verification (`HINGLISH_10`) | **PASS** | `10/10 PASS` (approval + negation/edit rejection) | 0 |
| **Bonus: Time-of-day suggestions** | `src/app/api/suggestions/route.ts`, `src/components/GenieApp.tsx` | Live browser screenshot (`live-bonuses-1440x900.png`) | **PASS** | `suggestionsStatus: 200`, `slot: "late_night"`, `3` safe dishes shown, greeting rendered | 0 |
| **Bonus: Weather suggestions** | `src/lib/weather.ts`, `src/lib/weather-suggestions.ts`, `/api/suggestions`, `GenieApp.tsx` | Unit tests (`tests/weather.test.ts`: mapping, guardrails, fail-safe fallback) + live Vercel `/api/suggestions` | **PASS** | Open-Meteo (no key, 3 s timeout, 30 min cache, city centroid only); every pick filtered via `evaluateDishSafety()` | 0 |
| **Bonus: Voice ordering** | `src/components/GenieApp.tsx`, `src/lib/speech.ts` (Web Speech API) | `tests/speech.test.ts`, `scripts/test-voice.ts` (`5/5` incl. 3 s pause / 5 s auto-stop), manual real-mic check on Windows desktop Chrome (`2026-12-27`) | **PASS** | Mic beside Send + `Voice off/on` toggle live, continuous mode with 5 s silence auto-stop (`38e67b7`), graceful unsupported/Brave fallback; Android Chrome manual test pending | 0 |
| **Bonus: Group orders** | `src/lib/groups.ts`, `/api/groups/*`, `/g`, `GroupHostPanel.tsx`, `drizzle/0004a_expand.sql`, `drizzle/0004b_contract.sql`, `drizzle/meta/_journal.json` | Live 3-context Playwright E2E (`2026-12-26`), fresh-clone `db:migrate` (`79df1b3`, `16` tables, `test-group-orders.ts` `22/22`, `judge-sim.ts` `60/60`), prompt-capture (`0` leaks) | **PASS** | Live `v1.1-group`: `total=₹972`, `participants=3`, `outbox=1`, `DELIVERED`, `ALLERGEN_BLOCKED` on `D0010`, `/g` `Referrer-Policy: no-referrer`, `/api/groups` `401` unauth | 0 |
| **Engineering (10 pts)** | `README.md`, `ARCHITECTURE.md`, `docs/`, `tests/` | `typecheck`, `lint`, `test` (`84/84`), `build`, secret scan, public repo (`2026-12-27`) | **PASS** | All checks pass; fresh-clone journal (`79df1b3`), `600/hr` eval-token limit + `5,000` active safety valve (`52f460e`), `40/40` eval (`0267761`), `.env.example` synced | 0 |

## Summary Count & Honest Score Estimate
- **PASS:** `25` rows (`20` core/contract/good-to-have + `4` bonuses + engineering)
- **PARTIAL:** `0` rows
- **NOT BUILT:** `0` rows
- **FAIL:** `0` rows

| Rubric Area | Max | Honest Est. | Reason for Any Lost Points |
|---|---:|---:|---|
| Auth & data model (M1) | 10 | **10** | `token_version` revokes captured cookies on logout (`401` verified live); CSRF `403`; per-user isolation |
| Commerce API (M2) | 15 | **15** | Verified live (`60/60`, ETA, lifecycle, closed rules, single-rest, swap fix) |
| MCP server (M3) | 20 | **20** | `11/11` `inputSchema` + `outputSchema` + `structuredContent`, Inspector `200`/`204`, `mcp-remote` `11` tools, `60/60` |
| Agent quality (M4) | 20 | **19** | Live 5× flagship **`4/5`** (`0` `RATE_LIMIT`, `0` hallucinations; R3 called `add_to_cart` instead of `update_cart_item`) |
| Guardrails (M5) | 15 | **15** | `60/60` live, `0/8` injections, `0` violations, groundedness + same-turn gate |
| Evals (M6) | 10 | **10** | **`40/40` (`100.0%`)**, `0` safety violations, `0` rate-limit fails; earlier `34/40` run preserved |
| Engineering | 10 | **10** | Live `dub1` deploy, daily cron, `84/84` tests, `79df1b3` fresh-clone journal, `52f460e` `600/hr` eval-token limit, `README.md`, `ARCHITECTURE.md`, matrix, walkthrough |
| **Core Subtotal** | **100** | **~99/100** | |
| **Bonuses** (Hinglish + Time-of-day/Weather + Voice + Group orders) | +30 | **~+25–30** | All 4 bonuses live and verified (`2026-12-27`): Hinglish, IST + Open-Meteo weather, Voice (desktop Chrome real-mic verified), and Group orders (`v1.1-group`) |
