# Block12 AI Workout Planner — Steps 1 & 2: PWA Auth, Cloud Sync, Stripe Billing & AI 4-Week Program Onboarding

**Author:** billy6006
**Date:** 2026-12-09
**Status:** Original approval retained for historical reference. The B12-03 owner decision supersedes guest access and the link between workspace ownership and Pro status.

> **Account policy** — Require an email and password account for both Free and Pro. Every signed-in user works in their own account workspace. Preserve local history across sign-out and keep legacy guest data separate until explicitly migrated. The original guest flows and sign-out clearing instructions below describe the earlier design. See ROADMAP.md, Phase 2A, and PROGRESS.md section 59.

## Overview & Goals

Block12 AI Workout Planner is a mobile-friendly, installable Progressive Web App (PWA) hosted on **Cloudflare Pages** using React 19, TypeScript, Vite 6, and Tailwind CSS v4 (`vite-plugin-pwa`). It guides lifters through a 9-step onboarding intake to build an individualized 4-week resistance training program across iOS, Android, and desktop browsers.

This design specifies **Steps 1 & 2** end-to-end: offline-first workspace storage, Supabase account authentication, Cloud Backup and Restore, monthly Stripe billing, and Free vs. Pro AI plan onboarding. Workout session logging (`workout_logs`, set/rep tracking, and post-workout sync) is explicitly deferred to **Step 3**; Step 2 ends once a validated 2–3 phase blueprint is stamped into a 4-week plan document and activated.

*   **Zero-account offline Free Copy-Paste tier:** Visitors complete the entire 9-step intake and generate, import, preview, and activate 4-week programs offline inside browser `IndexedDB` without creating an account, incurring zero backend calls or database cost.
*   **Pro Stripe tier (One-Tap AI + Cloud Backup & Restore):** Verified users purchase a monthly **Stripe** subscription to unlock multi-device Cloud Backup/Restore in Supabase Postgres and One-Tap AI generation via Gemini 2.5 Flash (up to **3 plans per Stripe billing cycle**).
*   **Consistent offline-first PWA architecture:** Browser `IndexedDB` stores `profiles` and `plans` symmetrically with Supabase Postgres `JSONB` tables, backed by a Service Worker app-shell cache with zero external CDN imports in `dist/`.
*   **Safe quota, cancellation, and account deletion guarantees:** AI generation credits are protected by a 180-second atomic Postgres lease with failed-attempt rate limiting, returning users get an explicit merge picker when cloud and local plans diverge, and deleting an account automatically cancels any active Stripe subscription before purging Supabase Auth and user data.

## Non-Goals

*   Step 3 workout session logging (`workout_logs`, set/rep completion records, and post-workout sync triggers).
*   Native mobile app-store builds or billing (Android `.aab`/Google Play Billing, iOS App Store, Capacitor, or RevenueCat).
*   Google Sign-In or other social OAuth providers in Step 1.
*   Legacy manual owner-approval workflows (`approval-script/Code.gs` and `approvedUsers` whitelists).
*   Annual Stripe billing intervals or multi-tier plans in v1 (single monthly Pro price only).
*   `45 min` session length option, `Prefer not to say` sex option, CrossFit / HYROX lifting modality, and nutrition or calorie tracking.

## Open Questions

None — all Step 1 & 2 architecture, hosting (Cloudflare Pages), and billing (Stripe monthly subscription) decisions are resolved.

## Critical User Journeys (CUJs)

### CUJ 1: Free User Completes Onboarding and Activates a Copy-Paste Plan Offline

*   **Given:** A new visitor opens the Block12 PWA with no account. Once the PWA shell is cached, Block12 needs no network connection for onboarding; internet access is needed only in the external AI chat app.
*   **When:** The visitor bypasses `"Already have an account? Sign in"`, completes the 9-screen intake (reloading the browser tab mid-way), copies the generated prompt into an external AI chatbot, returns, taps `"Paste from Clipboard"` (or pastes into the text box and uses `"Copy Fix Prompt"` once if the chatbot added invalid formatting), and taps `"Activate Plan"` on Plan Preview.
*   **Then:** Prior intake answers persist across page reloads in `IndexedDB` (`guest` scope), the pasted 2–3 phase blueprint is validated and stamped once into 4 immutable weeks with stable UUIDs, the plan becomes active locally, and the header badge shows `"Saved on this device only"` with zero network requests to Supabase.

### CUJ 2: Free User Upgrades to Pro, Verifies Email via OTP, Subscribes via Stripe, and Generates a One-Tap AI Plan

*   **Given:** A visitor has an active local plan in the `guest` IndexedDB scope and chooses to upgrade to Pro.
*   **When:** The user creates an Email/Password account protected by Cloudflare Turnstile, confirms their email via 6-digit OTP in-app (or taps `"Wrong email? Edit & resend"` before verifying), reviews the upfront Pro disclosure, completes monthly Stripe Checkout and returns to `/pro/success?session_id=...`, sees the upfront 1-credit notice, and taps One-Tap Generate. (If Stripe Checkout is abandoned, the user remains in local `guest` scope and may retry checkout, sign out, or delete the unpaid account.)
*   **Then:** After `/pro/success` (`stripe-billing` reconcile with `session_id`, or `stripe-webhook`) confirms the active Stripe subscription, a single-transaction IndexedDB promotion moves `guest` records into `users/${userId}`. On generation, `generate-plan` verifies the JWT and `private.subscriptions` row, acquires 1 of 3 billing-cycle lease slots, calls Gemini 2.5 Flash, persists the validated blueprint into `pending_preview` in `IndexedDB`, and opens Plan Preview. Activating the plan archives the prior active plan and enqueues profile and plan backup via the Sync Outbox.

### CUJ 3: Returning Pro User Signs In on a New Device or Browser Containing Local Guest Data

*   **Given:** A returning user with an existing Supabase account opens Block12 on a second phone or browser, creates a local `guest` plan, and taps `"Already have an account? Sign in"`.
*   **When:** The user signs in with email and password and the client queries `public.get_pro_quota_status()` (triggering `stripe-billing` reconciliation once if status is `'none'`) while inspecting local `guest` state.
*   **Then:** If `status` is `'active'` or `'in_grace_period'` and `has_active_cloud_data` is true, the app displays a 2-option merge picker (`"Keep Cloud Plan (Week X of 4)"` vs. `"Keep Local Plan on This Device"`), preserves both plans by archiving the unselected plan, and loads the selected workspace into `users/${userId}`. If `status` is `'expired'` (Canceled Pro), sign-in skips Cloud Restore without overwriting `guest`, preserves local `guest` access, and displays `"Cloud backup paused — renew Pro to sync & restore"`.

### CUJ 4: Canceled Pro User Finishes Active Plan Offline and Either Renews or Deletes Account

*   **Given:** A Pro subscriber cancels their subscription in the Stripe Customer Portal (`cancel_at_period_end = true`) and their current billing period ends.
*   **When:** The user opens the PWA offline to follow their active plan, later attempts a sync while canceled, and eventually chooses either to renew via Stripe Checkout or permanently delete their account (in `/settings` or `/delete-account`).
*   **Then:** While canceled, the active on-device plan continues working offline and cloud backups stay retained in Postgres, while Cloud Sync pauses with `"Cloud backup paused — renew Pro to sync & restore"`. Renewing in Stripe resumes sync once `stripe-webhook` or `stripe-billing` updates `private.subscriptions`. Requesting account deletion requires `< 5 min (300s)` password or 6-digit OTP authentication; `delete-account` cancels any active or past-due Stripe subscription automatically before deleting `auth.users` and cascading Postgres profile, plan, subscription, and idempotency rows.

### CUJ 5: Pro User Recovers a Forgotten Password via 6-Digit OTP

*   **Given:** A returning user forgets their password on any device (on `/auth` or `/delete-account`).
*   **When:** The user requests a password reset, enters the 6-digit recovery OTP sent through custom SMTP, and submits a new password on the same screen.
*   **Then:** Supabase Auth verifies the 6-digit recovery token directly inside the SPA (`verifyOtp` + `updateUser`) without fragile cross-app redirect links, issues a fresh session with a `< 5 min (300s)` `recovery` `amr` claim, and resumes normal Pro or deletion access.

## Technical Plan (Architecture)

### 1. System Architecture Overview

Block12 separates offline client execution from Pro cloud services across three layers: the Cloudflare Pages PWA client, a consolidated Supabase backend, and external billing/AI/email integrations. Free visitors operate solely inside the browser tier, while verified Pro subscribers activate Supabase Auth, Postgres `JSONB` backup, Stripe billing, and server-side Gemini 2.5 Flash generation.

```mermaid
flowchart TD
    subgraph client["Browser PWA (Cloudflare Pages / React 19 / Vite 6 / Tailwind v4)"]
        ui["Intake, Plan Preview, Auth & /delete-account UI"]
        sw["Service Worker Offline App Shell (vite-plugin-pwa)"]
        zod["Shared Zod v4 ESM Schema & 4-Week Stamper"]
        idb["Partitioned IndexedDB (guest vs. users/${userId})"]
        outbox["Ordered Sync Outbox"]
    end

    subgraph supabase["Supabase Backend"]
        auth["Supabase Auth (Email/Password + 6-Digit OTP + Turnstile)"]
        pg["Postgres (public RLS + service_role RPC wrappers + private.* tables)"]
        ef_gen["Edge Function: generate-plan"]
        ef_bill["Edge Function: stripe-billing (checkout/portal/reconcile)"]
        ef_wh["Edge Function: stripe-webhook"]
        ef_del["Edge Function: delete-account"]
    end

    subgraph external["External Services"]
        stripe["Stripe Billing (Checkout, Customer Portal & Webhooks)"]
        gemini["Gemini 2.5 Flash API (@google/genai)"]
        smtp["Custom SMTP Provider (Paid tier pre-launch)"]
        turnstile["Cloudflare Turnstile CAPTCHA"]
    end

    sw --> ui
    ui --> zod
    ui --> idb
    ui --> outbox
    auth <--> turnstile
    auth -->|"6-Digit OTP Verification & Recovery"| smtp
    outbox -->|"Pro Sync RPCs (sync_profile, sync_plan_*)"| pg
    ui -->|"Checkout / Portal / Cooldown Reconcile"| ef_bill
    ef_bill --> stripe
    ef_bill -->|"service_role RPCs -> private.subscriptions"| pg
    stripe -->|"Webhook Events"| ef_wh
    ef_wh -->|"service_role RPCs -> private.subscriptions"| pg
    ui -->|"JWT + Idempotency-Key"| ef_gen
    ef_gen -->|"Lease, Rate Limit & Audit RPCs"| pg
    ef_gen -->|"Normalized JSON Schema"| gemini
    ui -->|"Recent Password/OTP/Recovery JWT (amr < 300s)"| ef_del
    ef_del -->|"Cancel active Stripe sub first"| stripe
    ef_del -->|"service_role deleteUser"| auth
```

### 2. Partitioned Offline-First Storage (`IndexedDB`) and Service Worker App Shell

All local client data lives in one browser **`IndexedDB`** database (`block12_workspace`, managed via `idb`) partitioned strictly by workspace key (`guest` vs. `users/${userId}`) so Free data never leaks across authenticated accounts. Using browser `IndexedDB` provides ACID transactions natively without custom file-swap recovery or native SQLite binaries, while `vite-plugin-pwa` caches all local JS/CSS/HTML assets in a Service Worker so the app opens and functions offline.

*   **`guest` scope:** Active workspace for zero-account Free users.
*   **`users/${userId}` scope:** Isolated workspace per authenticated Supabase user ID.

Object stores mirror cloud aggregate boundaries (`workout_logs` deferred to Step 3):

*   `profiles`: `keyPath: 'scope'`; stores step-persisted `intakeDraft` or validated `intake`, `activePlanId`, `syncVersion`, and `schemaVersion`.
*   `plans`: `keyPath: ['scope', 'id']` (plus `by_scope` index); stores stamped immutable 4-week plan documents (`{ ...plan, scope }`) with `syncVersion`.
*   `outbox`: Auto-incrementing pending sync queue items (`upsert_profile`, `upsert_plan`, `activate_plan`, `delete_plan`) indexed by `scope`, plus `status` (`'pending' | 'dead_letter'`).
*   `in_flight_generation`: `keyPath: 'scope'`; persisted *before* dispatching `POST /functions/v1/generate-plan` with `idempotencyKey`, `requestId`, and `expiresAt` so tab refreshes or network drops recover within the 15-minute server replay window. Preserved across offline cold boots and cleared on writing `pending_preview`, hitting a terminal non-network error, or passing 15-minute expiry.
*   `pending_preview`: `keyPath: 'scope'`; stores the HTTP 200 validated blueprint immediately upon receipt *before* navigating to Plan Preview.
*   `meta`: `keyPath: 'scope'`; stores `{ scope, promotion_complete }`.

### 3. Auth Lifecycle, Offline Session Resilience, and Workspace Transitions

*   **Persistent offline session:** `@supabase/supabase-js` stores tokens in browser `localStorage` with `detectSessionInUrl: false`. Startup invokes `startAutoRefresh()` immediately when `navigator.onLine && document.visibilityState === 'visible'` and rebinds it to browser `online` and `visibilitychange` events. Offline launches hydrate cached session state and `IndexedDB` without blocking on `getUser()`.
*   **Email verification *before* checkout (`enable_confirmations = true`):** Custom SMTP uses a paid provider (clearing Resend's 100/day ceiling before public launch) alongside configured Supabase Auth `[auth.rate_limit]` bounds. Both signup confirmation and password recovery issue 6-digit OTPs verified in-app via `verifyOtp()`, eliminating cross-tab redirect issues and guaranteeing verified emails before Stripe Checkout opens (with an unauthenticated `"Wrong email? Edit & resend"` action returning to the signup form before verification). Cloudflare Turnstile (`[auth.captcha] enabled = true`) protects signup, sign-in, OTP resend, and password reset endpoints uniformly across `/auth` and `/delete-account`.
*   **Workspace transition rules:**
    *   **Guest to new Pro sign-up:** Promotes `guest` only *after* Stripe Checkout completes and `private.subscriptions` reflects `'active'` (abandoned checkouts stay in local `guest` with options to retry checkout, sign out, or delete the unpaid account). Promotion copies `guest` profile and plans into `users/${userId}` inside one `IndexedDB` transaction, sets `promotion_complete = true`, deletes `guest`, and enqueues cloud sync.
    *   **Returning Pro sign-in with local guest data:** Sign-in queries `public.get_pro_quota_status()` first. If `status === 'none'` (never-hydrated user), the client calls `reconcileSubscription()` once and re-checks. If `status === 'expired'` (Canceled Pro), the client bypasses Cloud Restore, preserves `guest`, and displays `"Cloud backup paused — renew Pro to sync & restore"`. If `status` is `'active'` or `'in_grace_period'` and cloud data exists alongside non-empty `guest` data, the app presents a 2-option picker (`"Keep Cloud Plan (Week X of 4)"` vs. `"Keep Local Plan on This Device"`): `"Keep Cloud Plan"` archives local plans alongside cloud state via `'upsert_plan'` while loading cloud's active plan; `"Keep Local Plan"` first fetches cloud `user_profiles.sync_version` and archives existing cloud active plans before flushing `'activate_plan'` so monotonic checks never conflict.
    *   **Sign-out:** If `outbox` has pending items, prompt `"Sync now"` / `"Sign out anyway"` / `"Cancel"`. Completing sign-out calls `supabase.auth.signOut({ scope: 'local' })` and clears the active `users/${userId}` IndexedDB records so shared browsers never cross-contaminate health data.

### 4. Ordered Sync Outbox, Cloud Restore, and Postgres `JSONB` Symmetry

Cloud backup triggers on **plan save/import**, **archived plan deletion**, and **profile updates** (workout-finish sync is deferred to Step 3), as well as browser `online` and `visibilitychange` reconnect events when items remain queued.

*   **1:1 mapping:** IndexedDB `profiles` and `plans` map 1:1 to `public.user_profiles` and `public.plans`.
*   **Typed RPC flush order & monotonic versioning:** PostgREST returns `200 []` (not `403`) on RLS-filtered reads, and standard `RAISE EXCEPTION` returns `400` (not `409`). Therefore, outbox writes call four `SECURITY DEFINER` RPCs (`public.sync_profile`, `public.sync_plan_upsert`, `public.sync_plan_activation`, `public.sync_plan_delete`) returning typed JSONB discriminators (`'ok'`, `'stale_version'`, or `'pro_lapsed'`). When no cloud row exists yet, `p_expected_sync_version = 0` inserts with `sync_version = 1` (`stale_version` is returned only when `row.sync_version !== p_expected_sync_version` or a concurrent first-insert race occurs). Inside `sync_plan_activation`, pruned archived plans delete *before* upserting new plans (20-plan trigger), and `public.plans` upserts *before* updating `user_profiles.active_plan_id` (`fk_active_plan`). On `'stale_version'`, the client halts the flush and runs `restoreCloudWorkspace(userId)`.
*   **Client-side 20-plan cap:** Before activating or archiving a plan, the client enforces the 20-plan limit locally (offering user-triggered `"Delete archived plan"` and pruning the oldest archived plan by `updatedAt ASC` ahead of inserting the 21st plan).
*   **Error routing by status class:**
    *   Network errors (`TypeError`) and HTTP `5xx` remain queued for exponential backoff retry (`[2s, 5s, 15s, 45s, 120s]`, ±20% jitter, max 5 auto-retries per pass).
    *   HTTP `401` transitions the outbox to non-destructive `paused_needs_reauth` (`"Sign in again to resume backup"`).
    *   `'pro_lapsed'` or HTTP `403` triggers one `reconcileSubscription()` call (subject to a 60-second Postgres cooldown) before entering `paused_pro_lapsed` (`"Cloud backup paused — renew Pro to sync & restore"`).
    *   Other HTTP `4xx` validation errors move the offending entry to `'dead_letter'` so subsequent valid items still sync.
*   **UI sync badges:** Settings and plan headers show `"Saved on this device only"`, `"Backed up"`, `"Saved on device · Waiting to back up"`, or `"Cloud backup paused — renew Pro to sync & restore"` (or `"Sign in to resume"`).

### 5. Supabase Postgres Data Model and Pro-Gated RLS

Three user-facing tables reside in `public` with Pro-gated RLS, while five backend-managed tables live in a **non-exposed `private` schema** with zero PostgREST `anon` or `authenticated` privileges. Because `@supabase/supabase-js` PostgREST rejects non-exposed schemas (`PGRST106`), all Edge Function reads/writes to `private.*` execute through `service_role`-only `SECURITY DEFINER` RPC wrappers in `public` (`REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT EXECUTE TO service_role;`). Every `JSONB` payload column is bounded at 256 KiB (`262,144` bytes), a trigger caps `public.plans` at 20 rows per user, and a daily `pg_cron` job prunes expired TTL tables:

| Schema & Table | Key Columns & Types | Constraints & Cascade Rules | Purpose |
| :--- | :--- | :--- | :--- |
| `public.user_profiles` | `user_id` (`uuid` PK), `active_plan_id` (`uuid` nullable), `sync_version` (`int`), `profile_data` (`jsonb`), `updated_at` (`timestamptz`) | FK `user_id -> auth.users(id) ON DELETE CASCADE`; FK `active_plan_id -> plans(id) ON DELETE SET NULL`; `octet_length(profile_data::text) <= 262144` | Cloud mirror of local profile & intake |
| `public.plans` | `id` (`uuid` PK), `user_id` (`uuid`), `origin` (`free_copy_paste` \| `pro_ai`), `status` (`active` \| `archived`), `sync_version` (`int`), `schema_version` (`int`), `plan_data` (`jsonb`), `created_at` (`timestamptz`), `updated_at` (`timestamptz`) | FK `user_id -> auth.users(id) ON DELETE CASCADE`; `octet_length(plan_data::text) <= 262144`; max 20 rows per `user_id` trigger | Cloud mirror of stamped 4-week plans |
| `public.plan_reports` | `id` (`uuid` PK), `user_id` (`uuid` nullable), `plan_id` (`uuid` nullable), `reason_code` (`unsafe_exercise` \| `broken_structure` \| `wrong_equipment` \| `other`), `note` (`text <= 500`), `schema_version` (`int`), `created_at` (`timestamptz`) | FK `user_id -> auth.users(id) ON DELETE SET NULL`; no FK on `plan_id`; max 10 inserts per `user_id` per 24h trigger; Pro RLS `INSERT` only | Pro AI output moderation audit log |
| `private.subscriptions` | `user_id` (`uuid` PK), `stripe_customer_id` (`text` nullable), `stripe_subscription_id` (`text` nullable), `status` (`active` \| `in_grace_period` \| `expired`), `cancel_at_period_end` (`bool`), `period_start` (`timestamptz` nullable), `period_end` (`timestamptz` nullable), `effective_expires_at` (`timestamptz` nullable), `billing_root_hash` (`text` nullable), `last_event_created` (`bigint`), `synced_at` (`timestamptz` nullable) | FK `user_id -> auth.users(id) ON DELETE CASCADE`; negative cache (`status = 'expired'`, `synced_at = now()`) enforces 60s Stripe reconcile cooldown | Authoritative Stripe subscription cache |
| `private.pro_quota_reservations` | `id` (`uuid` PK), `billing_root_hash` (`text`), `period_start` (`timestamptz`), `period_end` (`timestamptz`), `idempotency_key` (`text UNIQUE`), `status` (`reserved` \| `committed` \| `released`), `lease_expires_at` (`timestamptz`), `created_at` (`timestamptz`) | Pseudonymized (zero direct PII); **not** cascaded on user deletion; `UNIQUE (idempotency_key)`; 180s lease expiry; purged by `pg_cron` 7 days past `period_end` | Atomic 3-plan cycle counter and `'released'` failure rate-limit log tied to Stripe subscription |
| `private.pro_generation_idempotency` | `idempotency_key` (`text` PK), `user_id` (`uuid`), `response_payload` (`jsonb`), `expires_at` (`timestamptz`) | FK `user_id -> auth.users(id) ON DELETE CASCADE`; 15-min TTL (`expires_at > now()`); purged by `pg_cron` | Replay cache purged on account deletion |
| `private.generation_audit` | `request_id` (`text` PK), `billing_root_hash` (`text` nullable), `status` (`text`), `error_code` (`text` nullable), `stripe_status` (`text` nullable), `quota_transition` (`text` nullable), `gemini_finish_reason` (`text` nullable), `thoughts_tokens` (`int` nullable), `output_tokens` (`int` nullable), `hop_latencies_ms` (`jsonb` nullable), `schema_version` (`int`), `created_at` (`timestamptz`) | Pseudonymized (zero direct PII); 90-day TTL purged by `pg_cron` | Post-incident diagnostic log |
| `private.stripe_webhook_events` | `event_id` (`text` PK), `event_type` (`text`), `stripe_subscription_id` (`text` nullable), `status_after` (`text` nullable), `received_at` (`timestamptz`) | Deduplicated atomically inside `service_apply_stripe_webhook`; 90-day TTL purged by `pg_cron` | Stripe billing & refund webhook audit log |

**Pro-Gated RLS & RPCs:** Because `[auth.email] enable_confirmations = true` ensures verified emails, RLS policies on `public.user_profiles` and `public.plans` require `auth.uid() = user_id` and `private.has_active_pro(auth.uid())`. `public.plan_reports` permits `INSERT` only when `auth.uid() = user_id AND private.has_active_pro(auth.uid())`, denying `SELECT`/`UPDATE`/`DELETE`. `public.get_pro_quota_status()` (`SECURITY DEFINER`) returns `{ status, remaining_plans, reserved_plans, period_end, cancel_at_period_end, has_active_cloud_data, active_plan_activated_at }` without exposing `billing_root_hash` or `private.*`.

### 6. Stripe Billing, Lease-Based Quota, and Pro Generation Flow

*   **Single Monthly Stripe Price & Checkout/Portal:** v1 configures one recurring monthly Stripe Price (`STRIPE_PRO_MONTHLY_PRICE_ID`), so `period_start..period_end` maps 1:1 to one billing cycle. `stripe-billing` creates/reuses Stripe Customers (persisting `stripe_customer_id` into `private.subscriptions` with `synced_at = NULL` so `/pro/success` never stalls on negative cache), starts Checkout (`client_reference_id = uid`, `metadata`, `subscription_data.metadata`), opens Billing Portal sessions, and runs `reconcile` (bypassing the 60s cooldown once when verifying a paid `session_id` whose `client_reference_id === uid`).
*   **Webhook event mapping:** `stripe-webhook` validates `Stripe-Signature`, resolves `user_id` via subscription/session metadata or indexed customer/subscription lookup, and executes `public.service_apply_stripe_webhook(...)` atomically (`event.id` dedup + `event.created >= last_event_created` check + `private.subscriptions` upsert):
    *   `checkout.session.completed`: fetches `stripe.subscriptions.retrieve`, skips `'incomplete'`, persists `stripe_customer_id`, `stripe_subscription_id`, `billing_root_hash`, and `'active'`.
    *   `customer.subscription.created` / `updated` / `invoice.paid`: maps Stripe `'active'` / `'trialing'` -> `'active'` (`effective_expires_at = current_period_end`), `'past_due'` -> `'in_grace_period'` (`current_period_end + interval '3 days'`), `'canceled'` / `'unpaid'` / `'incomplete_expired'` -> `'expired'`.
    *   `customer.subscription.deleted`: `'expired'`.
    *   `invoice.payment_failed`: `'in_grace_period'` while `next_payment_attempt !== null`, else `'expired'`.
    *   `charge.refunded`: `'expired'` on full refund (`charge.amount_refunded >= charge.amount`); partial refunds leave status unchanged.
*   **Hashed Stripe subscription quota key & date-window counting:** `billing_root_hash` is computed server-side as lowercase hex `HMAC-SHA256(BILLING_HASH_HMAC_SECRET, stripe_subscription_id)`. Inside an advisory lock on `hashtextextended(billing_root_hash, 0)`, `public.service_reserve_pro_quota_lease` counts active-cycle rows from `period_start - interval '5 minutes'` (clock-jitter buffer) against `private.subscriptions`:
    *   Checks `'released'` failure throttles for `billing_root_hash`: max **5 failed attempts/hour** and max **10 failed attempts/billing cycle**.
    *   Checks `idempotency_key`: `'released'` -> `key_already_released` (`409`, caller must mint fresh `Idempotency-Key` on retry); active `'reserved'` -> `in_flight` (`409 Retry-After: 5`); expired `'reserved'` -> reclaim in place if active count `< 3`; `'committed'` -> `'replay'` serving `private.pro_generation_idempotency` if unexpired.
    *   Otherwise verifies `< 3` committed + active reserved rows in the current cycle window and inserts `'reserved'` expiring in **180 seconds**. Guarded commit requires `status = 'reserved' AND lease_expires_at > now()`.
*   **Ordered `generate-plan` Edge Function pipeline:** All 4 Edge Functions set `verify_jwt = false` in `supabase/config.toml` and verify JWTs via `supabase.auth.getUser(token)`:
    1. Validate request payload size (`<= 16,384` bytes -> `413`), `Idempotency-Key` (`400`), `IntakeSchema` (`400`), and `supportedSchemaVersion === 1` (`426 Upgrade Required` before touching quota).
    2. Verify Supabase user via `getUser(token)` (`401`).
    3. Check `public.service_check_idempotency(key, uid)` (`expires_at > now()`).
    4. Resolve active/grace-period `private.subscriptions` window (or Postgres-throttled Stripe `subscriptions.list` cold-miss refresh writing negative `'expired'` cache on miss -> `403 pro_required`).
    5. Acquire atomic 180s lease via `public.service_reserve_pro_quota_lease` (re-checking idempotency cache on `'replay'`; returning `409`/`429` otherwise).
    6. Call Gemini 2.5 Flash (`thinkingBudget: 0`, `maxOutputTokens: 8192`) with normalized JSON Schema under a **90s `AbortController` timeout**, wrapping `injuries` in `<user_injuries>` delimiters.
    7. Verify `finishReason === 'STOP'`, `BlueprintSchema`, and `validateBlueprintInvariants()`. On pass, commit lease (aborting with `504 lease_expired` if 0 rows committed), save 15-min idempotency cache, and log `private.generation_audit`; on failure, mark `'released'` and log `private.generation_audit`.

```mermaid
sequenceDiagram
    participant App as PWA Client
    participant Edge as Edge: generate-plan
    participant DB as Postgres (via service_role RPCs)
    participant Stripe as Stripe API
    participant AI as Gemini 2.5 Flash

    App->>App: Persist in_flight_generation in IndexedDB & show 1-credit disclosure
    App->>Edge: POST /functions/v1/generate-plan (JWT, X-Request-Id, Idempotency-Key, intake)
    Edge->>Edge: 1. Check size (413), Key (400), Intake (400) & supportedSchemaVersion (426)
    Edge->>Edge: 2. auth.getUser(JWT) (401)
    Edge->>DB: 3. service_check_idempotency(key, uid)
    Edge->>DB: 4. service_get_subscription(uid)
    alt Cache miss or stale (synced_at > 60s ago)
        Edge->>Stripe: List active customer subscriptions
        Stripe-->>Edge: Active/past_due OR none (write negative cache)
        Edge->>DB: service_upsert_subscription(...)
    end
    Edge->>DB: 5. service_reserve_pro_quota_lease (5/hr, 10/cycle, count < 3)
    alt Active duplicate key reserved
        Edge-->>App: 409 Conflict (Retry-After: 5)
    else Lease acquired
        Edge->>AI: 6. generateContent (90s AbortController, thinkingBudget: 0, normalized JSON Schema)
        alt Valid STOP + Zod + Plan Invariants within 180s
            Edge->>DB: 7a. Guarded commit, save 15m cache, audit
            Edge-->>App: 200 OK (validated 2-3 phase blueprint)
            App->>App: Save pending_preview in IndexedDB, clear in_flight_generation
            App->>App: Open Plan Preview (Activate vs. Discard)
        else Timeout, MAX_TOKENS, SAFETY, Zod, or Invariant fail
            Edge->>DB: 7b. Release lease ('released') & write audit
            Edge-->>App: 502/504 Error + X-Request-Id Support Reference (no credit lost)
        end
    end
```

### 7. Shared Contract, 2–3 Phase Blueprint Stamping, and Free Copy-Paste Fix-Prompt Recovery

*   **Shared zero-DOM ESM contract vs. client-only modules:** One zero-DOM Zod v4 module directory lives inside `supabase/functions/_shared/plan-schema/` (so Supabase Edge Runtime Docker containers mount it natively and Vite aliases `@block12/plan-schema` directly to it). It holds strictly `IntakeSchema`, `BlueprintSchema`, `normalizeBlueprintJsonSchema()`, `validateBlueprintInvariants()`, and `SCHEMA_VERSION = 1`. Client-only 4-week stamping (`src/plans/planDocument.ts`), prompt builders (`src/plans/promptBuilder.ts`), and Free Copy-Paste parser (`src/plans/pasteExtractor.ts`) live in `src/plans/` so Deno never imports browser code.
*   **Compact phases & once-at-save stamping:** AI outputs 2–3 multi-week phases (`sessions` + plain-text `progressionNote` strings). On `"Activate Plan"`, `stampBlueprintToPlanDocument()` expands phases once into 4 immutable weeks with stable UUIDs and archives any prior active plan.
*   **Free Copy-Paste UX & recovery:**
    *   Primary UI labels say `"AI Workout Text"` instead of `"JSON"` or `"markdown fences"`, placing `.json`/`.txt` upload behind `"Import a saved plan file"`.
    *   Prompts embed sentinel `[BLOCK12_PROMPT_V1]` inside instructions (and tell the AI not to echo that marker) so pasting back the unedited prompt classifies reliably as `repasted_prompt` before JSON block extraction runs.
    *   Parser caps UTF-8 size at **102,400 bytes**, strips chatter and markdown fences, validates Zod + contiguous Week 1–4 invariants, offers 1-tap **`"Copy Fix Prompt"`** (`"Paste this fix message into the SAME chat."`), and reveals `"Start a fresh chat"` / `"Try another AI app"` after 2 failed fix-prompt attempts. Reporting a Free plan discards locally without calling Postgres.

### 8. Unified Account Deletion (`delete-account` Edge Function + `/settings` & `/delete-account` Route)

In-app `/settings` and standalone `/delete-account` share one SPA deletion flow inside the Cloudflare Pages web app:

1. Require fresh authentication via password sign-in or 6-digit OTP recovery completed within `< 5 min (300s)`, plus confirmation acknowledging immediate termination of Pro access.
2. `delete-account` validates the user via `supabase.auth.getUser(token)` (`401`), verifies decoded JWT `amr` contains `password`, `otp`, or `recovery` with Unix-second timestamp `< 300s` old (`403 { error_code: 'reauth_required' }` if stale), and queries `service_get_subscription(uid)` for `stripe_subscription_id`.
3. If an active or past-due Stripe subscription exists, `delete-account` calls `stripe.subscriptions.cancel(stripe_subscription_id)` first. If Stripe responds that the subscription is already canceled (`resource_missing` / already canceled), deletion proceeds; any other Stripe API error aborts with `502 { error_code: 'billing_cancel_failed' }` and links to Stripe Customer Portal so no silent billing continues after account removal.
4. `delete-account` executes `supabase.auth.admin.deleteUser(uid)` via `service_role`. Postgres `ON DELETE CASCADE` removes `public.user_profiles`, `public.plans`, `private.subscriptions`, and `private.pro_generation_idempotency`; `public.plan_reports.user_id` becomes `NULL`; pseudonymized `private.pro_quota_reservations` and `private.generation_audit` keep `billing_root_hash` until `pg_cron` TTL cleanup. Client clears IndexedDB `users/${userId}` and calls `supabase.auth.signOut({ scope: 'local' })`.

### 9. Responsive Mobile PWA and Cloudflare Pages Delivery Layer

Built mobile-first (`360px`–`430px` primary thumb layout scaling cleanly to tablet/desktop), the PWA bundles Tailwind CSS v4 with zero third-party script or font CDNs in `dist/` (lazy-loading only Cloudflare Turnstile on `/auth` and `/delete-account` when online), uses `viewport-fit=cover, interactive-widget=resizes-content` for soft keyboards, precaches all app assets via `vite-plugin-pwa`, provides `public/_redirects` (`/* /index.html 200`) for Cloudflare Pages SPA routing (`/`, `/intake`, `/generate`, `/preview`, `/plan`, `/settings`, `/auth`, `/pro`, `/pro/success`, `/delete-account`), and supports installability via `manifest.webmanifest`.

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative 1: Mutating the Legacy `public/index.html` Prototype

*   **Pros:** Reuses early single-file prototype markup without greenfield Vite setup.
*   **Cons:** Depends on external CDNs that fail offline, mixes third-party program text into client bundles, hardcodes calendar rules, and lacks TypeScript/Zod contracts or PWA Service Worker tooling.
*   **Reason for Rejection:** A React 19 + Vite 6 + TypeScript PWA supports offline `IndexedDB`, Service Worker precaching, and typed Zod contracts.

### Alternative 2: Native Android App (Capacitor 8 + Google Play Billing + RevenueCat)

*   **Pros:** Native Google Play Store listing and Play In-App Billing.
*   **Cons:** Adds Android 16 SDK/Gradle/keystore maintenance, Capacitor `.aab` release reviews, Health Apps Play Console declarations, `@capacitor/filesystem` atomic file-swap hacks, 15% Play Store fees, and cross-origin native-vs-web Turnstile conflicts on `/delete-account`.
*   **Reason for Rejection:** Delivered as a Cloudflare Pages PWA with Stripe Checkout (matching the sister SaaS stack) so mobile and desktop users share one instant deployment without app-store gatekeeping or native wrappers.

### Alternative 3: Browser `localStorage` or SQLite WASM instead of `IndexedDB`

*   **Pros:** `localStorage` is synchronous; SQLite WASM supports SQL joins.
*   **Cons:** `localStorage` caps around 5 MB and blocks the main thread; SQLite WASM adds heavy `.wasm` worker payloads and migration scripts for simple JSON aggregates.
*   **Reason for Rejection:** Browser `IndexedDB` (via `idb`) gives asynchronous ACID transactions, large quota limits, and clean 1:1 object-store symmetry with Postgres `JSONB`.

### Alternative 4: Hosting on Vercel vs. Cloudflare Pages

*   **Pros:** Zero-config Git previews on both platforms.
*   **Cons:** Vercel's free Hobby plan forbids commercial Stripe SaaS apps (requiring \$20/month/seat Pro), whereas Cloudflare Pages permits commercial SaaS on its free tier with unlimited static bandwidth and co-locates cleanly with Cloudflare Turnstile.
*   **Reason for Rejection:** Selected Cloudflare Pages (`public/_redirects`) while keeping Vite's standard `dist/` output portable.

### Alternative 5: Mandatory Upfront Login Wall and Free Cloud Backup

*   **Pros:** Uniform backend storage for all users.
*   **Cons:** Blocks instant offline onboarding behind registration and scales Postgres egress across unpaid users.
*   **Reason for Rejection:** Kept zero-account offline `guest` Free Copy-Paste separated from Pro cloud sync.

### Alternative 6: Google Sign-In Alongside Email/Password in Step 1

*   **Pros:** One-tap social login.
*   **Cons:** Adds Google Cloud OAuth consent verification and redirect edge cases prior to launch.
*   **Reason for Rejection:** Deferred past Step 1 to ship Email/Password plus 6-digit OTP verification/recovery.

### Alternative 7: Legacy Manual Owner-Approval Gate (`approval-script/Code.gs`)

*   **Pros:** Manual invite gating during private testing.
*   **Cons:** Blocks self-serve SaaS Stripe signups.
*   **Reason for Rejection:** Replaced by self-serve Supabase Auth and automated Stripe webhooks.

### Alternative 8: BYOK (Bring Your Own Key) Across AI Vendors

*   **Pros:** Shifts API key management to users.
*   **Cons:** Consumer fitness users rarely manage developer API keys, and BYOK undercuts Pro subscription value.
*   **Reason for Rejection:** Replaced by Free Copy-Paste plus server-managed Pro One-Tap Gemini 2.5 Flash.

### Alternative 9: Flat 1-Week Repeat or Custom Progression-Math DSL

*   **Pros:** Tiny 1-week output or automated math rules.
*   **Cons:** 1-week templates lack periodization, while a progression DSL adds parser/rounding edge cases.
*   **Reason for Rejection:** Replaced by 2–3 multi-week phases stamped once into 4 immutable weeks with plain-text progression notes.

### Alternative 10: 10 Plans/Month Cap and UTC Calendar Reset

*   **Pros:** Simpler date math.
*   **Cons:** Leaves high Gemini spend exposure and lets users consume double quota across UTC midnight on month boundaries.
*   **Reason for Rejection:** Capped at 3 plans per Stripe billing cycle (`period_start..period_end`).

--------------------------------------------------------------------------------

## Risks, Limits & Mitigations

### Quantitative Cost, Token, and Storage Budgets

*   **Gemini 2.5 Flash token & cost budget:** With `thinkingBudget: 0` and `maxOutputTokens: 8192` (pricing ~\$0.30 / 1M input, ~\$2.50 / 1M output), a 2–3 phase blueprint averages ~1,200 input / ~3,500 output tokens (~\$0.01–\$0.02/plan). Capped at 3 committed + 10 `'released'` attempts per cycle, worst-case AI spend is ~\$0.28/subscriber/month.
*   **Infrastructure baseline:** Cloudflare Pages Free (\$0/month unlimited static bandwidth) + Stripe standard processing (2.9% + \$0.30) + **Supabase Pro (\$25/month)** pre-launch (needed to avoid 7-day Free inactivity pauses) + paid SMTP tier (clearing Resend's 100/day free cap).
*   **Postgres storage budget** — Measure representative four-week plans against the 262,144-byte row limit and the 20-plan account limit.

### Failure Modes and Mitigations

| Risk / Failure Mode | Impact | Mitigation |
| :--- | :--- | :--- |
| **Browser clears `IndexedDB` under Safari 7-day ITP eviction or storage pressure** | Free zero-account user loses unsynced local plan | Display `"Saved on this device only"` badge, request `navigator.storage.persist()` on activation, provide 1-click JSON export backup in Free Settings, and recommend Pro Cloud Backup. |
| **Gemini API outage or repeated invalid outputs** | Pro user cannot generate via One-Tap AI | 90s `AbortController` timeout, auto-release 180s lease (`'released'`), `'released'` failure throttles (5/hr, 10/cycle), `X-Request-Id` Support Reference, and fallback to Free Copy-Paste. |
| **Stripe webhook delayed or out-of-order after Checkout** | Newly subscribed user lands on `/pro/success` before webhook arrives | `/pro/success` calls `stripe-billing` (`action: 'reconcile'`, passing `session_id` to bypass negative cache once); `event.created < last_event_created` rejects stale webhooks; `effective_expires_at` prevents indefinite access. |
| **Orphan Stripe billing after account deletion** | Deleted user continues being charged monthly | `delete-account` cancels active/past-due Stripe subscriptions *before* calling `auth.admin.deleteUser(uid)` and aborts (`502`) with Customer Portal instructions if cancellation fails (while treating already-canceled as satisfied). |
| **Multi-device edits overwrite newer cloud data** | Stale tab overwrites newer plan from phone | `sync_*` RPCs check monotonic `sync_version`; `{ status: 'stale_version' }` halts outbox and runs `restoreCloudWorkspace`. |
| **Unpaid bot spam against Auth OTP / Stripe endpoints** | Exhausts SMTP quota or triggers Stripe Checkout spam | Cloudflare Turnstile `[auth.captcha] enabled = true` + GoTrue `[auth.rate_limit]` + negative cache (`status = 'expired'`, 60s `synced_at` cooldown) on `stripe-billing` `reconcile`. |
| **Unbounded TTL & audit table growth** | Database bloat over time | Daily `pg_cron` (`0 3 * * *`) deletes 15-min idempotency rows, 90-day audit/webhook rows, and quota/failure rows 7 days past `period_end`. |

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security & Privacy:**
    *   `GEMINI_API_KEY` and `STRIPE_SECRET_KEY` exist solely as Supabase Edge Function secrets and never enter browser bundles.
    *   `generate-plan`, `stripe-billing`, and `delete-account` verify JWTs via `supabase.auth.getUser(token)`; `delete-account` additionally enforces decoded JWT `amr` (`password`, `otp`, or `recovery` `< 300s`).
    *   CORS allowlists `ALLOWED_WEB_ORIGINS` (`Vary: Origin`, omitting `Access-Control-Allow-Origin` on disallowed origins).
    *   User `injuries` text (`<= 300` chars) is wrapped in `<user_injuries>` prompt delimiters alongside strict Zod output checks and invariant validation.
    *   `private.*` schema has zero `anon`/`authenticated` PostgREST grants; `plan_reports` stores zero PII; `pro_quota_reservations` and `generation_audit` store only pseudonymized `HMAC-SHA256` hashes purged by `pg_cron`.
*   **Performance & Latency:**
    *   Offline PWA cold open from Service Worker + `IndexedDB` renders interactively under 1 second with zero network calls.
    *   `gemini-2.5-flash` uses `thinkingBudget: 0`, `maxOutputTokens: 8192`, and 90s `AbortController` timeout.
*   **Observability & Rollout:**
    *   `private.generation_audit` (90-day TTL, keyed by client `X-Request-Id`) and `private.stripe_webhook_events` retain structured diagnostics beyond Supabase's 1–7 day function log window; Settings copies a non-PII diagnostic summary using Vite-injected `__APP_VERSION__`.
    *   `supportedSchemaVersion === 1` checks return `426 Upgrade Required` before touching quota if cached old Service Worker clients send retired schema versions; a live staging smoke test validates `normalizeBlueprintJsonSchema()` against Gemini 2.5 Flash whenever `SCHEMA_VERSION` changes.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Target Files to Create/Modify

Files are ordered across **Stage 1 (Offline-First Free PWA, Shared Contract, IndexedDB & Free Copy-Paste: Items 1–21)** and **Stage 2 (Pro Auth, Stripe Billing, Cloud Sync, One-Tap AI & Account Deletion: Items 22–41)**. Stage 1 builds, typechecks, lints, and passes all Stage 1 unit/component/Deno tests independently with zero imports from Stage 2 files.

#### Stage 1: Offline-First Free PWA, Shared Contract, IndexedDB & Free Copy-Paste

##### 1. `package.json` (Create — Stage 1)

*   **Type / Scope**: Root npm manifest and Stage 1 scripts
*   **Proposed Changes**:
    *   Set `"name": "block12-ai-workout-planner"`, `"version": "0.1.0"`, `"private": true`, and `"type": "module"`.
    *   Define Stage 1 scripts: `dev` (`vite`), `build` (`vite build`), `preview` (`vite preview`), `typecheck` (`tsc --noEmit`), `lint` (`eslint .`), `test` (`vitest run`), `test:coverage` (`vitest run --coverage`), and `test:deno:schema` (`deno test --allow-env supabase/functions/_shared/plan-schema/tests/deno_compat.test.ts`).
    *   Declare caret version ranges for runtime dependencies (`react@^19.0.0`, `react-dom@^19.0.0`, `idb@^8.0.0`, `zod@^4.0.0`) and devDependencies (`vite@^6.0.0`, `@vitejs/plugin-react@^4.3.0`, `vite-plugin-pwa@^1.0.0`, `tailwindcss@^4.0.0`, `@tailwindcss/vite@^4.0.0`, `typescript@^5.8.0`, `@types/react@^19.0.0`, `@types/react-dom@^19.0.0`, `vitest@^3.0.0`, `@vitest/coverage-v8@^3.0.0`, `@testing-library/react@^16.0.0`, `@testing-library/jest-dom@^6.6.0`, `fake-indexeddb@^6.0.0`, `jsdom@^26.0.0`, `eslint@^9.0.0`, `@eslint/js@^9.0.0`, `typescript-eslint@^8.0.0`, `eslint-plugin-react-hooks@^5.0.0`).

##### 2. `tsconfig.json` (Create — Stage 1)

*   **Type / Scope**: TypeScript compiler configuration
*   **Proposed Changes**: Configure `"target": "ES2022"`, `"module": "ESNext"`, `"moduleResolution": "bundler"`, `"allowImportingTsExtensions": true`, `"resolveJsonModule": true`, `"jsx": "react-jsx"`, `"strict": true`, `"noEmit": true`, and `"paths": { "@block12/plan-schema": ["./supabase/functions/_shared/plan-schema/index.ts"] }` across `src/` and `supabase/functions/_shared/plan-schema/`.

##### 3. `vite.config.ts` (Create — Stage 1; Modify — Stage 2)

*   **Type / Scope**: Vite, Tailwind CSS v4, `vite-plugin-pwa`, alias, and Vitest configuration
*   **Proposed Changes**:
    *   Import `defineConfig` from `'vitest/config'`, import `pkg` from `'./package.json'` (`resolveJsonModule`), and configure `resolve.alias: { '@block12/plan-schema': fileURLToPath(new URL('./supabase/functions/_shared/plan-schema/index.ts', import.meta.url)) }`.
    *   Configure `react()` and `tailwindcss()` (`@tailwindcss/vite`) plugins plus `define: { __APP_VERSION__: JSON.stringify(pkg.version) }`.
    *   Configure `VitePWA({ registerType: 'autoUpdate', includeAssets: ['icons/icon-192.png', 'icons/icon-512.png'], manifest: { name: 'Block12 AI Workout Planner', short_name: 'Block12', start_url: '/', scope: '/', display: 'standalone', theme_color: '#0f172a', background_color: '#0f172a', icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }, { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }] }, workbox: { navigateFallback: '/index.html', globPatterns: ['**/*.{js,css,html,png,svg,webmanifest}'] } })`.
    *   Configure Vitest (`environment: 'jsdom'`, `setupFiles: ['src/test/setup.ts']`, Stage 1 `coverage: { provider: 'v8', include: ['supabase/functions/_shared/plan-schema/**/*.ts', 'src/plans/**', 'src/services/localWorkspace.ts'], exclude: ['**/*.test.*'], thresholds: { branches: 85 } }`; Stage 2 Modify adds `'src/services/syncOutbox.ts'` to `coverage.include`).

##### 4. `eslint.config.mjs`, `src/vite-env.d.ts`, and `.gitignore` (Create — Stage 1)

*   **Type / Scope**: ESLint 9 flat config, Vite environment types, and git ignore patterns
*   **Proposed Changes**:
    *   `eslint.config.mjs`: Configure `@eslint/js`, `typescript-eslint`, and `eslint-plugin-react-hooks` over `src/**` and `supabase/functions/_shared/plan-schema/**`, setting `ignores: ['dist/**', 'coverage/**', 'supabase/functions/*/**', 'supabase/functions/tests/**']` so Deno Edge Functions do not fail ESLint Node rules.
    *   `src/vite-env.d.ts`: Include `/// <reference types="vite/client" />`, `/// <reference types="vite-plugin-pwa/client" />`, `declare const __APP_VERSION__: string;`, and typed `ImportMetaEnv` (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_TURNSTILE_SITE_KEY`).
    *   `.gitignore`: Ignore `node_modules/`, `dist/`, `coverage/`, `.env`, `.env.local`, and `supabase/functions/.cov/`.

##### 5. `index.html`, `public/_redirects`, `public/icons/icon-192.png`, `public/icons/icon-512.png` (Create — Stage 1)

*   **Type / Scope**: PWA HTML shell, Cloudflare Pages SPA fallback, and install icons
*   **Proposed Changes**:
    *   `index.html`: Set `<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover, interactive-widget=resizes-content" />` and mount `src/main.tsx` with zero external script, font, or CDN links.
    *   `public/_redirects`: Single rule `/* /index.html 200` for Cloudflare Pages SPA routing.
    *   `public/icons/icon-192.png` & `public/icons/icon-512.png`: App icons referenced by the PWA manifest.

##### 6. `src/styles/app.css` (Create — Stage 1)

*   **Type / Scope**: Global Tailwind CSS v4 and responsive mobile PWA layout styles
*   **Proposed Changes**: Use `@import "tailwindcss";`, safe-area padding utilities (`env(safe-area-inset-top)` / `env(safe-area-inset-bottom)`), and mobile-first responsive layout helpers.

##### 7. `.env.example` (Create — Stage 1; used by Stage 2)

*   **Type / Scope**: Public Vite and server-side Edge Function environment template
*   **Proposed Changes**:
    *   Public client variables: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_TURNSTILE_SITE_KEY` (empty string in unit tests / local mock mode; Cloudflare always-pass test site key `1x00000000000000000000AA` for local `supabase start`).
    *   Supabase Auth secret (`supabase/config.toml`): `TURNSTILE_SECRET_KEY` (Cloudflare test secret `1x0000000000000000000000000000000AA` for local tests).
    *   Edge Function secrets: `GEMINI_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_PRO_MONTHLY_PRICE_ID`, `STRIPE_WEBHOOK_SECRET`, `BILLING_HASH_HMAC_SECRET`, `ALLOWED_WEB_ORIGINS` (comma-separated, e.g., `http://localhost:5173,https://block12.pages.dev`).
    *   Optional local integration test overrides: `GEMINI_API_BASE_URL` (e.g., `http://host.docker.internal:8787`), `STRIPE_API_BASE_URL` (e.g., `http://host.docker.internal:8787`).

##### 8. `supabase/functions/_shared/plan-schema/index.ts` (Create — Stage 1)

*   **Type / Scope**: Shared Vite + Deno zero-DOM contract entrypoint (located inside `supabase/functions/_shared/` so Docker Edge Runtime mounts it without external relative path escapes)
*   **Proposed Changes**: Re-export `SCHEMA_VERSION = 1`, `MAX_FREE_IMPORT_BYTES = 102400`, `MAX_INJURIES_CHARS = 300`, plus all schemas, types, unit converters, normalizer, and invariant validator using explicit `.ts` imports (`./intake.ts`, `./blueprint.ts`).

##### 9. `supabase/functions/_shared/plan-schema/intake.ts` (Create — Stage 1)

*   **Type / Scope**: Canonical onboarding intake Zod v4 schema and unit converters
*   **Proposed Changes**:
    *   Define enums/constants: `BiologicalSex = z.enum(['male', 'female'])`, `DisplayUnits = z.enum(['imperial', 'metric'])`, `PrimaryGoal = z.enum(['weight_loss', 'maintain', 'muscle_gain'])`, `ExperienceLevel = z.enum(['beginner', 'intermediate', 'advanced'])`, `LiftingStyle = z.enum(['bodybuilding', 'powerlifting', 'olympic_weightlifting', 'general_fitness', 'unsure'])`, `EquipmentPreset = z.enum(['bodyweight_only', 'dumbbells', 'barbell_rack', 'kettlebells', 'resistance_bands', 'cable_machine', 'pullup_bar', 'bench'])`.
    *   Define `IntakeSchema`: `biologicalSex`, `heightCm` (`number().min(100).max(250)`), `weightKg` (`number().min(30).max(300)`), `displayUnits`, `primaryGoal`, `experienceLevel`, `liftingStyle.optional()`, `trainingDaysPerWeek` (`int().min(3).max(6)`), `sessionLengthMinutes` (`30 | 60`), `equipment` (`array(EquipmentPreset).min(1).max(8)` refined for unique items and mutual exclusivity of `'bodyweight_only'` when `length > 1`), `injuries` (`string().trim().max(300).optional()`).
    *   Export deterministic unit helpers: `feetInchesToCm(ft, inches)` (nearest integer `cm`), `cmToFeetInches(cm)` (rounding total inches first so `inches === 12` rolls over to `feet += 1, inches = 0`), `lbsToKg(lbs)` (1 decimal place via `Math.round(kg * 10) / 10`), `kgToLbs(kg)` (nearest integer `lb`).

##### 10. `supabase/functions/_shared/plan-schema/blueprint.ts` (Create — Stage 1)

*   **Type / Scope**: Shared 2–3 phase blueprint Zod v4 schema, JSON Schema normalizer, and invariant validator
*   **Proposed Changes**:
    *   Define `ExerciseTemplateSchema`: `name` (`min(2).max(80)`), `sets` (`int().min(1).max(8)`), `repRange` (`string().trim().regex(/^[1-9]\d?(?:-[1-9]\d?)?$/).max(16)` refined so upper bound `>=` lower bound when dashed), `restSeconds` (`int().min(30).max(300)`), `progressionNote` (`string().trim().min(5).max(200)`).
    *   Define `SessionTemplateSchema`: `dayNumber` (`int().min(1).max(6)`), `focusLabel` (`min(2).max(60)`), `exercises` (`array(ExerciseTemplateSchema).min(1).max(10)`).
    *   Define `PhaseTemplateSchema`: `startWeek` (`1..4`), `endWeek` (`1..4`), `phaseName` (`min(2).max(60)`), `sessions` (`array(SessionTemplateSchema).min(3).max(6)`).
    *   Define `BlueprintSchema`: `programName` (`min(3).max(80)`), `phases` (`array(PhaseTemplateSchema).min(2).max(3)`).
    *   Define `normalizeBlueprintJsonSchema()`: calls `z.toJSONSchema(BlueprintSchema)` and recursively strips `$schema`, `additionalProperties`, `propertyNames`, and `default`, rewrites `exclusiveMinimum`/`exclusiveMaximum` to `minimum`/`maximum`, and inlines `$defs`/`$ref` references so Gemini 2.5 Flash `responseJsonSchema` accepts the resulting JSON Schema.
    *   Define `validateBlueprintInvariants(blueprint, intake)` returning `{ ok: true } | { ok: false, reasons: string[] }`:
        1. Contiguous Weeks 1–4 check: `phases[0].startWeek === 1`, `phases[last].endWeek === 4`, `phases[i].endWeek + 1 === phases[i + 1].startWeek`, and `startWeek <= endWeek`.
        2. Matching `sessions.length === intake.trainingDaysPerWeek` per phase and sequential `dayNumber` `1..trainingDaysPerWeek`.
        3. Duration calibration per session: if `sessionLengthMinutes === 30`, require `2 <= exercises.length <= 5` and `6 <= sum(sets) <= 15`; if `sessionLengthMinutes === 60`, require `4 <= exercises.length <= 8` and `12 <= sum(sets) <= 26`.

##### 11. `src/plans/planDocument.ts` (Create — Stage 1)

*   **Type / Scope**: Client-only 4-week plan document schema, stamper, and week calculator
*   **Proposed Changes**:
    *   Define `PlanExerciseSchema`, `PlanSessionSchema`, `PlanWeekSchema`, and `PlanDocumentSchema` (`id`, `schemaVersion: 1`, `origin`, `status`, `syncVersion`, `createdAt`, `updatedAt`, `activatedAt`, `programName`, `intake`, `weeks[4]`).
    *   Implement `stampBlueprintToPlanDocument(blueprint, intake, origin, nowIso)` generating Weeks 1–4 once with `crypto.randomUUID()` IDs and `syncVersion = 0`, and `computeProgramWeek(activatedAtIso, nowMs = Date.now())` returning `Math.min(4, Math.max(1, Math.floor((nowMs - Date.parse(activatedAtIso)) / (7 * 86_400_000)) + 1))`.

##### 12. `src/plans/promptBuilder.ts` (Create — Stage 1)

*   **Type / Scope**: Client-only Free Copy-Paste and Fix-Prompt builders
*   **Proposed Changes**: Implement `buildFreeCopyPastePrompt(intake)` (embedding `[BLOCK12_PROMPT_V1]` in the prompt preamble, adding a 9-field intake summary, instructing external chatbots to return only numeric set/rep strings like `"8-12"`—never `"30s"` or `"AMRAP"`—and never echo `[BLOCK12_PROMPT_V1]`) and `buildFixPrompt(rawText, reasons)` citing failed checks for the same chat thread.

##### 13. `src/plans/pasteExtractor.ts` (Create — Stage 1)

*   **Type / Scope**: Client-only Free Copy-Paste parser, file validator, and failure classifier
*   **Proposed Changes**:
    *   Export `ExtractResult` (`{ ok: true, blueprint: Blueprint } | { ok: false, errorCode: 'too_large' | 'unsupported_file_type' | 'repasted_prompt' | 'truncated' | 'unrelated_text' | 'schema_invalid' | 'invariant_invalid', reasons: string[] }`), `extractBlueprintFromPaste(rawText: string): ExtractResult`, and `readValidatedPlanFile(file: File): Promise<{ ok: true, text: string } | ExtractResult>`.
    *   `readValidatedPlanFile`: verify case-insensitive `.json`/`.txt` extension (`unsupported_file_type`) and `file.size <= MAX_FREE_IMPORT_BYTES` (`too_large`) before calling `file.text()`.
    *   `extractBlueprintFromPaste` checks in deterministic order:
        1. UTF-8 byte length `> MAX_FREE_IMPORT_BYTES` -> `too_large`.
        2. Raw text contains `[BLOCK12_PROMPT_V1]` -> `repasted_prompt` (checked before JSON extraction so example templates never mask a repasted prompt).
        3. Extract longest fenced ` ```json ` / ` ``` ` block, or slice first `{` to last `}`.
        4. No `{` -> `unrelated_text`; `JSON.parse` failure with unbalanced `{`/`}` counting outside JSON string literals -> `truncated`; `JSON.parse` failure with balanced braces -> `schema_invalid`.
        5. `BlueprintSchema.safeParse()` -> `schema_invalid`; `validateBlueprintInvariants()` -> `invariant_invalid`.

##### 14. `src/services/localWorkspace.ts` (Create — Stage 1; Modify — Stage 2)

*   **Type / Scope**: Partitioned browser `IndexedDB` (`idb`) storage repository
*   **Proposed Changes**:
    *   Define schemas: `ProfileRecord` (`scope`, `schemaVersion: 1`, `syncVersion: number`, `activePlanId: string | null`, `intakeDraft?: Partial<Intake>`, `intake?: Intake`, `updatedAt: string`), `StoredPlanRecord` (`{ ...PlanDocument, scope: string }`), `OutboxEntry` (`{ id?: number, scope, opType: 'upsert_profile' | 'upsert_plan' | 'activate_plan' | 'delete_plan', payload: UpsertProfilePayload | UpsertPlanPayload | ActivatePlanPayload | DeletePlanPayload, status: 'pending' | 'dead_letter', attempts: number, nextRetryAt: string | null, lastErrorCode?: string, createdAt: string }`), `InFlightGenerationRecord`, `PendingPreviewRecord`, and `MetaRecord` (`{ scope, promotion_complete }`).
    *   Open `IndexedDB` `block12_workspace` (version 1) with stores `profiles` (`keyPath: 'scope'`), `plans` (`keyPath: ['scope', 'id']`, index `by_scope` on `'scope'`), `outbox` (`keyPath: 'id'`, `autoIncrement: true`, index `by_scope`), `in_flight_generation` (`keyPath: 'scope'`), `pending_preview` (`keyPath: 'scope'`), and `meta` (`keyPath: 'scope'`).
    *   Implement lifecycle helpers (`closeWorkspaceDb()`, `deleteWorkspaceDb()`), repository CRUD (`getProfile`, `saveIntakeDraft`, `saveConfirmedIntake`, `listPlans`, `saveAndActivatePlan` atomically archiving prior active plan + setting `activePlanId` + pruning oldest archived plan by `updatedAt ASC` at 20 returning `{ plan, prunedPlanIds }`, `deleteArchivedPlan`, `getPendingPreview`/`setPendingPreview`/`clearPendingPreview`, `getInFlightGeneration`/`setInFlightGeneration`/`clearInFlightGeneration`, `enqueueOutbox`/`listOutbox`/`updateOutboxEntry`/`deleteOutboxEntry`/`clearDeadLetter`, `clearWorkspace`, `exportFreeBackupJson`, `requestPersistentStorage`), and `promoteGuestToUser(userId: string, options?: { forceOverwrite?: boolean })`.
    *   (Stage 2 Modify): add `restoreCloudWorkspace(userId: string, cloudProfile, cloudPlans)` atomically replacing `profiles` and `plans` in `users/${userId}` and clearing conflicting pending outbox rows.

##### 15. `src/state/appStore.tsx` & `src/main.tsx` (Create — Stage 1; `appStore.tsx` Modify — Stage 2)

*   **Type / Scope**: React state context and browser entrypoint
*   **Proposed Changes**:
    *   `src/state/appStore.tsx`: Hold `activeScope`, `profile`, `plans`, `pendingPreview`, `inFlightGeneration`, `tierStatus` (`'free'` in Stage 1; extended to `'free' | 'pro_unpaid' | 'pro_active' | 'pro_canceled'` in Stage 2), `syncBadgeState`, and History API navigation (`navigate(path)` using `window.history.pushState` + `popstate` + `URLSearchParams`). Boot precedence on `/`: `in_flight_generation` -> `pending_preview` (`/preview`) -> active plan (`/plan`) -> saved `intakeDraft` (`/intake`) -> `WelcomeScreen`.
    *   `src/main.tsx`: Register `virtual:pwa-register` Service Worker and mount `<AppStoreProvider><App /></AppStoreProvider>`.

##### 16. `src/App.tsx` (Create — Stage 1; Modify — Stage 2)

*   **Type / Scope**: Stage 1 offline Free PWA router
*   **Proposed Changes**: Route `/`, `/intake`, `/generate` (`FreeCopyPasteScreen`, rendering Pro CTA disabled as `"Pro available in Stage 2"`), `/preview`, `/plan`, and `/settings`, redirecting unknown paths to `/`.

##### 17. `src/screens/WelcomeScreen.tsx` & `src/screens/IntakeWizardScreen.tsx` (Create — Stage 1)

*   **Type / Scope**: Welcome screen and 9-step onboarding intake wizard
*   **Proposed Changes**:
    *   `WelcomeScreen.tsx`: Render local `guest` onboarding CTA; show `"Already have an account? Sign in"` only when optional `onSignInClick` callback is provided (hidden in Stage 1).
    *   `IntakeWizardScreen.tsx`: Render 9 steps (`Biological Sex` Male/Female + caption, `Height`/`Weight` metric-stored with imperial toggle via `intake.ts`, `Goal`, `Experience`, optional `Lifting Style`, `Training Days/Week` `3..6`, `Session Length` `30 min`/`60 min`, `Equipment` presets with `'bodyweight_only'` mutual exclusivity, optional `Injuries <= 300 chars` + `"Not medical advice"`), persisting `intakeDraft` after each step and routing to `/generate`.

##### 18. `src/screens/FreeCopyPasteScreen.tsx` (Create — Stage 1)

*   **Type / Scope**: Free Copy-Paste AI flow and Fix-Prompt recovery UI
*   **Proposed Changes**: Render plain-language 3-step checklist (using `"AI Workout Text"` in place of `"JSON"`), 1-tap Copy Prompt, `"Paste from Clipboard"` + manual paste box, error-specific inline alerts, `"Copy Fix Prompt"` (`"Paste this fix message into the SAME chat."`), fresh-chat fallback after 2 failed fix-prompt attempts (`"Start a fresh chat"` / `"Try another AI app"`), secondary `"Import a saved plan file"`, and Stage 2 optional `"Use One-Tap Pro AI"` button.

##### 19. `src/screens/PlanPreviewScreen.tsx` & `src/screens/PlanOverviewAndSettingsScreen.tsx` (Create — Stage 1; Modify — Stage 2)

*   **Type / Scope**: Ephemeral blueprint preview, active 4-week overview shell, and Settings UI
*   **Proposed Changes**:
    *   `PlanPreviewScreen.tsx`: Display 2–3 phases, plain-text `progressionNote` strings, `"Not medical advice"` caption, `"Activate Plan"`, `"Discard"`, and `"Report / Flag Plan"` (local discard in Free mode; Stage 2 extends to Pro `plan_reports` submission).
    *   `PlanOverviewAndSettingsScreen.tsx`: Render `/plan` (4-week active plan `Week X of 4` shell, archived list with `"Delete archived plan"` and new-plan action) and `/settings` (`"Saved on this device only"` badge, `"Export local backup (.json)"`, `"Clear local data"` in Free mode; Stage 2 extends with Sync controls, Stripe Customer Portal, Diagnostics, and `/delete-account`).

##### 20. `src/test/setup.ts`, `supabase/functions/_shared/plan-schema/tests/schema.test.ts`, `supabase/functions/_shared/plan-schema/tests/deno_compat.test.ts` (Create — Stage 1)

*   **Type / Scope**: Stage 1 Vitest setup and shared Zod v4 Vitest + Deno unit tests
*   **Proposed Changes**:
    *   `src/test/setup.ts`: Import `'fake-indexeddb/auto'` and `'@testing-library/jest-dom/vitest'`; run `afterEach(async () => { cleanup(); localStorage.clear(); window.history.replaceState({}, '', '/'); await closeWorkspaceDb(); await deleteWorkspaceDb(); })`.
    *   `schema.test.ts` & `deno_compat.test.ts`: Verify `IntakeSchema` bounds (`cmToFeetInches` rollover, `'bodyweight_only'` exclusivity), `BlueprintSchema` (`repRange` ordering), `normalizeBlueprintJsonSchema()`, and `validateBlueprintInvariants()` (`Week 1..4`, `trainingDaysPerWeek`, `30 min`/`60 min` set/exercise bounds) in Node and Deno.

##### 21. `src/plans/__tests__/plans.test.ts`, `src/services/__tests__/localWorkspace.test.ts`, `src/screens/__tests__/stage1Onboarding.test.tsx` (Create — Stage 1)

*   **Type / Scope**: Stage 1 Vitest unit and component tests
*   **Proposed Changes**: Verify `stampBlueprintToPlanDocument()`, `computeProgramWeek()`, multi-byte UTF-8 `102,400`/`102,401` byte limit, `readValidatedPlanFile()`, `[BLOCK12_PROMPT_V1]` precedence before JSON extraction, string-literal-aware `truncated` vs `unrelated_text`, `localWorkspace.ts` scope isolation, 20-plan pruning (`updatedAt ASC`), `promoteGuestToUser()` conflict/resume paths, and full JSDOM Stage 1 Free onboarding workflow.

---

#### Stage 2: Pro Auth, Stripe Billing, Cloud Sync, One-Tap AI & Account Deletion

##### 22. `package.json` (Modify — Stage 2)

*   **Type / Scope**: Add Supabase client dependency and Stage 2 Deno unit/integration scripts
*   **Proposed Changes**:
    *   Declare caret version range `"@supabase/supabase-js": "^2.49.0"` in `dependencies`.
    *   Add scripts: `check:deno` (explicitly checks `supabase/functions/generate-plan/index.ts`, `supabase/functions/stripe-billing/index.ts`, `supabase/functions/stripe-webhook/index.ts`, `supabase/functions/delete-account/index.ts` so Windows PowerShell never fails on POSIX `*` globs), `test:deno:unit` (removes `.cov`, runs `deno test --allow-env --coverage=supabase/functions/.cov supabase/functions/tests/handlers.unit.test.ts`, then runs `deno run --allow-read supabase/functions/tests/check_coverage.ts` verifying `>= 85%` branch coverage), and `test:deno:integration` (`deno test --allow-env --allow-net supabase/functions/tests/edge_functions.test.ts`).

##### 23. `src/services/supabaseClient.ts` (Create — Stage 2)

*   **Type / Scope**: Offline-resilient browser Supabase client
*   **Proposed Changes**: Initialize `createClient(VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY, { auth: { storage: window.localStorage, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false } })`. Call `startAutoRefresh()` immediately at startup when `navigator.onLine && document.visibilityState === 'visible'` and rebind on `online`/`offline`/`visibilitychange`; never block startup on `getUser()`.

##### 24. `src/services/authService.ts` & `src/screens/AuthScreens.tsx` (Create — Stage 2)

*   **Type / Scope**: Turnstile loader, 6-digit OTP signup/recovery, merge picker, sign-out guard, and deletion UI
*   **Proposed Changes**:
    *   `src/services/authService.ts`: Export:
        *   `loadTurnstileScript()` (lazy-injects `https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit` only when online on `/auth` or `/delete-account`; returns deterministic test token when `VITE_TURNSTILE_SITE_KEY` is unset in Vitest).
        *   `signUpWithTurnstile(email, password, captchaToken)`, `verifyOtpCode(email, token, type: 'signup' | 'recovery')`, `resendSignupOtp(email, captchaToken)`, `signInWithTurnstile(email, password, captchaToken)`, `sendRecoveryOtp(email, captchaToken)`, `completePasswordRecovery(email, token, newPassword)`.
        *   `resolvePostSignInWorkspace(userId: string, options?: { reconcile?: boolean })`: queries `public.get_pro_quota_status()` (if `'none'` or `options?.reconcile === true`, calls `reconcileSubscription()` once and re-queries); skips Cloud Restore keeping `guest` on `'expired'`; if `'active'`/`'in_grace_period'` with cloud data and non-empty `guest`, computes `cloudWeekNumber: computeProgramWeek(active_plan_activated_at)` and returns merge choice; implements `applyMergeChoice(userId, 'keep_cloud' | 'keep_local')`.
        *   `signOutWithGuard(userId)` and `deleteAccountPermanently(userId)` (calls `POST /functions/v1/delete-account`, then `supabase.auth.signOut({ scope: 'local' })` and `clearWorkspace('users/${userId}')`).
    *   `src/screens/AuthScreens.tsx`: Render explicit Turnstile widget container + error handling, 6-digit Email Verification OTP screen *before* Stripe Checkout (with `"Wrong email? Edit & resend"` calling `signUpWithTurnstile` again on the edited address), Sign-In & Forgot Password 6-digit OTP view, 2-option Merge Picker, 3-way Pending-Outbox Sign-Out modal, and `< 5 min (300s)` re-auth + permanent Delete Account view (`/delete-account` and `/settings`).

##### 25. `src/services/syncOutbox.ts` (Create — Stage 2)

*   **Type / Scope**: Ordered IndexedDB-to-Postgres outbox synchronization
*   **Proposed Changes**:
    *   Map `OutboxEntry.opType` 1:1 to Supabase RPCs: `'upsert_profile'` -> `sync_profile`, `'upsert_plan'` -> `sync_plan_upsert`, `'activate_plan'` -> `sync_plan_activation`, `'delete_plan'` -> `sync_plan_delete`.
    *   Inspect `{ data, error, status }` from `supabase.rpc(...)` (catching `TypeError` for offline drops).
    *   On `'ok'`: update both local `profile.syncVersion` and target `plan.syncVersion` from returned values and delete the outbox row.
    *   On `'stale_version'`: halt flush, fetch `public.user_profiles` + `public.plans`, invoke `restoreCloudWorkspace(userId)` (clearing stale pending outbox entries).
    *   Route HTTP failures by status class: network/`5xx` -> exponential backoff `[2s, 5s, 15s, 45s, 120s]` (±20% jitter, max 5 auto-retries); `401` -> `paused_needs_reauth`; `'pro_lapsed'` or `403` -> one `reconcileSubscription()` call (subject to 60s cooldown) before `paused_pro_lapsed`; other `4xx` -> `'dead_letter'`.

##### 26. `src/services/stripeClient.ts` (Create — Stage 2)

*   **Type / Scope**: Client wrapper for Stripe Checkout, Customer Portal, and reconciliation
*   **Proposed Changes**: Implement `startProCheckout()` (`POST /functions/v1/stripe-billing` `{ action: 'checkout' }` -> `window.location.assign(url)`), `openCustomerPortal()` (`{ action: 'portal' }` -> `window.location.assign(url)`), and `reconcileSubscription(sessionId?: string)` (`POST /functions/v1/stripe-billing` `{ action: 'reconcile', sessionId }`).

##### 27. `src/services/proGenerationService.ts` & `src/screens/ProGenerateScreen.tsx` (Create — Stage 2)

*   **Type / Scope**: One-Tap AI generation client, quota reader, and Pro upgrade UI
*   **Proposed Changes**:
    *   `src/services/proGenerationService.ts`:
        *   `fetchQuotaStatus()` calling `supabase.rpc('get_pro_quota_status')`.
        *   `generateProPlan(intake)`: persists `in_flight_generation` with `crypto.randomUUID()` `idempotencyKey` and `requestId`, calls `POST ${VITE_SUPABASE_URL}/functions/v1/generate-plan` with `Authorization`, `apikey`, `X-Request-Id`, `Idempotency-Key`, and `{ intake, supportedSchemaVersion: 1 }`; retries `409 in_flight` using `Retry-After` or `[3s, 6s, 12s]` up to 3 polls (leaving `in_flight_generation` intact if still `409`); mints a fresh `Idempotency-Key` if server returns `409 key_already_released` after user clicks Retry; handles `426` (`upgrade_required`), `429` (`'quota_exhausted' | 'rate_limited_hourly' | 'rate_limited_cycle'`), writes HTTP 200 to `pending_preview`, and deletes `in_flight_generation`.
        *   `replayInFlightIfPresent()` (replays only when online and unexpired; preserves while offline) and `submitPlanReport(planId: string | null, reasonCode, note)` (`public.plan_reports` `INSERT`).
    *   `src/screens/ProGenerateScreen.tsx`: Render upfront Pro Cloud Backup + monthly billing disclosure before Stripe Checkout (`startProCheckout()`), remaining quota & renewal date, upfront 1-credit notice, Support Reference (`X-Request-Id`), and `"Use Free Copy-Paste Instead"` fallback.

##### 28. `src/services/diagnostics.ts` (Create — Stage 2)

*   **Type / Scope**: Non-PII Support Diagnostic text formatter
*   **Proposed Changes**: Format clipboard diagnostic summary (`__APP_VERSION__`, `SCHEMA_VERSION`, `tierStatus`, `syncBadgeState`, `lastRequestId`).

##### 29. `vite.config.ts`, `src/services/localWorkspace.ts`, `src/state/appStore.tsx`, `src/App.tsx`, `src/screens/PlanPreviewScreen.tsx`, `src/screens/PlanOverviewAndSettingsScreen.tsx` (Modify — Stage 2)

*   **Type / Scope**: Extend Stage 1 build/store/storage/UI files to integrate Stage 2 features within strict write allowlist
*   **Proposed Changes**:
    *   `vite.config.ts` & `src/services/localWorkspace.ts`: Add `src/services/syncOutbox.ts` to coverage `include`; add `restoreCloudWorkspace(userId, cloudProfile, cloudPlans)` repository method.
    *   `src/state/appStore.tsx` & `src/App.tsx`: Expand `tierStatus` (`'free' | 'pro_unpaid' | 'pro_active' | 'pro_canceled'`), bind Supabase Auth session listener, trigger `replayInFlightIfPresent()` on online launch, enable `/auth`, `/pro`, `/pro/success?session_id=...` (calls `reconcileSubscription(sessionId)`, promotes `guest`, opens `/pro`), and `/delete-account`.
    *   `src/screens/PlanPreviewScreen.tsx`: On Pro `"Activate Plan"`, enqueue `{ opType: 'activate_plan', ... }` in `outbox` and flush; pass `planId = null` to `submitPlanReport()` for pre-activation Pro reports.
    *   `src/screens/PlanOverviewAndSettingsScreen.tsx`: Wire 4-state Sync Badge, manual `"Sync now"`, Cloud Restore, archived plan deletion outbox sync (`'delete_plan'`), `"Manage Subscription (Stripe Portal)"`, `"Copy Diagnostics"`, and link to `/delete-account`.

##### 30. `supabase/config.toml` & `supabase/functions/deno.json` (Create — Stage 2)

*   **Type / Scope**: Supabase Auth, Mailpit vs dashboard SMTP, Turnstile, JWT overrides, and Deno import map
*   **Proposed Changes**:
    *   `supabase/config.toml`: Keep `[api] schemas = ["public", "graphql_public"]` (`private` excluded); set `verify_jwt = false` on all 4 Edge Functions (`generate-plan`, `stripe-billing`, `stripe-webhook`, `delete-account`); configure `[auth.email] enable_confirmations = true`, `otp_length = 6`, `otp_expiry = 3600`, template paths `./supabase/templates/confirm_signup_otp.html` and `./supabase/templates/recovery_otp.html`; configure `[auth.rate_limit] email_sent = 30`, `token_verifications = 30`; set `[auth.captcha] enabled = true`, `provider = "turnstile"`, `secret = "env(TURNSTILE_SECRET_KEY)"`; keep `[auth.email.smtp] enabled = false` in local `config.toml` (using Mailpit on `supabase start`, with paid custom SMTP configured on remote Supabase Pro dashboard before launch).
    *   `supabase/functions/deno.json`: Map `@block12/plan-schema` -> `./_shared/plan-schema/index.ts`, `@supabase/supabase-js` -> `npm:@supabase/supabase-js@^2.49.0`, `@google/genai` -> `npm:@google/genai@^1.0.0`, `stripe` -> `npm:stripe@^17.0.0`, `zod` -> `npm:zod@^4.0.0`, and `@std/assert` -> `jsr:@std/assert@^1.0.0`.

##### 31. `supabase/migrations/0001_core_tables_and_rls.sql` (Create — Stage 2)

*   **Type / Scope**: Postgres `public` and `private` schemas, constraints, indexes, triggers, and Pro-gated RLS
*   **Proposed Changes**:
    *   Create `private` schema with `REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated; GRANT USAGE ON SCHEMA private TO service_role;`.
    *   Create `public.user_profiles` (`profile_data jsonb` storing `{ schemaVersion: 1, intake?: Intake, intakeDraft?: Partial<Intake> }`, `octet_length(profile_data::text) <= 262144`), `public.plans` (`octet_length(plan_data::text) <= 262144`, `BEFORE INSERT` trigger acquiring `pg_advisory_xact_lock(hashtextextended('plans:' || NEW.user_id::text, 0))` to enforce max 20 rows), `fk_active_plan`, and `public.plan_reports` (`reason_code` CHECK enum, `note <= 500`, `BEFORE INSERT` trigger acquiring `pg_advisory_xact_lock(hashtextextended('reports:' || NEW.user_id::text, 0))` to enforce max 10 inserts/24h, index on `(user_id, created_at)`).
    *   Create `private.comped_emails` (`email text PRIMARY KEY CHECK (email = lower(btrim(email))), note text, created_at timestamptz NOT NULL DEFAULT now()`) managed in Supabase Dashboard Table Editor, plus all 5 `private.*` tables with concrete DDL types/nullability matching Table §5 (making Stripe/period/synced columns nullable in `private.subscriptions`, `cancel_at_period_end boolean NOT NULL DEFAULT false`, `last_event_created bigint NOT NULL DEFAULT 0`), plus indexes `subscriptions(stripe_customer_id)`, `subscriptions(stripe_subscription_id)`, `pro_quota_reservations(billing_root_hash, period_start)`, `pro_generation_idempotency(expires_at)`, `generation_audit(created_at)`, `stripe_webhook_events(received_at)`.
    *   Define `private.has_active_pro(p_uid uuid)` (`SECURITY DEFINER SET search_path = ''`) returning `true` for either an active/in-grace Stripe subscription (`effective_expires_at > now()`) OR a verified `auth.users` account (`email_confirmed_at IS NOT NULL`) whose `lower(email)` is present in `private.comped_emails`, and define per-command RLS on `public.*`.

##### 32. `supabase/migrations/0002_rpcs_and_ttl_cron.sql` (Create — Stage 2)

*   **Type / Scope**: Client sync/quota RPCs, `service_role`-only `public.service_*` wrappers for `private.*`, and `pg_cron` cleanup
*   **Proposed Changes**:
    *   Client `authenticated` RPCs (`SECURITY DEFINER SET search_path = ''`, granted solely to `authenticated`):
        1. `public.get_pro_quota_status()`: returns `{ status: 'active' | 'in_grace_period' | 'expired' | 'none', remaining_plans: GREATEST(0, ...), reserved_plans, period_end, cancel_at_period_end, has_active_cloud_data, active_plan_activated_at }`, clamping `effective_expires_at <= now()` to `'expired'`; for verified `private.comped_emails` users without a Stripe subscription, returns `status = 'active'` over a UTC calendar-month billing window (`date_trunc('month', now())` to `date_trunc('month', now()) + interval '1 month'`) subject to the exact same 3-plan monthly quota in `private.pro_quota_reservations`.
        2. `public.sync_profile(p_expected_sync_version, p_profile_data, p_active_plan_id)`: enforces `has_active_pro`; if no row exists requires `p_expected_sync_version = 0` and inserts `sync_version = 1 ON CONFLICT DO NOTHING RETURNING sync_version` (0 rows -> `stale_version`), else `FOR UPDATE` compares `sync_version` and updates to `sync_version + 1`.
        3. `public.sync_plan_upsert(p_plan_id, p_origin, p_status, p_expected_sync_version, p_schema_version, p_plan_data)`: upserts an individual plan (syncing archived local plans without changing `active_plan_id`) and returns `{ status: 'ok', sync_version } | { status: 'stale_version', server_sync_version } | { status: 'pro_lapsed' }`.
        4. `public.sync_plan_activation(p_expected_profile_sync_version, p_profile_data, p_plan_id, p_origin, p_expected_plan_sync_version, p_schema_version, p_plan_data, p_pruned_plan_ids)`: deletes `p_pruned_plan_ids` owned by `v_uid` *first*, upserts `public.plans` (archiving previous `'active'` plan) *second*, upserts `public.user_profiles.active_plan_id` *third*, returning `{ status: 'ok', profile_sync_version, plan_sync_version } | { status: 'stale_version', server_sync_version } | { status: 'pro_lapsed' }`.
        5. `public.sync_plan_delete(p_plan_id uuid)`: deletes an owned archived plan, returning `{ status: 'ok' } | { status: 'pro_lapsed' }`.
    *   `service_role`-only RPCs (`SECURITY DEFINER SET search_path = ''`, `REVOKE ALL FROM PUBLIC, anon, authenticated; GRANT EXECUTE TO service_role;` so Edge Functions never hit PostgREST `PGRST106`): `service_get_subscription` (returning `status = 'active'` with the UTC calendar-month window for verified `private.comped_emails` users lacking an active Stripe subscription, enforced under the same 3-plan monthly quota), `service_upsert_subscription`, `service_resolve_user_by_stripe`, `service_apply_stripe_webhook` (atomic dedup + stale timestamp guard + upsert), `service_check_idempotency` (`expires_at > now()` + `user_id` match), `service_save_idempotency`, `service_write_generation_audit`, `service_reserve_pro_quota_lease` (handles existing `'released'` `idempotency_key` -> `{ status: 'key_already_released' }`, `'committed'` -> `'replay'`, active `'reserved'` -> `'in_flight'`, expired `'reserved'` -> reclaim if `< 3`), `service_commit_pro_quota_lease`, `service_release_pro_quota_lease`.
    *   Daily `pg_cron` (`'0 3 * * *'`) deleting expired `pro_generation_idempotency`, 90d `generation_audit`/`stripe_webhook_events`, and 7d post-`period_end` `pro_quota_reservations`.

##### 33. `supabase/functions/_shared/runtime.ts` (Create — Stage 2)

*   **Type / Scope**: Shared Deno Edge Function helpers and dependency-injected wrappers
*   **Proposed Changes**: Export `corsHeaders(req)` (allowlists `ALLOWED_WEB_ORIGINS`, sets `Vary: Origin`, omits `Access-Control-Allow-Origin` on disallowed origins), `handleOptions(req)` (`204`), `resolveAllowedOrigin(req)` (validates `Origin` header against `ALLOWED_WEB_ORIGINS` with first entry fallback), `createServiceClient()`, `verifyUserJwt(client, authHeader)` (`getUser` + Unix-second JWT `amr` `< 300s` checker), `hmacSha256Hex(secret, input)`, `createStripeClient()` (pins `apiVersion: '2025-02-24.acacia'`, `httpClient: Stripe.createFetchHttpClient()`, splits `STRIPE_API_BASE_URL` into `{ host, port, protocol }`), and `buildProGeminiPrompt(intake)` (`<user_injuries>` delimiters).

##### 34. `supabase/functions/generate-plan/handler.ts` & `supabase/functions/generate-plan/index.ts` (Create — Stage 2)

*   **Type / Scope**: Pro One-Tap AI generation Edge Function (dependency-injected handler + HTTP entrypoint)
*   **Proposed Changes**:
    *   `POST /functions/v1/generate-plan`: Execute the 7-step guard flow returning structured JSON `{ blueprint, request_id, schema_version: 1 }` or `{ error_code, message, request_id, retry_after? }`:
        1. Missing/invalid `X-Request-Id` defaults to `crypto.randomUUID()`; body `> 16,384` bytes -> `413 payload_too_large`; missing/invalid `Idempotency-Key` -> `400 missing_idempotency_key`; invalid `IntakeSchema` -> `400 invalid_intake`; `supportedSchemaVersion !== 1` -> `426 upgrade_required`.
        2. `getUser(token)` -> `401 unauthorized`.
        3. `service_check_idempotency` -> `200` cached.
        4. `service_get_subscription` / throttled Stripe lookup -> `403 pro_required`.
        5. `service_reserve_pro_quota_lease` -> `key_already_released` (`409`), `in_flight` (`409`, `Retry-After: 5`), `'replay'` (re-check cache, else `409 replay_expired`), `rate_limited_hourly`/`rate_limited_cycle`/`quota_exhausted` (`429`).
        6. Gemini Flash (`GEMINI_MODEL` defaulting to `gemini-flash-latest`, `x-goog-api-key` header, simplified `normalizeBlueprintJsonSchema()`, `maxOutputTokens: 8192`, `GEMINI_API_BASE_URL` override, 90s `AbortController`).
        7. Guarded commit (`0` rows -> `504 lease_expired`), idempotency save, audit log (`200`); on timeout (`504 gemini_timeout`) or invalid output (`502 ai_output_invalid`), release lease (`'released'`) and write audit.

##### 35. `supabase/functions/stripe-billing/handler.ts` & `supabase/functions/stripe-billing/index.ts` (Create — Stage 2)

*   **Type / Scope**: Authenticated Stripe Checkout, Customer Portal, and Reconcile Edge Function
*   **Proposed Changes**:
    *   `POST /functions/v1/stripe-billing`: Require `getUser(token)` (`401`), validate `Origin` via `resolveAllowedOrigin(req)`, and handle `action: 'checkout' | 'portal' | 'reconcile'`.
    *   `checkout`: Reject `409 already_subscribed` if active; reuse or create Stripe customer (`metadata: { supabase_user_id: uid }`), persist `stripe_customer_id` with `synced_at: null`, create Checkout Session (`client_reference_id: uid`, `metadata`, `subscription_data.metadata`, `success_url: ${origin}/pro/success?session_id={CHECKOUT_SESSION_ID}`, `cancel_url: ${origin}/pro`), return `200 { url }`.
    *   `portal`: Require `stripe_customer_id` (`404 no_billing_customer`), return Billing Portal URL (`return_url: ${origin}/settings`).
    *   `reconcile`: Accept optional `sessionId`; if `sessionId` verifies `client_reference_id === uid` and cached status is `'none'`/`'expired'`, bypass 60s cooldown once; otherwise enforce 60s `synced_at` cooldown returning `200 { cached: true, ... }`.

##### 36. `supabase/functions/stripe-webhook/handler.ts` & `supabase/functions/stripe-webhook/index.ts` (Create — Stage 2)

*   **Type / Scope**: Stripe Webhook receiver Edge Function
*   **Proposed Changes**: Verify `Stripe-Signature` (`400` invalid), ignore `Origin`/CORS requirement, resolve `user_id` via metadata or `service_resolve_user_by_stripe`, fetch `stripe.subscriptions.retrieve` on `checkout.session.completed` (skip `'incomplete'`), check `next_payment_attempt === null` on `invoice.payment_failed` and `charge.amount_refunded >= charge.amount` on `charge.refunded`, compute `hmacSha256Hex(BILLING_HASH_HMAC_SECRET, stripe_subscription_id)`, and apply atomically via `service_apply_stripe_webhook` (dedup + ordering + upsert in one Postgres transaction).

##### 37. `supabase/functions/delete-account/handler.ts` & `supabase/functions/delete-account/index.ts` (Create — Stage 2)

*   **Type / Scope**: Unified account deletion Edge Function with Stripe auto-cancel
*   **Proposed Changes**: `POST /functions/v1/delete-account`: verify `getUser(token)` (`401`) and decoded JWT `amr` `< 300s` (`403 reauth_required`); if active/past_due Stripe subscription exists, call `stripe.subscriptions.cancel(id)` (treating already-canceled/`resource_missing` as satisfied; other errors -> `502 billing_cancel_failed`); delete user via `supabase.auth.admin.deleteUser(uid)` returning `200 { deleted: true }`.

##### 38. `supabase/templates/confirm_signup_otp.html` & `supabase/templates/recovery_otp.html` (Create — Stage 2)

*   **Type / Scope**: Custom SMTP 6-digit OTP email templates
*   **Proposed Changes**: Minimal responsive HTML templates rendering `{{ .Token }}` for signup verification and password recovery OTPs.

##### 39. `docs/launch-compliance.md` (Create — Stage 2)

*   **Type / Scope**: Cloudflare Pages, Stripe, Turnstile, and production launch checklist
*   **Proposed Changes**: Document Cloudflare Pages domain + `ALLOWED_WEB_ORIGINS`, Cloudflare Turnstile production site/secret keys, remote Supabase Pro dashboard paid SMTP setup (`sender_name = "Block12"`), Stripe live-mode recurring price + Customer Portal + webhook signing secret setup, and Supabase Pro (\$25/month) activation.

##### 40. `src/services/__tests__/syncOutbox.test.ts`, `src/services/__tests__/authService.test.ts`, `src/services/__tests__/proGeneration.test.ts`, `src/services/__tests__/diagnostics.test.ts` (Create — Stage 2)

*   **Type / Scope**: Stage 2 Pro client unit tests (Vitest)
*   **Proposed Changes**:
    *   `syncOutbox.test.ts`: Test sequential RPC flush (`sync_profile`, `sync_plan_upsert`, `sync_plan_activation`, `sync_plan_delete`), first-sync `0 -> 1` version upgrade, `stale_version` -> `restoreCloudWorkspace()`, `403` / `pro_lapsed` -> 60s `reconcileSubscription()` -> `paused_pro_lapsed`, `401` -> `paused_needs_reauth`, `other 4xx` -> `'dead_letter'`, network/`5xx` backoff, and pruned archived plan `DELETE` before insert.
    *   `authService.test.ts`: Test Turnstile auth helpers, pre-checkout OTP verification (`type: 'signup' | 'recovery'`, `"Wrong email? Edit & resend"`), Canceled Pro (`expired`) bypassing Cloud Restore & keeping `guest`, `'none'` initial reconcile, 2-option merge picker (both `'keep_cloud'` and `'keep_local'` syncing without `stale_version` wipe), Sign-Out modal, and `deleteAccountPermanently()` local cleanup.
    *   `proGeneration.test.ts`: Test offline `in_flight_generation` preservation vs online replay, `409 in_flight` & `key_already_released`, `426`/`429` handling, `pending_preview` write, and `submitPlanReport(null, ...)`.
    *   `diagnostics.test.ts`: Test non-PII diagnostic summary formatting using `__APP_VERSION__` and `SCHEMA_VERSION`.

##### 41. `supabase/functions/tests/stubServer.ts`, `supabase/functions/tests/check_coverage.ts`, `supabase/functions/tests/handlers.unit.test.ts`, `supabase/functions/tests/edge_functions.test.ts` (Create — Stage 2)

*   **Type / Scope**: Stage 2 Deno unit tests, coverage threshold checker, HTTP stub server, and live Postgres/Edge integration suite
*   **Proposed Changes**:
    *   `stubServer.ts`: Bind `0.0.0.0` (reachable at `http://host.docker.internal:<port>` from `supabase start` Docker containers), mocking `POST /v1/customers`, `GET /v1/customers`, `POST /v1/checkout/sessions`, `GET /v1/checkout/sessions/:id`, `POST /v1/billing_portal/sessions`, `GET /v1/subscriptions`, `GET /v1/subscriptions/:id`, `DELETE /v1/subscriptions/:id` (with failure fault injection), and `POST /v1beta/models/gemini-2.5-flash:generateContent` (success, timeout, `MAX_TOKENS`, malformed JSON).
    *   `check_coverage.ts`: Parse `deno coverage --detailed` output and fail non-zero if branch coverage `< 85%` on `_shared/runtime.ts` or any `handler.ts`.
    *   `handlers.unit.test.ts`: In-process Deno unit tests over `_shared/runtime.ts` and all 4 `handler.ts` modules with mocked RPC dependencies for branch coverage.
    *   `edge_functions.test.ts`: Live integration tests against `supabase start` + `supabase db reset` + `stubServer.ts` (with `TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA`) covering `private.*` zero PostgREST exposure (`PGRST106`), `service_role`-only `service_*` RPCs, RLS (`active`, `in_grace_period`, `expired`, `plan_reports` 10/24h + advisory lock + `SELECT` denial + `ON DELETE SET NULL`), 20-plan trigger + advisory lock, `262,144`-byte `CHECK`, concurrent 4-request lease stress test, `generate-plan` pipeline, `stripe-billing` (`/pro/success` cooldown bypass), `stripe-webhook`, `delete-account` (auto-cancel, already-canceled pass, `502` abort), and `pg_cron` TTL SQL.

---

### Verification Plan

*   **Compilation & Static Analysis:**
    *   Stage 1 & 2: `npm run typecheck` (`tsc --noEmit`), `npm run lint` (`eslint .`), and `npm run build` (`vite build`, outputting the offline-capable bundle and Service Worker to `dist/`) must pass with zero errors and zero external CDN imports in `dist/` (only `authService.ts` runtime Turnstile injection on `/auth` and `/delete-account`).
    *   Stage 2 Deno check: `npm run check:deno` must pass with zero errors across all 4 Edge Functions.
*   **Unit, Coverage & Integration Tests:**
    *   Stage 1: `npm run test:coverage` (Vitest) and `npm run test:deno:schema` must pass with zero Stage 2 files present.
    *   Stage 2: `npm run test:coverage`, `npm run test:deno:unit`, and `npm run test:deno:integration` (against `supabase start` + `supabase db reset` + `stubServer.ts`) must all pass.
*   **Test Coverage Requirement:**
    *   Minimum **85% branch coverage** enforced via `npm run test:coverage` on `supabase/functions/_shared/plan-schema/`, `src/plans/`, `src/services/localWorkspace.ts`, `src/services/syncOutbox.ts`, and via `npm run test:deno:unit` (`check_coverage.ts`) on `supabase/functions/_shared/runtime.ts`, `supabase/functions/generate-plan/handler.ts`, `supabase/functions/stripe-billing/handler.ts`, `supabase/functions/stripe-webhook/handler.ts`, and `supabase/functions/delete-account/handler.ts`. (Postgres SQL RLS, triggers, and RPCs are verified via `edge_functions.test.ts`.)
*   **E2E / Staging Verification (Staged):**
    *   **Stage 1 (Offline Free PWA):** Load Cloudflare Pages preview / `vite preview` in mobile Chrome/Safari responsive mode, cache Service Worker, switch DevTools to Offline, complete 9-step intake (refreshing browser tab mid-intake to confirm draft recovery), run Free Copy-Paste (`[BLOCK12_PROMPT_V1]` rejection + `"Copy Fix Prompt"` + fresh-chat fallback after 2 failed fix-prompt attempts + file import), activate 4-week plan, and verify JSON export + `"Clear local data"`.
    *   **Stage 2 (Pro, Stripe Billing & Deletion):** Run `supabase db reset`; test Stripe test-mode Checkout -> `/pro/success?session_id=...` reconcile + signed webhook -> Pro One-Tap Gemini generation -> concurrent 4-request lease stress test -> Customer Portal cancellation -> account deletion verifying Stripe subscription auto-cancellation and Postgres cascade on both `/settings` and Turnstile-protected `/delete-account`.
