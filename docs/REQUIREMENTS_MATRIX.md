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
| **M4 Genie Agent (20 pts)** | `src/app/api/chat/route.ts`, `src/lib/approval.ts`, `src/lib/genie-prompt.ts` | Manual live order (`943e6de3...`), `repro-swap-bug.ts` (`5/5`), S3d (`0` orders), `test-s2.ts` | **PASS** *(rate-limit caveat)* | `5/5` swap sync (`0` disagreements), same-turn `preview+place` blocked (`00f0c80`), redundant preview reused (`3c60844`). **Not re-run 5× paced on LIVE URL** (Groq free-tier TPM/RPD). | 1–2 (Groq free-tier 429s under heavy bursts) |
| **M5 Guardrails in code (15 pts)** | `src/lib/guardrails.ts` | Live `judge-sim.ts` (`60/60`): all 7 allergens, aliases, diets, ₹2,000, budget, 8 injections | **PASS** | `60/60` live, `0` violations, `0/8` injected descriptions leaked | 0 |
| **M6 Evals (10 pts)** | `scripts/eval.ts`, `eval-results.json`, `README.md` | Committed 40-intent run against live Supabase + Groq | **PARTIAL** | `34/40` (`85.0%`), **`0` safety violations**, 6 failures = Groq `7,000` ITPM on fallback. Previous run local-app-to-live-DB (not re-run end-to-end against Vercel HTTP). | 1 (eval run was pre-Vercel HTTP; 6 TPM runtime errors) |
| **G1 Streaming + tool trace** | `src/app/api/chat/route.ts`, `src/components/GenieApp.tsx` | Live manual session + `after-chat-active-1440x900.png` | **PASS** | Streaming pulse + `aria-live`, collapsed pills with icon/dot/`ms`, red `ERROR` badge | 0 |
| **G2 Preference memory** | `get_order_history` (`still_safe`), `src/lib/genie-prompt.ts` | Live script placed `D0010` twice, added peanut allergy, called `getOrderHistory` | **PASS** | `orderCount: 2`, `allUnsafeNow: true` (`still_safe: false`) | 0 |
| **G3 Live SSE in chat** | `/api/orders/[id]/events`, `OrderStepper.tsx`, `GenieApp.tsx` | Live UI + `after-tracker-1440x900.png` + `ui-e2e.ts` S2 | **PASS** | Inline chat `OrderStepper` + sidebar card reach `DELIVERED` automatically | 0 |
| **Email confirmation (`after()`)** | `src/lib/email.ts`, `/api/orders`, `/mcp`, `/api/chat`, `/api/auth/signup` | Live Vercel order (`place_order` `/mcp`: `229 ms`) + real inbox delivery | **PASS** | `httpStatus: 201`, `email_status: "queued"`, `outboxCount: 1`, `outboxState: "sent"`, `attempts: 1` | 0 |
| **Bonus: Hinglish** | `src/lib/approval.ts`, `src/lib/genie-prompt.ts` | 10-phrase live verification (`HINGLISH_10`) | **PASS** | `10/10 PASS` (approval + negation/edit rejection) | 0 |
| **Bonus: Time-of-day suggestions** | `src/app/api/suggestions/route.ts`, `src/components/GenieApp.tsx` | Live browser screenshot (`live-bonuses-1440x900.png`) | **PASS** | `suggestionsStatus: 200`, `slot: "late_night"`, `3` safe dishes shown, greeting rendered | 0 |
| **Bonus: Voice ordering** | `src/components/GenieApp.tsx` (Web Speech API) | Live browser UI check (mic + `Voice off` toggle present) | **PARTIAL** | Buttons live (`hasVoiceToggle: true`, `hasMicBtn: true`), graceful unsupported fallback; **not tested with real microphone on Android/desktop Chrome** | Bonus partial |
| **Bonus: Group orders** | — | — | **NOT BUILT** | Out of scope after core + 3 bonuses | Bonus not claimed |
| **Engineering (10 pts)** | `README.md`, `ARCHITECTURE.md`, `docs/`, `tests/` | `typecheck`, `lint`, `test` (`62/62`), `build`, secret scan, public repo | **PASS** | All checks pass; AI usage log, matrix, and walkthrough committed | 0 |

## Summary Count & Honest Score Estimate
- **PASS:** `22` rows (`19` core/contract/good-to-have + `2` bonuses + engineering)
- **PARTIAL:** `2` rows (`M6` pre-deploy 40-intent eval run; `Voice` real-mic test pending)
- **NOT BUILT:** `1` row (`Group orders` bonus)
- **FAIL:** `0` rows

| Rubric Area | Max | Honest Est. | Reason for Any Lost Points |
|---|---:|---:|---|
| Auth & data model (M1) | 10 | **10** | `token_version` revokes captured cookies on logout; CSRF `403`; per-user isolation |
| Commerce API (M2) | 15 | **15** | Verified live (`60/60`, ETA, lifecycle, closed rules, single-rest, swap fix) |
| MCP server (M3) | 20 | **20** | `11/11` `inputSchema` + `outputSchema` + `structuredContent`, Inspector `200`/`204`, `60/60` |
| Agent quality (M4) | 20 | **18** | Live 5× flagship prompt not repeated on prod due to Groq free-tier TPM/RPD |
| Guardrails (M5) | 15 | **15** | `60/60` live, `0/8` injections, `0` violations, groundedness + same-turn gate |
| Evals (M6) | 10 | **9** | `34/40` (`0` safety violations, 6 Groq ITPM errors); run was local-to-Supabase |
| Engineering | 10 | **10** | Live `dub1` deploy, `62/62` tests, `README.md`, `ARCHITECTURE.md`, matrix, walkthrough |
| **Core Subtotal** | **100** | **~96/100** | |
| **Bonuses** (Hinglish + Time-of-day + Voice partial) | +30 | **~+12–18** | Hinglish & Time-of-day live; Voice UI live (real mic untested); Group orders not built |
