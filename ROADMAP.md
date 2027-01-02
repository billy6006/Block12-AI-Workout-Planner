# Block12 — Development Roadmap

> **Section 189, January 1, 2027. Step 2 live isolated Docker verification COMPLETE (hold paid launch pending external staging & QA).** Executed the full isolated Docker stack (`postgres:15.20.0.012`, `gotrue:v2.200.0` 78 migrations, `postgrest:v16.8`, `denoland/deno:2.9.8`) with zero container/volume drift: `0001`–`0010` + 2× tests per migration (`0006`–`0010`), `localStubProbe` **2/2**, `localProbe` **8/8**, gated `edge_functions.test.ts` **7/7**, and all **10/10** empty & populated rollback fixtures (`0006`–`0010`, `ALL_10_ROLLBACK_FIXTURES_PASSED_ZERO_DRIFT`). Fixed 5 real-world bugs in [docs/phase-2-db-edge-runbook.md](docs/phase-2-db-edge-runbook.md) and aligned `stubServer.ts`, `localProbe.ts`, and `edge_functions.test.ts`. Final offline gates green (`typecheck`/`lint`/`deno check` 0, Deno unit `89/89` + all 5 Edge modules ≥85% branch, runbook PS parse 2 blocks / 0 errors, `git diff --check` 0, `27/27` baseline hashes intact). Next: Step 3 external staging setup (Supabase, `pg_cron`, SMTP + OTP, Turnstile, Stripe Test Mode + Automatic Tax + webhooks, Edge deploy, Cloudflare Pages `dist-subscription/`), Step 4 real-device QA ([docs/phase-2-browser-checklist.md](docs/phase-2-browser-checklist.md)), and Step 5 production cutover. See [PROGRESS.md](PROGRESS.md) Section 189.

> **Section 188, January 1, 2027. Step 1 policy approved & wired locally (hold paid launch).** Owner approved production terms in [docs/launch-policy.md](docs/launch-policy.md): `$9.99/mo` USD tax-exclusive (`block12_pro_14d_monthly_v1`, `2027-01-01-v1`), Stripe Automatic Tax enabled, `1` trial / `3` paid AI plans, `0s` renewal grace (immediate pause), `30-day` offline workout viewing/logging after verified payment (`0` on failure), indefinite `trial_redemptions` retention with immediate paid signup for returning deleted accounts, and empty initial comped list. Wired opt-in `BLOCK12_STRIPE_AUTOMATIC_TAX` and `BLOCK12_ALLOW_IMMEDIATE_PAID_NO_TRIAL` flags plus paywall tax disclosure and `Sec188` tests. Next: Codex Lead Engineer review, then Step 2 isolated Docker DB+Edge run (`0001`–`0010` + rollbacks). See [PROGRESS.md](PROGRESS.md) Section 188.

> **Section 187, January 1, 2027. Hold paid launch (ready for independent Codex Lead Engineer review).** Dynamic quota consistency (0, 1, 3, >3 across server offer, quota read, reservation, and both client screens), fail-closed trial-redemption reliability (excluding immediate paid reactivation and checking email + card fingerprint arrays), and subscription/invoice-scoped payment failure tracking are implemented via additive migration `0010_quota_trial_invoice_hardening.sql` and Edge/frontend updates. Static SQL regression tests, non-destructive rollback scripts, and documentation for both `0009` and `0010` are added and wired into the runbook (PowerShell syntax verified, **unexecuted** — no Docker/SQL run). All sequential offline gates passed: 5× affected frontend (`6/6` files), 5× Deno unit + coverage (`88/88`, all 5 gated modules ≥85% branch), `typecheck` (0 errors), `lint` (0 errors/warnings), Deno checks + schema (`1/1`), 3× full `test:coverage` (`40/40` files, branch `87.32%/87.34%/87.35%`, `localBackup.ts` `91.55%`), all 4 production builds + `_headers`, `git diff --check`, new-file whitespace (`0`), and `27/27` protected baseline hashes intact. Docker/SQL execution (`0006`–`0010` + rollbacks), owner policy decisions, staging/live provider checks, and browser/PWA QA remain open. See [PROGRESS.md](PROGRESS.md) Section 187.

> **Section 186, January 1, 2027. Hold paid launch.** Signup and recovery now accept six-digit email codes in local tests. Generation requires a confirmed reservation and shows generic provider errors. The isolated frontend run passed 470/470 and the latest backend snapshot passed 85/85. Parallel edits added migration files 0006 through 0009 locally. Review that sequence, repeat gates on an unchanged tree and verify email delivery, billing and offline behavior before release. See [PROGRESS.md](PROGRESS.md) and [the remaining assignment](docs/phase-2-release-followup.md).

> **Section 185, January 1, 2027. Paid launch remains on hold.** Phase 2 and 2A are open. The local checkout return now waits for verified membership before leaving the confirmation screen. A retry after confirmation only reads access again. A failed paywall sign-out shows an error and allows another attempt. See [PROGRESS.md](PROGRESS.md) Section 185 for the functional review and evidence.
>
> **Before taking payments**, complete the seven combined database and Edge tests and separate rollback fixtures, finalize commercial terms and align database quotas with the offer. Verify checkout, conversion, cancellation, refunds and recovery in a configured subscription build and installed PWA. Complete the [hosted release checklist](docs/launch-compliance.md) and obtain release sign-off. The default build still uses the legacy flow.

> **Prior decision (Sections 183–184, January 1, 2027) — independent security audit + full-repo hardening complete; paid launch on hold.** Phase 2 and 2A remain open. Section 183 audited Section 182 and fixed 6 defects (`SEC-183-01`..`06`: Stripe Checkout/Portal redirect allowlist & XSS/open-redirect blocking, `/delete-account` legacy portal removal in subscription mode, all-9 `BLOCK12_*` ordered rollout switch, `stripe-billing` `access`/`reactivate` offer/period/metadata/pre-validation hardening, `stripe-webhook` unlinked checkout & `listRefunds` 500 retry hardening, and `subscriptionAccess` empty `userId`/`remaining` + immediate `access` state clear). Section 184 completed a full-repo pre-red-team hardening sweep (`SEC-184-01`..`06`: `sessionId` path-traversal rejection, `buildProGeminiPrompt` delimiter breakout sanitization, `proGenerationService` user-ID token binding + response blueprint validation, strict CSP & security `_headers` on `subscription`/`phone-subscription`/`phone-beta` builds, `pasteExtractor` prototype-pollution key & UTF-8 byte-length guards, and `parseAllowedOrigins` / `Idempotency-Key` / `delete-account` ID checks). All offline gates passed: 5x `167/167` focused recovery/subscription suites (11 files), 3x `463/463` full Vitest coverage (40 files, branch `87.37%/87.38%/87.39%`, `localBackup.ts` `91.55%`), `0` TS/lint errors/warnings, `1/1` schema, `84/84` Deno units (all 5 gated modules >=85% branch: runtime `93.1%`, generate-plan `89.4%`, stripe-billing `87.5%`, stripe-webhook `87.6%`, delete-account `89.2%`), all 4 builds + `_headers`, both runbook PowerShell blocks parsed (`0` errors), `git diff --check` clean, and `27/27` protected hashes unchanged. Ready for independent adversarial testing and Lead Engineer sign-off on the isolated disposable DB+Edge run. See [PROGRESS.md](PROGRESS.md) Sections 183–184.
>
> **Next decision.** Lead Engineer sign-off on Section 183, then owner approval for the isolated [seven-test database and Edge run](docs/phase-2-db-edge-runbook.md) and separate rollback checks after confirming all four cached images (`denoland/deno:2.9.8` included). Finalize commercial terms, server-side trial vs. paid database quota enforcement, and offline behavior. Configured [browser and PWA checks](docs/phase-2-browser-checklist.md) and [hosted release gates](docs/launch-compliance.md) remain pending. No live billing or migration promotion.
>
> **Prior decision (Section 182, January 1, 2027) — paid launch on hold.** Phase 2 and 2A remain open. The dedicated subscription builds now use the server offer, explicit card-required 14-day trial and separate consent for immediate paid reactivation. Checkout recovery, webhook completion, generation and the combined runbook were updated locally. Five focused runs passed 165/165 each, three full runs passed 458/458 each, Deno passed 80/80 units and 1/1 schema, all four builds passed and 27 protected files were unchanged. See [PROGRESS.md](PROGRESS.md) Section 182.
>
> **Prior decision (Section 181 - frontend fixes integrated; Lead Engineer review of Section 180 closed out, launch on hold)** - Phase 2 and 2A remain open. Setup, import, rest timer, calendar and diagnostics fixes passed 454/454 frontend tests across 40 files, typecheck, lint and both builds; the phone beta reopened its cached shell in Edge with sign-in unavailable. The Lead Engineer review of Section 180 then found six concrete defects, all fixed and gated with permanent failing-first tests: the production trial-retry lockout on customer-only `checkout_bootstrap` rows (`createLiveTrialEligibilityCheck`), the `/functions/v1/*` gateway routing bug, the `pipeBothWays` shared-buffer relay race and partial writes, `bodyHasCode` missing `error_code`, offline unit tests for the local helpers (`localHelpers.unit.test.ts`, 4 tests; 73/73 backend units), and runbook §3.6 hardening (preflight moved ahead of §3.2, `--allow-net`/`--allow-env`/`--allow-run` corrections, `localStub` kill verification, dynamic `psql` transplant). Section 180's `completeAttempt` wording is corrected in the Section 181 record: completion is verified positively by `completeAttempt` and fails closed 403 when it rejects. All 10 closeout gates passed: 5x139 targeted recovery, 3x454 full coverage (localBackup.ts 91.55%), 73 backend units with all 5 modules >=85% branch, schema 1/1, typecheck, lint, deno checks, both builds, and 27/27 protected hashes. Stopped for Lead Engineer sign-off before approving Docker execution. Configured browser and installed PWA testing, the owner-approved combined database and Edge run, commercial decisions and hosted release checks remain open.
>
> **Prior decision (Section 180 - independent Section 179 audit + executable combined runbook, launch on hold)** - Phase 2 and 2A remain open. An independent security & reliability audit of Section 179 (PROGRESS.md section 180) found one genuine defect: the live `stripe-billing` deps never armed ordered checkout mode, leaving the `0006` ledger, server eligibility and tamper checks dead on a deployed function. Fixed fail-closed with a failing-first regression (68/68 backend units); all four adversarial probe areas otherwise passed. Section 3.6 of the DB+Edge runbook is now executable (stages 3.6.0-3.6.8, six `deno check`-clean helper scripts, strict container-loopback isolation, disposable marker, gated suite) but not executed. All 10 verification gates passed: 5x139 targeted recovery, 3x437 full coverage, 68 backend units, schema 1/1, typecheck, lint, both builds, and 27/27 protected hashes. Remaining open: owner-approved Docker/SQL execution of the combined run (plus caching `denoland/deno:2.9.8`), browser and installed-PWA testing, commercial policy decisions and hosted release checks. No Docker, SQL, live provider calls, migration promotion, ordered cutover, trial activation or paid launch.
>
> **Section 179 checkpoint** - Codex functional corrections after the Section 178 review, verified offline (PROGRESS.md section 179; independently audited in section 180).
>
> **Earlier checkpoints** — Phase 2A / B12-03B-R1 passed independent local review (PROGRESS.md section 71). Original six R2 defects accepted within scope (PROGRESS.md section 73). B12-03B-R2-A passed independent single-client review (PROGRESS.md section 78). The ten Section 80 reproductions passed independent local review (PROGRESS.md section 82). R2-B-10 through R2-B-12 passed the independent functional checks (PROGRESS.md section 84). R2-B passed independent local review (PROGRESS.md section 86). B12-03B-CLEAR passed independent local review (PROGRESS.md section 88). B12-TRIAL-01 reviewed in PROGRESS.md section 90. B12-TRIAL-02A passed independent local invoice review. Section 99 verifies the original Section 97 reproductions. B12-TRIAL-02B passed independent local review (PROGRESS.md Section 101). B12-TRIAL-02C-1-R3 reviewed statically in PROGRESS.md Section 109. The original five `B12-OFFLINE-01-R1` regressions passed local review. The eight original `B12-OFFLINE-01-R2` checks passed local review. All five original R3 checks passed local review. The four R3A cases passed local review within one session. `B12-OFFLINE-01-R3B` passed same-session review after a Codex fix for an upload finishing before Retry (PROGRESS.md Section 121). `B12-TRIAL-02C-1-R5A` passed independent static review after a test and runbook correction (PROGRESS.md Section 127). `B12-TRIAL-02C-1` accepted for the isolated database draft based on Gemini 1's reported PostgreSQL 15.20 results and Codex review (PROGRESS.md Sections 128-129). Recheck the Procedure E release timestamps before promotion. A failed activation queue insertion still needs durable recovery across a full restart before paid release. `0006` remains in `supabase/drafts/`. `B12-TRIAL-02C-2A-R1` reviewed in Section 133. `B12-TRIAL-02C-2A-R2` accepted for disposable testing after static review in Section 135. `B12-TRIAL-02C-2A` accepted for the tested disposable PostgreSQL scope after Section 137 review. The retained runner recorded 29 PASS and 2 FAIL. Both flagged database outcomes matched the runbook. `B12-TRIAL-02C-2B-R4` passed static review for disposable verification only (Section 147). `B12-TRIAL-02C-2B-VERIFY` ran against isolated PostgreSQL 15.20 containers (Section 148): `PASS=22`, `FAIL=3`, `BLOCKED=0`, `SKIPPED=0`. All 22 core/concurrency/rollback checks passed, while all 3 Section 147 diagnostic probes (`PROBE_1A`, `PROBE_1B`, `PROBE_2`) confirmed two release-blocking SQL defects in draft `0008` (stale `last_event_payload_snapshot` across same-ID rollback/reapply and session-`TimeZone`-dependent `timestamptz` snapshot serialization). Section 149 confirms both blockers. `B12-TRIAL-02C-2B-R5` (Section 150) passed static review for isolated testing only (Section 151). `B12-TRIAL-02C-2B-R5-VERIFY` passed on attempt 1 against fresh disposable PostgreSQL 15.20 containers (Section 152): Original 25 `PASS=25/FAIL=0`, Additional 3 `PASS=3/FAIL=0`, Combined `PASS=28/FAIL=0/BLOCKED=0/SKIPPED=0`, including all three previously failed probes (`PROBE_1A`, `PROBE_1B`, `PROBE_2`), six-table rollback comparisons (`F4b2`, `F5`), `ADD_PROBE_1C`, `ADD_NO_WRITE_WEBHOOK_CTRL`, and `ADD_PROBE_2_REV_AND_1US`. Section 153 accepts 0008 within disposable testing and records the runner hash correction. `B12-TRIAL-02C-2C` (Section 154) implemented the typed `0008` reconciliation adapter (`createOrderedSubscriptionRpcDeps`) and bounded single-retry coordinator (`reconcileExistingSubscription`) in `_shared/runtime.ts` with 7 new Deno test groups (40/40 backend tests, all offline gates passing) without switching existing handlers. Section 155 found account, retry, evidence and acknowledgment validation gaps. Section 157 confirms all 29 previous diagnostics passed after `B12-TRIAL-02C-2C-R1` (Section 156). Section 159 accepts the shared reconciliation code locally after the R2 corrections and a complimentary period fix. All 53 independent cases and 47 backend tests passed. Package A `B12-TRIAL-02C-2D` (Section 160), Package B `B1`–`B4` (Section 161), Package C `C1`–`C4` (`_shared/billingPolicy.ts`, Section 162), Package D `B12-03B-R2-C` backup status accuracy (Section 163), Package E `B12-03B-R3` cloud restore validation & `restTimer` preservation (Section 164), Package F durable cross-restart activation recovery (Section 165), Package G `B12-03C` password recovery & truthful sign-out (Section 166), and Packages H & I candidate entitlement & offline quota integration tests (Section 167) are implemented locally (`55/55` Deno unit tests, `89.8%` overall backend branch coverage, all 5 gated modules ≥85%, 5/5 consecutive targeted frontend recovery runs passing `61/61`, `typecheck`/`lint`/`build`/`build:beta` green, legacy defaults preserved, all 27 protected SHA-256 hashes matched). Final Package J coverage summary & audit matrix recorded in Section 168 — awaiting independent Codex review. `0006`, `0007` and `0008` remain in `supabase/drafts/`. Migration promotion, Edge cutover, trial activation and deployment remain on hold. Track the Section 63 startup test timing separately. R2 and B12-03B remain open. R2-C and R3 remain queued. The other section 61 findings remain open. Section 179 applied the Section 178 functional corrections and passed its own offline gates. The [existing phone beta](https://block12-ai-workout-planner.pages.dev/) still runs in guest mode. Guest-only B12-02A and B12-02B recovery work is paused. Separate security repairs and Issue #15 remain deferred.
> **Branch** — Keep repairs on `development/block12-repair`. The owner approved the guest beta release through `phone-beta` to `main` after preview verification. Future merges, deployments, live database changes and breaking dependency upgrades require separate approval.
> **Cross-references:** Completed work and audit evidence live in [PROGRESS.md](PROGRESS.md). The approved architecture lives in [docs/designs/steps-1-2-auth-sync-ai-onboarding.md](docs/designs/steps-1-2-auth-sync-ai-onboarding.md). The launch checklist lives in [docs/launch-compliance.md](docs/launch-compliance.md).
>
> **Production offer approved by owner (Option A)** - Require an email and password account and a card up front. With explicit consent, start recurring paid billing after a 14-day trial unless canceled before conversion. No permanent Free tier or guest access. This supersedes earlier Free-tier plans. The current app and deployed beta do not implement this offer.
>
> **Permanent product decision** — Every Block12 workout program covers exactly four consecutive weeks.
>
> **Completed locally** — Issues #1–#8, #11 and the health check repairs. See PROGRESS.md for scope and verification. The previously published guest beta and the current local subscription builds have different release status.

---

## Guiding constraints (all phases)

- Preserve the existing **React 19 + TypeScript 5.8 + Vite 6 + Tailwind 4 + Supabase** architecture.
- Maintain **one shared codebase** for web, Android, and iOS — no platform forks.
- Keep project files and dependencies on `D:`.
- Preserve the offline app shell and offline workouts for returning users with a valid saved session. Keep the shared Gemini timeout. A missing session or missing configuration must never open a guest workspace.
- Treat **four-week exclusivity as a fixed contract**: every plan validates, stamps, syncs, and displays exactly four consecutive weeks. This supersedes any earlier multi-week/legacy-plan compatibility framing.
- Every change passes the existing local gates: `typecheck`, `lint`, `vitest` (+ coverage gate), `check:deno`, Deno unit tests, and `build`.

---

## Phase 1 — Security and Stability

**Goal:** Close out the remaining repair-plan work (PROGRESS.md "Prioritized repair plan", restructured into five prioritized items in the log rewrite), completing the P0 billing/data-integrity work and hardening dependencies, auth, configuration, data isolation, and sync/data protection.

### Existing functionality (verified in PROGRESS.md)
- Issue #1 (webhook fail-open) and Issue #2 (delete-account fail-closed) fixed, tested, approved.
- Fail-closed pattern established: generic 500 bodies to clients, diagnostics in server logs.
- Atomic Postgres quota leases, idempotency and audit tables, TTL cleanup cron (`0002_rpcs_and_ttl_cron.sql`).
- Five database migration files exist (`0001`–`0005`), including Migration `0005` (`0005_active_plan_ownership_fk.sql`).
- PROGRESS.md records individual local passes for Tests 1-5. Final verification of cross-account Test 5 remains pending. The local suite also covers 150 frontend tests, 30 backend unit tests and one schema test after B12-02A corrections.

### Missing functionality / open defects
Open work per PROGRESS.md "Prioritized repair plan" (old repair-plan issue numbers kept where still referenced):
- **Before cloud rollout** — Check gateway routing, sign-in and billing through a deployment-like setup. The disposable tests used local Deno handlers and simulated billing and AI services.
- **P1 — tooling/dependencies (elevated per lead feedback):** eleven npm audit entries. The **2 critical** (Vitest 3.2.7 → Tinypool 1.1.1 prototype-pollution advisories) and **2 high** (jsdom 26.1.0 → parse5 7.3.0 DoS) findings are **P1**: test/CI processes handle untrusted inputs, and the exposure stays real even though `npm audit --omit=dev` is clean (all 11 entries are dev/CI-only). The **7 moderate** findings stay lower priority (risk-assess or explicitly accept). npm proposes breaking upgrades (Vitest/coverage 5.x, jsdom 31.x) — approval required before touching `package.json`. Also here: deprecated deps (ESLint 9.39.5, glob 10.5.0/11.1.0, whatwg-encoding 3.1.1) and the benign esbuild 0.25.12 postinstall note.
- **P1 authentication and configuration** — Verify email recovery, offline refresh, sign-out across tabs, environment ignore rules, server-only secrets and allowed origins. Issue #7 removed the dummy Turnstile token.
- **P1 — data isolation** — Section 52 of PROGRESS.md records a local Test 5 pass with migration `0005`. Final independent verification remains pending before cloud rollout. Expired access, signature rejection and hosted gateway routing still require deployment-like verification.
- **P2 — regression/sync and data protection (old Issues #9–#14):** five synchronization backoff delays exist (`syncOutbox.ts`), while automatic background retry scheduling remains incomplete. Guest local backup validation, preview, and transactional restoration engine (`src/services/localBackup.ts`) is implemented locally in B12-02A (UI deferred to B12-02B). Also open: account-switching sync races, optimistic Pro status impact on sync, stale plan count in guest-workspace merge (`authService.ts`), offline cloud restoration + workspace detection, deletion/billing recovery with synthetic data, and Node localStorage warning.
- **External assets** — The phone beta build removes external Google Fonts; the standard web build still references them.
- **Cleanup completed locally** — Removed unused code and ordinary source comments. Shared sync entries, subscription checks, replay handling and prompt formatting now have regression coverage. See PROGRESS.md section 47.

### Dependencies
- User approval gates: dependency upgrades that break APIs (npm proposes Vitest/coverage 5.x and jsdom 31.x), any change touching live services.
- No new libraries required for the P0–P2 items or the cleanup pass.

### Priorities
1. Keep the guest beta isolated while testing on phones.
2. Complete authentication, configuration, data isolation and dependency review before cloud testing.
3. Verify sync and data protection across browser tabs and devices.

### Actionable tasks
1. Fix the open items strictly one at a time using the established workflow (confirm defect → explain → smallest reliable fix → regression test → all gates → PROGRESS.md update → approval stop).
2. For the elevated dependency vulnerabilities, propose the upgrade matrix for approval before touching `package.json` (Vitest + coverage together first, then jsdom, then PWA tooling/lint); compare audits, peer ranges, coverage, and offline build after each batch.
3. Keep the regression tests for guest sync, billing, generation retries and shared prompt formatting in the verification suite.

### Acceptance criteria
- All PROGRESS.md repair-plan items resolved and documented, including old Issues #3–#18.
- `npm audit` shows no critical/high findings (or each remainder explicitly risk-accepted in PROGRESS.md).
- Full gate suite green after every issue; no regression in existing tests.
- No fallback dev secrets remain reachable in any deployed code path.

---

## Phase 1.5 — Guest phone beta (existing release only)

Use the existing [Block12 Pages address](https://block12-ai-workout-planner.pages.dev/) for every test on a device. Guest data belongs to that browser and origin. Export a backup before clearing site data or switching browsers.

- **Live** — Four-week intake, manual prompt copy and import, preview, activation, workout logging, rest timer, Stats, local export and offline use.
- **Kept off** — Account login, Supabase cloud sync, subscriptions, Stripe checkout and paid AI calls. Keep testing free. Do not enable paid services without approval.
- **Guest update live** — [PR #2](https://github.com/billy6006/Block12-AI-Workout-Planner/pull/2) shipped #9 weight conversion, #10 rest timer, #12 slow loading, #13 set validation and #14 failed-save recovery through the existing Cloudflare Pages connection.
- **Browser checks completed** — Mobile-sized Chrome verified all five fixes on preview and production, including Stats, calendar, JSON backup, retry and offline reopen. See PROGRESS.md for details.
- **Phone feedback** — [#15 timer recovery](https://github.com/billy6006/Block12-AI-Workout-Planner/pull/3) works with the phone locked while the app stays in the background. The owner reported that fully closing and reopening the app still fails and deferred further timer work.
- **Next gate** — Review the individual disposable database results in PROGRESS.md sections 40, 44-46 and 52. Final verification of Test 5 is pending. Verify Edge gateway routing, broader cross-user access and sign-out across browser tabs before cloud testing. Keep paid services off.

---

## Phase 2 — Core Web Application Completion

**Goal** — Verify the shipped web app against the approved Step 1–2 design before mobile work begins. Browser sync, broader row-level access checks and deployed-style Edge routing remain open.

### Existing functionality
- Full route set in `src/App.tsx`: welcome, `/intake`, `/generate`, `/preview`, `/plan`, `/stats`, `/settings`, `/auth`, `/pro`, `/pro/success`, `/delete-account`, with unknown-route redirect.
- Per-account IndexedDB workspaces, queued sync and cloud recovery. Legacy guest records are retained separately.
- Supabase email and password registration and sign-in with Turnstile, email confirmation and password reset. Stripe Checkout, customer portal and comped-email allowlist.
- Four Deno edge functions (generate-plan, stripe-billing, stripe-webhook, delete-account) with shared Zod plan schema (`@block12/plan-schema`), blueprint → 4-week stamper, unit conversion helpers, workout calendar.
- **Local exercise logging (shipped, device-local):** per-set completion tracking with completed-card highlighting and set counters, automatic rest timer with mute, last-session resume (`block12:last_session:<planId>` in localStorage), a Stats tab (workout completion counts, per-session set progress), and volume totals. Logs persist in the IndexedDB workspace (`exercise_logs` object store in `src/services/localWorkspace.ts`, guest- and user-scoped) and are **already included in the local JSON backup export** (`exportFreeBackupJson`).
- Workbox precaches 10 entries in both builds. Only the phone beta strips Google Fonts links from the app shell.

### Missing functionality / unverified areas (from PROGRESS.md)
- **Integration tests 1-4 (individual local passes)** — Test 1 covered private schema isolation, concurrent quotas and account deletion using real handlers in local Deno with simulated AI and billing. Tests 2 and 3 verified ownership, changed intake, concurrent commits, expired replay, rollback and retry. Test 4 covered plan activation, stale writes, rollback and the 20-plan limit. Hosted Edge routing remains unverified.
- **Cross-account Test 5** checks access in both directions. PROGRESS.md section 52 reports a local pass. Final verification and hosted checks remain pending.
- **Quota concurrency** — Four simultaneous local requests yielded three successes and one quota rejection. Sustained load and expiry under load remain unverified.
- **Browser and installed PWA testing** - Section 181 covers an offline shell and synthetic browser checks. Configured web and installed mobile tests remain open.
- **Environment configuration** - The legacy phone beta excludes auth configuration. Use `build:phone:subscription` for configured phone QA and `build:subscription` for the web release candidate. The standard builds retain legacy behavior.
- **Trial and subscription access** - Section 182 connects the dedicated builds to the server offer, explicit 14-day card trial and separately confirmed paid restart. Verify the complete customer lifecycle on the combined stack and staging. Preserve historical data and keep commercial settings unset until approved.

### Phase 2A — B12-03 mandatory accounts (B12-03A and B12-03B-R1 accepted locally, R2-A and R2-B accepted locally, B12-03B-CLEAR accepted locally)

- Require an email and password account before intake, plan generation, import, logging, Stats or settings. Signed-out visitors can register, confirm email, sign in or recover access. No guest, anonymous or offline first-use fallback.
- Use the signed-in user ID for all local data. Preserve history across subscription changes. A session or local data alone cannot establish a trial or paid access. Existing accounts require explicit consent before billing.
- **B12-TRIAL-01 reviewed** - Section 89 records the draft. Section 90 corrects the design and implementation order. Preserve the Option A owner decision and the historical plan format.
- **B12-TRIAL-02A accepted locally** - Invoice timestamp validation and the interim per-event deadline passed independent review. Durable first-failure tracking, Edge integration for event ordering and shared grace rules remain open.
- **B12-TRIAL-02B accepted locally** - Late AI response handling, recovery, account isolation and quota date validation passed the Section 101 checks.
- **B12-OFFLINE-01** - Section 170 added durable activation recovery. Verify storage and reconnect behavior on installed devices before launch.
- **B12-TRIAL-02C-2B accepted locally** - Sections 152 and 153 record 28 passing checks including the three previous failures. Database promotion and live integration remain pending.
- **Ordered billing** - The billing, generation and webhook handlers can select the ordered contract. Section 182 adds a seventh combined test for trial checkout and webhook completion without a browser return. Execution, migration promotion and coordinated deployment are pending.
- **Open policies** - Price and currency, cadence, tax handling, trial and paid AI limits, offline validity, first and recurring payment failures, expired access, existing Free and complimentary accounts, manual import and trial eligibility after deletion. Align database quota enforcement and cold-start behavior with the approved choices before release.
- On sign-out, hide account data immediately and preserve local-only history for the same user. Keep explicit deletion separate. Verify account switching, session expiration, direct URLs, refresh, offline reopening and missing configuration.
- B12-03B must preserve device-only work when Pro access starts or resumes. Automatically restore a valid cloud snapshot only into an empty workspace. Keep differing local and cloud copies intact pending explicit review, and show an accurate sync status.
- Preserve existing beta records and backups. Never silently attach device data to the first account to sign in. Handle an explicit legacy migration and account-scoped backup recovery in a later reviewed assignment.
- Local workout follow-up (PROGRESS.md section 54) fixed calendar rollover, unit preservation on failed legacy log edits and oversized set inputs. These changes have not shipped to the phone beta.
- B12-01 passed local review. Guest-only B12-02A and B12-02B are paused. Sections 55–58 of PROGRESS.md remain evidence for future recovery work. The current beta is unchanged and requires a separately approved transition before deployment.

### Dependencies
- Phase 1 completion (a stable, hardened base).
- Use fresh isolated containers only after separate owner approval. Follow [the combined verification runbook](docs/phase-2-db-edge-runbook.md).

### Priorities and actionable tasks

1. Review Section 182. Confirm the four cached images, run all seven combined tests and the separate rollback fixtures after approval, then record cleanup and evidence.
2. Finalize commercial policy and verify server-side quotas, billing dates, failure handling and retention.
3. Run [configured desktop, mobile and installed PWA QA](docs/phase-2-browser-checklist.md) including offline restart and recovery.
4. Resolve the outstanding dependency decision and verify hosted prerequisites, disclosures, rollback and staging payment flows in [the launch checklist](docs/launch-compliance.md). Obtain separate approval for migration promotion, deployment and paid launch.

### Acceptance criteria
- Integration test suite passes against a disposable stack with zero unexplained skips.
- RLS and quota-concurrency tests exist and pass in CI-runnable form.
- Manual QA checklist recorded in PROGRESS.md with results.
- Verify checkout disclosures, trial access, cancellation before conversion, paid conversion, expiry and reactivation across supported routes. Verify that the old Free workflow cannot grant continuing access. Preserve existing user records.

---

## Phase 3 — Android and iOS Conversion (Capacitor)

**Goal:** Wrap the existing Vite build in Capacitor so Android and iOS ship from the same codebase, with no forked logic.

### Existing functionality
- Single shared React/TS codebase; one Vite build output (`dist/`); PWA manifest + icons in `public/`.
- Offline-first design (Workbox + IndexedDB) — most native-app offline requirements are already met.
- Responsive `max-w-md` mobile-first layout already in place.

### Missing functionality
- **Capacitor is not installed** (installation itself is a Phase 3 task requiring approval — none of this is done now).
- No `android/` or `ios/` platform projects; no signing config, keystore, or bundle process.
- Auth deep links: Supabase OTP/email redirects point at the web origin; native apps need app-link schemes (`capacitor://` / App Links / Universal Links) or an in-app browser strategy.
- Turnstile in a native webview: the design doc already flagged cross-origin native-vs-web Turnstile conflicts (esp. on `/delete-account`) — needs a strategy (external system browser for auth-critical flows, or native Turnstile handling).
- Stripe billing in native context: web Checkout works via in-app browser, but **Google Play / App Store policies restrict digital-goods purchases outside platform billing** — a policy decision (web-price linkouts vs Play Billing/RevenueCat) must be made before implementation. The design doc's original rejection of native apps cited exactly these costs.
- Safe-area insets, status bar, splash/icon assets, push notifications (if desired), `@capacitor/filesystem` for plan-file export.
- **Platform toolchains — verified 2026-12-23 on this machine (Windows 11):** Node 26.15.0 / npm 11.21.3 are present, but there is **no Java JDK, no `ANDROID_HOME`/`ANDROID_SDK_ROOT`, no `adb`, no Gradle, and no Android Studio/SDK installation** anywhere on the machine. Android build readiness is currently **zero** and requires a deliberate install (JDK + Android SDK + Android Studio, kept on `D:`, approval required). **iOS builds are impossible on this machine**: Xcode requires macOS, and no macOS host or CI runner has been set up — an iOS build path must be secured (macOS machine or hosted CI) before any iOS readiness claim.

### Dependencies
- Phase 2 complete (verified web build to wrap).
- User decisions: billing policy for app stores; auth deep-link strategy; iOS build path (macOS host vs hosted CI — none available today).
- Approval to install the Android toolchain (JDK/SDK/Android Studio) and Capacitor dependencies — all kept on `D:`.

### Priorities
1. Billing policy decision (blocking — it shapes auth and paywall UX). 2. Android toolchain install and verification (nothing is installed today). 3. Android wrapper. 4. iOS build-path decision (macOS host or CI), then iOS wrapper. 5. Platform-specific hardening.

### Actionable tasks
1. Decision memo: app-store billing compliance options with fees/policy trade-offs → lead approval.
2. Install and verify the Android toolchain (JDK, Android SDK, Android Studio; on `D:`), re-run the 2026-12-23 readiness check, and record results in PROGRESS.md. Decide the iOS build path (macOS host or hosted CI) — do **not** claim iOS readiness until that path exists and is verified.
3. Install Capacitor; `cap add android` (and `cap add ios` once its build path is secured) against the existing `dist/` output; keep all app logic in the shared React codebase.
4. Implement deep-link handling for Supabase auth redirects; verify OTP flows on device.
5. Implement the approved auth/billing navigation strategy (in-app browser vs system browser).
6. Add safe-area/status-bar styling; generate platform icons and splash screens from `public/icons/`.
7. Device QA matrix: signup → generate → activate → backup/restore → delete-account on at least one Android device and one iOS simulator/device via the secured build paths.

### Acceptance criteria
- `npm run build` produces one artifact consumed by both platform shells; **zero duplicated business logic**.
- Full CUJ smoke test passes on Android and iOS devices.
- Auth redirects and billing flows comply with the approved policy decision.
- IndexedDB persistence and offline queue behave correctly inside native webviews.

---

## Phase 4 — Production Testing and Launch

**Goal:** Execute the launch checklist and validate the production system end-to-end.

### Existing functionality
- [docs/launch-compliance.md](docs/launch-compliance.md) is a complete, ordered checklist: Supabase Pro upgrade, migrations, `pg_cron` confirmation, `private` schema exclusion, comped-email allowlist, custom SMTP + OTP templates, Turnstile widget/secret, Stripe live-mode products/webhooks/portal, edge-function secrets, Cloudflare Pages env vars, and an 8-step pre-launch smoke test.
- Four Edge Functions have local tests. The disposable database has migrations 0001-0005. Section 52 records local passes for Tests 5, 4 and 1 after migration 0005. Tests 2 and 3 passed earlier. Test 5 still awaits final verification. Verify the hosted configuration separately before cloud launch.

### Missing functionality / outstanding launch items
- Supabase Pro upgrade and production project (live change — requires approval).
- Verify the card-required 14-day trial in staging, including explicit consent, cancellation before conversion, successful conversion, failed payment and returning subscribers. Confirm release approval before any live billing.
- Stripe live-mode keys, price ID, webhook endpoint registration.
- Custom domain configuration and TLS verification.
- Privacy policy / terms of service / data-deletion disclosure pages (required for app stores and Stripe).
- Error monitoring and log retention beyond per-invocation Supabase logs.
- Backup/restore verification (Supabase Pro daily backups — verify restorability, not just existence).
- Load/rate-limit sanity check on generate-plan (Gemini quota + failed-attempt rate limiting under realistic concurrency).

### Dependencies
- Phases 1–2 complete (for web launch) or Phases 1–3 (for simultaneous app-store launch).
- All third-party accounts and payment of Supabase Pro / any store fees (user decisions).

### Priorities
1. Security re-verification post-Phase-1. 2. Production environment setup. 3. Staging dry-run of the full smoke test. 4. Launch.

### Actionable tasks
1. Re-audit deployed edge functions against the Phase 1 fixes (no dev-secret fallbacks reachable; generic error bodies confirmed).
2. Follow launch-compliance.md sections 1–7 exactly, recording each verified item in PROGRESS.md.
3. Run the section-8 smoke test on staging, fix findings via the one-issue workflow, then re-run.
4. Draft and publish privacy policy / terms; link from app and site.
5. Go/no-go review with metrics: error rates, generation success rate, webhook delivery success.

### Acceptance criteria
- Every launch-compliance.md item checked off with evidence recorded in PROGRESS.md.
- Full smoke test passes on production with Stripe live mode.
- Zero open P0/P1 defects; monitoring in place; backups verified restorable.

---

## Phase 5 — Post-Launch Feature Expansion

**Goal:** Expand the product using the design doc's explicit non-goals as the backlog well, prioritized by live usage data.

### Existing functionality (foundation to build on)
- Everything from Phases 1–4. The blueprint schema, plan document model, sync outbox, and subscription plumbing all extend cleanly to new features.
- **Local exercise logging already ships** (IndexedDB `exercise_logs` store, set completion, rest timer, session resume, Stats tab, volume totals, JSON-backup inclusion) — cloud sync below builds on this rather than starting from scratch.

### Missing functionality (candidate backlog — all are Step 3+ non-goals in the approved design)
- **Cloud synchronization of exercise logs** — the natural step 3. Logging is local-only today; the remaining work is a server `workout_logs` table + RLS (new migration, approval-gated), new outbox op types and flush support, cloud restore of logs with conflict rules, verification of log-to-plan associations after conflicts (supported guest promotions and merges already transfer logs, and cloud restore retains local log records), and richer Stats built on synced history. Cross-device loss of logged sessions is the user-visible gap being closed.
- Standalone social sign-in is outside the email and password account policy.
- Annual billing interval and/or multi-tier plans (schema currently assumes single monthly Pro price).
- Additional options flagged as non-goals: 45-min sessions, "Prefer not to say" sex option, CrossFit/HYROX modalities.
- Nutrition / calorie tracking.
- App-store-native billing implementation if the Phase 3 policy decision deferred it.

### Dependencies
- Live usage and analytics data to prioritize (do not guess).
- Schema migrations for any new persisted entity (approval-gated, same workflow as Phase 1 fixes).
- Any store-billing work depends on the Phase 3 policy decision.

### Priorities (proposed, to be re-validated with data)
1. Cloud sync of the existing local exercise logs (completes a shipped feature rather than building a new one — highest engagement value). 2. Annual billing tier. 3. Remaining options/modalities and nutrition.

### Actionable tasks
1. Define a Step 3 design doc mirroring the `docs/designs/` format for the first chosen feature; get approval before implementation.
2. Follow the same incremental workflow: one feature per approved unit, full gate suite, PROGRESS.md updates.
3. Extend the shared Zod plan-schema only via additive, versioned changes that preserve the four-week program contract — every plan, feature, and test assumes exactly four consecutive weeks.

### Acceptance criteria
- Each feature ships behind its own design-doc approval, with regression tests proving four-week plans, offline behavior, and sync guarantees are unbroken.
- No feature fragments the shared codebase or platform parity achieved in Phase 3.

---

## Summary of gates between phases

| Gate | Requires approval? | Notes |
|---|---|---|
| Remaining repairs (Phase 1) | Per issue or approved batch | See PROGRESS.md for the latest status |
| Breaking dependency upgrades (#15/#16) | Yes | The 2 critical (Vitest/Tinypool) + 2 high (jsdom/parse5) findings are **P1** per lead feedback; 7 moderate findings + deprecated deps stay lower priority. npm proposes Vitest 5.x / jsdom 31.x — approval still required |
| Disposable Supabase integration stack (Phase 2) | Yes | Never touches production projects |
| Capacitor installation + platform projects (Phase 3) | Yes | Includes billing-policy decision |
| Supabase Pro upgrade, Stripe live keys, deployment (Phase 4) | Yes | All live changes |
| Merging any phase into `main` | Yes | Work stays on `development/block12-repair` until then |
