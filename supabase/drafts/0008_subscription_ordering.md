# Block12 — Draft 0008 (R5): Subscription Event Ordering & Reconciliation

**Assignment:** `B12-TRIAL-02C-2B-R5`
**Status:** Offline SQL candidate awaiting independent Codex Lead Engineer review. **Not applied, not executed, and not placed in `supabase/migrations/`. All R5 SQL tests and updated runbook procedures below are UNEXECUTED.**

---

## 1. Root Cause Trace — `0007` Historical Overwrite Blocker

In `supabase/drafts/0007_subscription_ownership.sql`, `public.service_apply_stripe_webhook` checks only the single account-level timestamp watermark (`p_event_created < v_last_created`). Once `sub_old` has been superseded by active `sub_new` at `last_event_created = 12`:

1. Both `sub_old` and `sub_new` legitimately belong to the same `user_id` and `stripe_customer_id`.
2. `private.validate_and_lock_subscription_write` therefore accepts `sub_old`.
3. A delayed `customer.subscription.deleted` (or `invoice.payment_failed` / `updated`) referencing `sub_old` with `event_created = 13` passes `13 < 12` (`FALSE`).
4. `private.apply_validated_subscription_upsert` executes `ON CONFLICT (user_id) DO UPDATE`, silently overwriting `stripe_subscription_id = 'sub_new'` with `'sub_old'` and revoking active access (`status = 'expired'`).

Separately, `supabase/functions/_shared/runtime.ts:69` passes `p_last_event_created: null` from `stripe-billing/handler.ts` (`reconcile`), allowing a slower reconciliation read to overwrite a newer webhook update with zero revision checking.

---

## 2. State & Ordering Decision Matrix (`0008` R2)

| Path / Scenario | Condition | Behavior | DB Side Effects |
|---|---|---|---|
| Historical superseded sub (older/equal/later `event_created`) | `sub` in `subscription_lifecycle_state` with `lifecycle_status = 'superseded'` | Webhook returns `{"applied": false, "reason": "historical_subscription_ignored", "current_subscription_id": "<cur>"}`; `upsert`/`reconcile` raise `23514` `subscription_ordering_historical_subscription` | Webhook records receipt only; `subscriptions` untouched |
| Invalid webhook timestamp | `p_event_created IS NULL OR p_event_created <= 0` | Raises `22023` `subscription_webhook_invalid_event` (stored `0` bootstrap watermark remains valid) | Zero writes; unconsumed |
| Unseen sub on existing account (webhook — active **or** expired) | `v_stored_sub` exists & `v_sub <> v_stored_sub` | Raises `23514` `subscription_ordering_replacement_requires_authority` | Zero writes; event unconsumed & retryable |
| Authorized replacement (`reconcile`) | `p_allow_subscription_replacement = TRUE`, matching `p_expected_revision`, non-blank `billing_root_hash`, and dates/expiry non-null when `active`/`in_grace_period` | Marks old `superseded`, binds new `current`, clears `needs_reconciliation`, bumps `state_revision`; writes `EXCLUDED.*` directly (zero predecessor bleed) | Atomic |
| Incomplete replacement (`reconcile`) | Missing `billing_root_hash` or missing dates/expiry on `active`/`in_grace_period` | Raises `23514` `subscription_ordering_incomplete_replacement` | Zero writes |
| Same-second identical material webhook (existing or fresh sub) | `p_event_created = last_event_created` & unmerged `last_event_payload_snapshot IS NOT DISTINCT FROM v_incoming_snap` (UTC microsecond strings; or strict column fallback when snapshot is `NULL`) | Returns `{"applied": false, "reason": "same_second_noop"}` | Receipt persisted; equal partials (`NULL` then `NULL`) stay active & retain legitimate `t=900` fields; **limitation:** when `last_event_payload_snapshot` is `NULL` (post-rollback/reapplied/reconciled), partial same-second payloads fail closed into `same_second_reconciliation_required` |
| **ALL** same-second conflicting material webhooks (incl. existing complete sub `t=900`: `H vs NULL`, `NULL vs H`, dates `present vs NULL`, `hash H vs J`, cancel-flag-only) | `p_event_created = last_event_created` & unmerged snapshots differ | Returns `{"applied": false, "reason": "same_second_reconciliation_required", "needs_reconciliation": true}` | Receipt persisted; **deterministic fail-closed `status = 'expired'`**, OR'd `cancel_at_period_end`, `synced_at = NULL`, `needs_reconciliation = TRUE`, `state_revision` + 1 (`has_active_pro = FALSE`; comped users unaffected) |
| Incomplete recovery while `needs_reconciliation = TRUE` (webhook or `reconcile`, **even when `v_stored_sub IS NULL`**) | Active/grace missing `stripe_subscription_id`, blank/`NULL` `billing_root_hash`, or missing dates/expiry; OR `expired` on sub-bearing row missing `stripe_subscription_id`/hash | Raises `23514` `subscription_ordering_incomplete_recovery` | Zero writes; webhook event unconsumed & retryable; `needs_reconciliation` stays `TRUE` |
| Complete recovery while `needs_reconciliation = TRUE` | Identity-matched complete snapshot | Writes `EXCLUDED.*` directly (zero disputed-field reuse), clears `needs_reconciliation = FALSE`, restores `synced_at`, bumps `state_revision` | Atomic |
| Stale `service_reconcile_subscription` (revision or watermark) | `p_expected_revision <> state_revision` OR `p_provider_event_created < last_event_created` | Raises `40001` `stale_revision` / `stale_evidence` | Zero writes |
| Legacy `service_upsert_subscription` | Bootstrap (`NOT v_has_sub_row`, preserves `NULL` `synced_at`) or genuine no-op (`NOT needs_reconciliation`) allowed; ALL material edits raise `40001` | Fail-closed | Zero writes on reject |
| Rollback additive column drop (`0008.rollback.sql`) | `LOCK TABLE private.subscriptions IN ACCESS EXCLUSIVE MODE` | Drops 6 additive columns **ONLY IF `count(*) = 0`**; preserves for ANY populated DB (incl. customer-only row with default `state_revision = 1`) | Revision continuity guaranteed across reapply |
| Reapplication after rollback (`0008.sql`) | Detects existing `state_revision` column | Resets `A`'s binding time/event ID on `A -> B`, **reasserts `status = 'expired'`, `synced_at = NULL` on all `needs_reconciliation = TRUE` rows**, fails closed on return-to-superseded-ID (`23514`), and on **ALL** rows bumps `state_revision` and clears `last_event_payload_snapshot`, `last_applied_event_id`, and `last_applied_event_type` to `NULL` | Invalidates pre-rollback tokens & unverifiable snapshots (including unchanged subscription IDs & equal timestamps) |

---

## 3. Lock Acquisition Order

`0008` preserves the exact `0007` lock hierarchy:
- **`service_apply_stripe_webhook`:** `Event` -> `Account` -> `Customer[ASC]` -> `Subscription[ASC]` -> `auth.users FOR KEY SHARE` -> `private.subscriptions FOR UPDATE` -> `events`/`identities` -> link & lifecycle inserts -> `subscriptions` upsert.
- **`service_reconcile_subscription` & `service_upsert_subscription`:** `Account` -> `Customer[ASC]` -> `Subscription[ASC]` -> `auth.users FOR KEY SHARE` -> `private.subscriptions FOR UPDATE` -> `state_revision`, watermark, and recovery-completeness checks -> link & lifecycle inserts -> `subscriptions` upsert.
- **DDL / Rollback / Reapplication:** `LOCK TABLE private.subscriptions IN SHARE ROW EXCLUSIVE MODE` (forward) / `ACCESS EXCLUSIVE MODE` (rollback) before checking row counts or reconciling lifecycle rows.

---

## 4. Required Future Edge Function & Reader Cutover (NOT Implemented in `02C-2B-R2`)

1. **`_shared/runtime.ts` & `stripe-billing/handler.ts`:**
   - Capture `expectedRevision = sub.state_revision ?? 0` **before** calling Stripe; keep HTTP calls outside DB transactions.
   - On `40001` (`stale_revision`/`stale_evidence`), re-read **both** `getSubscription` and Stripe before retrying (never retry stale provider data with a newer revision).
   - Pass `p_allow_subscription_replacement = TRUE` only when Stripe authoritatively confirms same customer, account-bound session/subscription metadata, non-superseded ID, and complete snapshot.
   - Treat `needs_reconciliation = TRUE` or `synced_at IS NULL` as not freshly verified (bypass cooldown cache).
   - **SQL vs caller responsibility:** SQL can enforce completeness, revision CAS, and watermark monotonicity, but cannot itself prove that a `NULL`-watermark `service_reconcile_subscription` call reflects a genuinely fresh Stripe API read; the Edge caller owns performing a fresh external read before calling `reconcile`.
2. **`stripe-webhook/handler.ts`:**
   - Handle `same_second_reconciliation_required` (trigger async authoritative reconcile) and `historical_subscription_ignored` (HTTP `200`).
   - Keep customer-only `charge.refunded` adjudication separate and unsafe for live cutover until subscription attribution is implemented.

---

## 5. Cross-Draft & R1-to-R3 Regression Coverage Map

Do **not** alter `0007_subscription_ownership.tests.sql`. Under `0006 + 0007 + 0008`, `T04e`, `T04f`, `T05f`, `T05g`, `T05i`, `T05m`, and `T10b` intentionally fail because `0008` closes unguarded replacement and unversioned overwrite paths.

| R1 Case | R2 Status | R3 Status | What It Proves |
|---|---|---|---|
| `T04d0` / `T04d1` | Dropped | **Restored** | Stale-revision recovery (`40001`) while disputed does not clear `needs_reconciliation` |
| `T05d` | Dropped | **Restored** | Stale `expected_revision = 1` after concurrent webhook raises `40001` `stale_revision` |
| `T05d4` / `T05d4b` | Dropped | **Restored** | Zero provider watermark `0` vs stored `60` raises `40001` `stale_evidence`, row unchanged |
| `T05g` / `T05h1` / `T05h4` | Dropped | **Restored** | Unversioned (`NULL`), equal-time (`50`), and ambiguous-state legacy overwrites raise `40001` |
| `T06b` / `T06c` | Dropped | **Restored + hardened** | Equal-time refund flags ambiguity; newer unattributed refund on disputed sub-bearing row blocked (`23514`, `T06b2`); ordinary non-disputed control (`v_uid_cr`) documents deferred attribution |
| `T07c1`–`T07c3` | Dropped | **Restored** | Direct `service_role` `INSERT`, `authenticated` `SELECT`, and `anon` `SELECT` denied on `subscription_lifecycle_state` |
| New R3 Package A (`sh1`/`sh2`, `sd1`/`sd2`, `hj1`/`hj2`) | N/A | **Added** | Symmetric same-second `hash=H vs NULL`, `dates vs NULL`, `hash=H vs J` in both orders + `T06q` reader checks |
| New R3 Package B (`co1`/`co2`) | N/A | **Added** | Customer-only unresolved row rejects missing sub_id/blank hash on both writers (`23514`, unconsumed) + valid recovery via reconcile and actual rejected-event retry (`evt_co2_retry`) + duplicate replay |
| New R4 `T04_EX_*` | N/A | **Preserved** | Existing complete subscription (`t=900`): `H vs NULL`, `NULL vs H`, `NULL vs NULL`, `H vs H`, dup replay, and newer partial update (`t=1001`) across all 4 fields (`billing_root_hash`, `period_start`, `period_end`, `effective_expires_at`) + `T06q` checks |
| New R5 `T04_R5_SNAP_NULL_*` | N/A | **Added** | Strict typed fallback when `last_event_payload_snapshot IS NULL` (post-rollback/reapply/reconcile): conflicting same-second (`expired`), exact match (`active`), partial (`billing_root_hash=NULL`), and unresolved recovery + dup replay + `T06q` checks |
| New R5 `T04_TZ_*` | N/A | **Added** | Session-`TimeZone`-independent UTC microsecond snapshot equivalence across all 3 timestamp fields: `UTC→NY`, `NY→UTC`, seasonal offsets (`-05:00`/`-04:00` vs `+05:30`), fractional seconds, 1-µs diffs (all 3 fields), `NULL` vs populated (both orders), identical partials, caller `TimeZone` preservation + `T06q` checks |

---

## 6. Read-Only Preflight Audit Queries (Run BEFORE Applying `0008`)

```sql
SELECT s.user_id, s.stripe_customer_id, s.stripe_subscription_id
FROM private.subscriptions s LEFT JOIN auth.users u ON u.id = s.user_id
WHERE u.id IS NULL;

SELECT stripe_subscription_id, array_agg(DISTINCT user_id ORDER BY user_id) AS accounts
FROM private.subscriptions WHERE stripe_subscription_id IS NOT NULL
GROUP BY stripe_subscription_id HAVING count(DISTINCT user_id) > 1;

SELECT count(*) AS historical_link_count
FROM private.subscription_ownership_links l
LEFT JOIN private.subscriptions s
  ON s.user_id = l.account_id_snapshot AND s.stripe_subscription_id = l.stripe_subscription_id
WHERE s.user_id IS NULL;

SELECT count(*) AS unversioned_subscription_count
FROM private.subscriptions WHERE COALESCE(last_event_created, 0) = 0;
```

---

## 7. Executable Multi-Session Concurrency & Rollback Procedures (`P08-A`–`P08-F6`, UNEXECUTED)

### 7.1 Reusable OBS / Release Template

Run in **OBS** (replace `<s1_pid>` and `<s2_pid>`). Record worker completion timestamps separately from post-error observer timestamps (`worker_completed_at` vs `obs_after_error_at`):

```sql
SELECT pg_catalog.clock_timestamp() AS observed_at,
       pid AS worker_pid,
       pg_catalog.pg_blocking_pids(pid) AS blocking_pids,
       wait_event_type, wait_event, state
FROM pg_catalog.pg_stat_activity
WHERE pid = <s2_pid>;

SELECT pg_catalog.clock_timestamp() AS confirmed_at
WHERE <s1_pid> = ANY (pg_catalog.pg_blocking_pids(<s2_pid>));

-- Capture before sending COMMIT; or ROLLBACK; to S1:
SELECT pg_catalog.clock_timestamp() AS release_requested_at;
-- In S1 immediately after COMMIT; or ROLLBACK;:
SELECT pg_catalog.clock_timestamp() AS release_completed_at;
-- In S2 immediately after statement (if no error):
SELECT pg_catalog.clock_timestamp() AS worker_completed_at;
-- If S2 errors (25P02 aborted tx), OBS records upper-bound only:
SELECT pg_catalog.clock_timestamp() AS obs_after_error_at;
```

### 7.2 `P08-A` — Webhook Advances Revision While Slower Reconcile Waits (`40001`)
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000a001', 'p08-a@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_reconcile_subscription(
  '00000000-0000-4000-8100-00000000a001'::uuid, 'cus_p08_a', 'sub_p08_a', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days',
  'hash_p08_a', 0, 10, FALSE, 'reconcile', pg_catalog.now()
);
-- S1:
SELECT pg_catalog.pg_backend_pid() AS s1_pid;
BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
SELECT public.service_apply_stripe_webhook(
  'evt_p08_a_del', 'customer.subscription.deleted', 20,
  '00000000-0000-4000-8100-00000000a001'::uuid, 'cus_p08_a', 'sub_p08_a', 'expired', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now(), pg_catalog.now(), 'hash_p08_a'
);
-- S2 (blocks on Account lock with stale expected_revision = 1):
SELECT pg_catalog.pg_backend_pid() AS s2_pid;
BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
SELECT public.service_reconcile_subscription(
  '00000000-0000-4000-8100-00000000a001'::uuid, 'cus_p08_a', 'sub_p08_a', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days',
  'hash_p08_a', 1, 15, FALSE, 'reconcile', pg_catalog.now()
);
-- Run OBS template -> S1 COMMIT; -> S2 raises 40001 subscription_ordering_stale_revision -> S2 ROLLBACK;
SELECT status, state_revision, last_event_created, needs_reconciliation
FROM private.subscriptions WHERE user_id = '00000000-0000-4000-8100-00000000a001'::uuid;
-- Expected: expired | 2 | 20 | false
```

### 7.3 `P08-B1` & `P08-B2` — Competing Same-Second Webhooks (Both Orders, Independent Fixtures)
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES
  ('00000000-0000-4000-8100-00000000b001', 'p08-b1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8100-00000000b002', 'p08-b2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');

-- P08-B1 (active then expired @ t=1000):
-- S1:
BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
SELECT public.service_apply_stripe_webhook(
  'evt_p08_b1_act', 'customer.subscription.updated', 1000,
  '00000000-0000-4000-8100-00000000b001'::uuid, 'cus_p08_b1', 'sub_p08_b1', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days', 'hash_p08_b1'
);
-- S2:
BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
SELECT public.service_apply_stripe_webhook(
  'evt_p08_b1_del', 'customer.subscription.deleted', 1000,
  '00000000-0000-4000-8100-00000000b001'::uuid, 'cus_p08_b1', 'sub_p08_b1', 'expired', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days', 'hash_p08_b1'
);
-- OBS -> S1 COMMIT; -> S2 COMMIT;

-- P08-B2 (expired then active @ t=1000):
-- S1:
BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
SELECT public.service_apply_stripe_webhook(
  'evt_p08_b2_del', 'customer.subscription.deleted', 1000,
  '00000000-0000-4000-8100-00000000b002'::uuid, 'cus_p08_b2', 'sub_p08_b2', 'expired', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days', 'hash_p08_b2'
);
-- S2:
BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
SELECT public.service_apply_stripe_webhook(
  'evt_p08_b2_act', 'customer.subscription.updated', 1000,
  '00000000-0000-4000-8100-00000000b002'::uuid, 'cus_p08_b2', 'sub_p08_b2', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days', 'hash_p08_b2'
);
-- OBS -> S1 COMMIT; -> S2 COMMIT;
SELECT user_id, status, synced_at IS NULL AS synced_null, needs_reconciliation, state_revision, private.has_active_pro(user_id) AS pro
FROM private.subscriptions
WHERE user_id IN ('00000000-0000-4000-8100-00000000b001'::uuid, '00000000-0000-4000-8100-00000000b002'::uuid)
ORDER BY user_id;
-- Expected BOTH rows: expired | true | true | 2 | false
```

### 7.4 `P08-C` — Historical Event (`t=30`) vs Authorized Replacement (`t=12`)
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000c001', 'p08-c@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_reconcile_subscription(
  '00000000-0000-4000-8100-00000000c001'::uuid, 'cus_p08_c', 'sub_p08_c_old', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days',
  'hash_c_old', 0, 10, FALSE, 'reconcile', pg_catalog.now()
);
-- S1:
BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
SELECT public.service_reconcile_subscription(
  '00000000-0000-4000-8100-00000000c001'::uuid, 'cus_p08_c', 'sub_p08_c_new', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '28 days', pg_catalog.now() + interval '28 days',
  'hash_c_new', 1, 12, TRUE, 'reconcile', pg_catalog.now()
);
-- S2:
BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
SELECT public.service_apply_stripe_webhook(
  'evt_p08_c_old_del', 'customer.subscription.deleted', 30,
  '00000000-0000-4000-8100-00000000c001'::uuid, 'cus_p08_c', 'sub_p08_c_old', 'expired', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now(), pg_catalog.now(), 'hash_c_old'
);
-- OBS -> S1 COMMIT; -> S2 returns historical_subscription_ignored -> S2 COMMIT;
SELECT stripe_subscription_id, status, last_event_created
FROM private.subscriptions WHERE user_id = '00000000-0000-4000-8100-00000000c001'::uuid;
-- Expected: sub_p08_c_new | active | 12
```

### 7.5 `P08-D` (Reconcile First) & `P08-E` (Deletion First)
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES
  ('00000000-0000-4000-8100-00000000d001', 'p08-d@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8100-00000000e001', 'p08-e@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');

-- P08-D: S1 holds reconcile; S2 deletes auth.users (blocks on FOR KEY SHARE):
-- S1:
BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
SELECT public.service_reconcile_subscription(
  '00000000-0000-4000-8100-00000000d001'::uuid, 'cus_p08_d', 'sub_p08_d', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days',
  'hash_p08_d', 0, 10, FALSE, 'reconcile', pg_catalog.now()
);
-- S2:
BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
DELETE FROM auth.users WHERE id = '00000000-0000-4000-8100-00000000d001'::uuid;
-- OBS -> S1 COMMIT; -> S2 COMMIT;
SELECT count(*) FROM private.subscription_lifecycle_state WHERE stripe_subscription_id = 'sub_p08_d' AND user_id IS NULL;
-- Expected: 1

-- P08-E: S1 holds DELETE FROM auth.users; S2 calls reconcile:
-- S1:
BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
DELETE FROM auth.users WHERE id = '00000000-0000-4000-8100-00000000e001'::uuid;
-- S2:
BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s';
SELECT public.service_reconcile_subscription(
  '00000000-0000-4000-8100-00000000e001'::uuid, 'cus_p08_e', 'sub_p08_e', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days',
  'hash_p08_e', 0, 10, FALSE, 'reconcile', pg_catalog.now()
);
-- OBS -> S1 COMMIT; -> S2 raises 23503 subscription_ownership_deleted_account -> S2 ROLLBACK;
SELECT (SELECT count(*) FROM private.subscriptions WHERE stripe_subscription_id = 'sub_p08_e')
     + (SELECT count(*) FROM private.subscription_lifecycle_state WHERE stripe_subscription_id = 'sub_p08_e')
     + (SELECT count(*) FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_p08_e');
-- Expected: 0
```

### 7.6 `P08-F1`–`P08-F6` — Executable Rollback, Reapplication & Negative Control Procedures (Fresh Instances)

Always invoke `0008_subscription_ordering.rollback.sql` via `psql -X -v ON_ERROR_STOP=1` (**NO `--single-transaction`**).

#### `P08-F1` — Baseline Capture & Empty Rollback (All 7 Additive Columns & Draft-Only Helpers)
```sql
SELECT p.proname,
       pg_catalog.md5(pg_catalog.replace(pg_catalog.pg_get_functiondef(p.oid), E'\r\n', E'\n')) AS def_md5,
       pg_catalog.has_function_privilege('service_role', p.oid, 'EXECUTE') AS sr,
       pg_catalog.has_function_privilege('authenticated', p.oid, 'EXECUTE') AS au,
       pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE') AS an
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('service_get_subscription', 'service_upsert_subscription', 'service_apply_stripe_webhook')
ORDER BY p.proname;

-- After applying 0008 on empty DB and executing 0008_subscription_ordering.rollback.sql:
SELECT (pg_catalog.to_regclass('private.subscription_lifecycle_state') IS NULL) AS life_dropped,
       (pg_catalog.to_regprocedure('public.service_reconcile_subscription(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, bigint, boolean, text, timestamptz)') IS NULL) AS rec_dropped,
       (pg_catalog.to_regprocedure('private.apply_ordered_subscription_write(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz, text, text, boolean, boolean, boolean, text, jsonb)') IS NULL) AS writer_dropped,
       (pg_catalog.to_regprocedure('private.guard_subscription_lifecycle_immutability()') IS NULL) AS guard_dropped,
       NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_attribute a
         JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'private' AND c.relname = 'subscriptions'
           AND a.attname IN ('state_revision','current_subscription_bound_at','last_applied_event_id','last_applied_event_type','needs_reconciliation','reconciliation_reason','last_event_payload_snapshot')
           AND NOT a.attisdropped
       ) AS all_7_cols_dropped;
-- Expected: t | t | t | t | t, and function MD5 + grant query above matches baseline verbatim.
```

#### `P08-F2` — Customer-Only Row Rollback, `0007` Update & Revision Continuity
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000f002', 'p08-f2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_upsert_subscription('00000000-0000-4000-8100-00000000f002'::uuid, 'cus_p08_f2', NULL, 'expired', FALSE, NULL, NULL, NULL, NULL, NULL, NULL);
-- Execute 0008_subscription_ordering.rollback.sql (expect RAISE NOTICE preserving additive columns).
SELECT public.service_upsert_subscription(
  '00000000-0000-4000-8100-00000000f002'::uuid, 'cus_p08_f2', 'sub_p08_f2', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days',
  'hash_f2', 10, pg_catalog.now()
);
-- Reapply 0008_subscription_ordering.sql (--single-transaction).
SELECT state_revision FROM private.subscriptions WHERE user_id = '00000000-0000-4000-8100-00000000f002'::uuid;
-- Expected: 2 (pre-rollback token 1 invalidated).
DO $$
DECLARE v_ok boolean := FALSE;
BEGIN
  BEGIN
    PERFORM public.service_reconcile_subscription(
      '00000000-0000-4000-8100-00000000f002'::uuid, 'cus_p08_f2', 'sub_p08_f2', 'active', FALSE,
      pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days',
      'hash_f2', 1, 12, FALSE, 'reconcile', pg_catalog.now()
    );
  EXCEPTION WHEN serialization_failure THEN v_ok := TRUE;
  END;
  IF NOT v_ok THEN RAISE EXCEPTION 'P08-F2 failed: stale revision 1 accepted after reapply'; END IF;
END;
$$;
SELECT public.service_reconcile_subscription(
  '00000000-0000-4000-8100-00000000f002'::uuid, 'cus_p08_f2', 'sub_p08_f2', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days',
  'hash_f2', 2, 12, FALSE, 'reconcile', pg_catalog.now()
);
```

#### `P08-F3a` — Populated No-Change Reapplication
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000f03a', 'p08-f3a@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_reconcile_subscription(
  '00000000-0000-4000-8100-00000000f03a'::uuid, 'cus_p08_f3a', 'sub_p08_f3a', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days',
  'hash_f3a', 0, 10, FALSE, 'reconcile', pg_catalog.now()
);
-- Execute 0008 rollback (no intervening write), then reapply 0008:
SELECT count(*) AS curr_cnt FROM private.subscription_lifecycle_state
WHERE account_id_snapshot = '00000000-0000-4000-8100-00000000f03a'::uuid AND lifecycle_status = 'current';
SELECT state_revision, last_event_payload_snapshot IS NULL AS snap_cleared,
       last_applied_event_id IS NULL AS evt_cleared, last_applied_event_type IS NULL AS type_cleared
FROM private.subscriptions WHERE user_id = '00000000-0000-4000-8100-00000000f03a'::uuid;
-- Expected: curr_cnt = 1, state_revision = 2, snap_cleared = t, evt_cleared = t, type_cleared = t.
```

#### `P08-F3b` — `0007` Same-ID Update Reapplication
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000f003', 'p08-f3@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_reconcile_subscription(
  '00000000-0000-4000-8100-00000000f003'::uuid, 'cus_p08_f3', 'sub_p08_f3', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days',
  'hash_f3', 0, 10, FALSE, 'reconcile', pg_catalog.now()
);
-- Execute 0008 rollback (preserves lifecycle & additive cols).
SELECT public.service_upsert_subscription(
  '00000000-0000-4000-8100-00000000f003'::uuid, 'cus_p08_f3', 'sub_p08_f3', 'active', TRUE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '21 days', pg_catalog.now() + interval '21 days',
  'hash_f3_upd', 15, pg_catalog.now()
);
-- Reapply 0008 -> assert single 'current' lifecycle row, state_revision = 2, snapshot & event metadata cleared:
SELECT count(*) AS curr_cnt FROM private.subscription_lifecycle_state
WHERE account_id_snapshot = '00000000-0000-4000-8100-00000000f003'::uuid AND lifecycle_status = 'current';
SELECT state_revision, last_event_payload_snapshot IS NULL AS snap_cleared,
       last_applied_event_id IS NULL AS evt_cleared, last_applied_event_type IS NULL AS type_cleared
FROM private.subscriptions WHERE user_id = '00000000-0000-4000-8100-00000000f003'::uuid;
-- Expected: curr_cnt = 1, state_revision = 2, snap_cleared = t, evt_cleared = t, type_cleared = t.
```

#### `P08-F4` — `0007` `A -> B` Replacement During Rollback Window
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000f004', 'p08-f4@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_apply_stripe_webhook(
  'evt_f4_a', 'customer.subscription.created', 10,
  '00000000-0000-4000-8100-00000000f004'::uuid, 'cus_p08_f4', 'sub_p08_f4_a', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days', 'hash_f4_a'
);
-- Execute 0008 rollback, then under restored 0007 replace sub_p08_f4_a -> sub_p08_f4_b:
SELECT public.service_upsert_subscription(
  '00000000-0000-4000-8100-00000000f004'::uuid, 'cus_p08_f4', 'sub_p08_f4_b', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '28 days', pg_catalog.now() + interval '28 days',
  'hash_f4_b', 20, pg_catalog.now()
);
-- Reapply 0008 -> assert A superseded by B, B current, old event metadata & snapshot cleared:
SELECT stripe_subscription_id, lifecycle_status, superseded_by_subscription_id
FROM private.subscription_lifecycle_state
WHERE account_id_snapshot = '00000000-0000-4000-8100-00000000f004'::uuid
ORDER BY stripe_subscription_id;
SELECT stripe_subscription_id, last_applied_event_id IS NULL AS evt_cleared,
       last_applied_event_type IS NULL AS type_cleared, last_event_payload_snapshot IS NULL AS snap_cleared
FROM private.subscriptions WHERE user_id = '00000000-0000-4000-8100-00000000f004'::uuid;
-- Expected: sub_p08_f4_a | superseded | sub_p08_f4_b ; sub_p08_f4_b | current | NULL ; evt_cleared=t, type_cleared=t, snap_cleared=t.
```

#### `P08-F4b1` — Disputed Same-ID Reactivated Under `0007` Reapplication Guard
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000f04b', 'p08-f4b@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_apply_stripe_webhook('evt_f4b_1', 'customer.subscription.updated', 100, '00000000-0000-4000-8100-00000000f04b'::uuid, 'cus_f4b', 'sub_f4b', 'active', FALSE, pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days', 'hash_f4b_1');
SELECT public.service_apply_stripe_webhook('evt_f4b_2', 'customer.subscription.deleted', 100, '00000000-0000-4000-8100-00000000f04b'::uuid, 'cus_f4b', 'sub_f4b', 'expired', FALSE, pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days', 'hash_f4b_1');
-- Execute 0008 rollback. Under restored 0007, reactivate with fresh synced_at:
SELECT public.service_upsert_subscription('00000000-0000-4000-8100-00000000f04b'::uuid, 'cus_f4b', 'sub_f4b', 'active', FALSE, pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days', 'hash_f4b_1', 100, pg_catalog.now());
-- Reapply 0008 -> MUST reassert status='expired', synced_at IS NULL, snap IS NULL, needs_reconciliation=TRUE, has_active_pro=FALSE, rev=3:
SELECT status, synced_at IS NULL AS synced_null, last_event_payload_snapshot IS NULL AS snap_null, needs_reconciliation, state_revision, private.has_active_pro(user_id) AS pro
FROM private.subscriptions WHERE user_id = '00000000-0000-4000-8100-00000000f04b'::uuid;
-- Expected: expired | t | t | t | 3 | f.
```

#### `P08-F4b2` — Disputed `A -> B` Replacement Under `0007` Reapplication Guard (Full Snapshot Preservation)
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000f4b2', 'p08-f4b2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_apply_stripe_webhook('evt_f4b2_1', 'customer.subscription.updated', 100, '00000000-0000-4000-8100-00000000f4b2'::uuid, 'cus_f4b2', 'sub_f4b2_a', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_f4b2_a');
SELECT public.service_apply_stripe_webhook('evt_f4b2_2', 'customer.subscription.deleted', 100, '00000000-0000-4000-8100-00000000f4b2'::uuid, 'cus_f4b2', 'sub_f4b2_a', 'expired', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_f4b2_a');
-- Execute 0008 rollback. Under restored 0007, replace A -> B:
SELECT public.service_upsert_subscription('00000000-0000-4000-8100-00000000f4b2'::uuid, 'cus_f4b2', 'sub_f4b2_b', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-03-15T10:00:00+00:00'::timestamptz, '2035-03-15T10:00:00+00:00'::timestamptz, 'hash_f4b2_b', 110, pg_catalog.now());
-- Reapply 0008, capture COMPLETE deterministically ordered JSONB snapshots before rejected rev-2 call:
SELECT pg_catalog.jsonb_build_object(
  'sub', (SELECT pg_catalog.to_jsonb(s) FROM private.subscriptions s WHERE s.user_id = '00000000-0000-4000-8100-00000000f4b2'::uuid),
  'life', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(x) ORDER BY x.stripe_subscription_id) FROM private.subscription_lifecycle_state x WHERE x.account_id_snapshot = '00000000-0000-4000-8100-00000000f4b2'::uuid), '[]'::jsonb),
  'evts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(e) ORDER BY e.event_id) FROM private.stripe_webhook_events e WHERE e.event_id IN ('evt_f4b2_1','evt_f4b2_2')), '[]'::jsonb),
  'ids', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(i) ORDER BY i.event_id) FROM private.stripe_webhook_event_identities i WHERE i.event_id IN ('evt_f4b2_1','evt_f4b2_2')), '[]'::jsonb),
  'pro', private.has_active_pro('00000000-0000-4000-8100-00000000f4b2'::uuid)
) AS full_before_stale;
-- Call stale revision 2 -> MUST raise 40001 with prefix 'subscription_ordering_stale_revision:'.
-- Re-run the exact full_before_stale query -> MUST match byte-for-byte (zero mutation).
-- Verify authenticated get_pro_quota_status()->>'status' = 'expired'.
-- Duplicate replay of evt_f4b2_1 -> MUST return {"applied": false, "reason": "duplicate_event"} (zero rev bump).
-- Fresh complete reconcile at revision 3 -> MUST return applied=true, state_revision=4, status='active', has_active_pro=TRUE, get_pro_quota_status()->>'status'='active'.
```

#### `P08-F5` — Self-Contained Return-to-Superseded-ID Fails Closed (`23514`, Full Snapshot Preservation)
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000f005', 'p08-f5@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_reconcile_subscription('00000000-0000-4000-8100-00000000f005'::uuid, 'cus_p08_f5', 'sub_p08_f5_old', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_f5_old', 0, 10, FALSE, 'reconcile', pg_catalog.now());
SELECT public.service_reconcile_subscription('00000000-0000-4000-8100-00000000f005'::uuid, 'cus_p08_f5', 'sub_p08_f5_new', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-03-15T10:00:00+00:00'::timestamptz, '2035-03-15T10:00:00+00:00'::timestamptz, 'hash_f5_new', 1, 20, TRUE, 'reconcile', pg_catalog.now());
-- Execute 0008 rollback, then under restored 0007 force sub_p08_f5_old back onto private.subscriptions:
SELECT public.service_upsert_subscription('00000000-0000-4000-8100-00000000f005'::uuid, 'cus_p08_f5', 'sub_p08_f5_old', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_f5_old', 30, pg_catalog.now());
-- Capture COMPLETE deterministically ordered pre-reapply JSONB snapshot (ALL columns across ALL 5 tables):
SELECT pg_catalog.jsonb_build_object(
  'sub', (SELECT pg_catalog.to_jsonb(s) FROM private.subscriptions s WHERE s.user_id = '00000000-0000-4000-8100-00000000f005'::uuid),
  'life', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(x) ORDER BY x.stripe_subscription_id) FROM private.subscription_lifecycle_state x WHERE x.account_id_snapshot = '00000000-0000-4000-8100-00000000f005'::uuid), '[]'::jsonb),
  'links', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(l) ORDER BY l.stripe_subscription_id) FROM private.subscription_ownership_links l WHERE l.account_id_snapshot = '00000000-0000-4000-8100-00000000f005'::uuid), '[]'::jsonb),
  'evts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(e) ORDER BY e.event_id) FROM private.stripe_webhook_events e), '[]'::jsonb),
  'ids', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(i) ORDER BY i.event_id) FROM private.stripe_webhook_event_identities i), '[]'::jsonb)
) AS full_pre_reapply;
-- Reapply 0008_subscription_ordering.sql (--single-transaction):
-- Expected: FAIL with SQLSTATE 23514 prefix 'subscription_ordering_reapply_inconsistent_lifecycle:'.
-- Re-run the exact full_pre_reapply query -> MUST match byte-for-byte.
```

#### `P08-PROBE1A` — Same-ID Rollback/Reapply Conflict (`2035` Dates)
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000f101', 'p08-p1a@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_apply_stripe_webhook('evt_p1a_t10', 'customer.subscription.deleted', 10, '00000000-0000-4000-8100-00000000f101'::uuid, 'cus_p1a', 'sub_p1a', 'expired', FALSE, '2035-01-15T00:00:00+00:00'::timestamptz, '2035-02-15T00:00:00+00:00'::timestamptz, '2035-02-15T00:00:00+00:00'::timestamptz, 'hash_p1a');
-- Roll back 0008, apply active @ 20 through restored 0007, reapply 0008:
SELECT public.service_apply_stripe_webhook('evt_p1a_t20_act', 'customer.subscription.updated', 20, '00000000-0000-4000-8100-00000000f101'::uuid, 'cus_p1a', 'sub_p1a', 'active', FALSE, '2035-01-15T00:00:00+00:00'::timestamptz, '2035-03-01T00:00:00+00:00'::timestamptz, '2035-03-01T00:00:00+00:00'::timestamptz, 'hash_p1a_act');
-- After reapply 0008: MUST have state_revision=2, last_event_payload_snapshot IS NULL, last_applied_event_id IS NULL, last_applied_event_type IS NULL.
-- Send distinct evt_p1a_t20_exp reproducing expired @ 10 payload at t=20:
SELECT public.service_apply_stripe_webhook('evt_p1a_t20_exp', 'customer.subscription.deleted', 20, '00000000-0000-4000-8100-00000000f101'::uuid, 'cus_p1a', 'sub_p1a', 'expired', FALSE, '2035-01-15T00:00:00+00:00'::timestamptz, '2035-02-15T00:00:00+00:00'::timestamptz, '2035-02-15T00:00:00+00:00'::timestamptz, 'hash_p1a');
-- Expected: reason='same_second_reconciliation_required', status='expired', synced_at IS NULL, needs_reconciliation=TRUE, state_revision=3, has_active_pro=FALSE, get_pro_quota_status()->>'status'='expired', both receipt tables count=3, dup replay of evt_p1a_t20_exp='duplicate_event' (rev stays 3).
```

#### `P08-PROBE1B` — Same-ID Rollback/Reapply Exact Active Copy (`2035` Dates)
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000f102', 'p08-p1b@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_apply_stripe_webhook('evt_p1b_t10', 'customer.subscription.deleted', 10, '00000000-0000-4000-8100-00000000f102'::uuid, 'cus_p1b', 'sub_p1b', 'expired', FALSE, '2035-01-15T00:00:00+00:00'::timestamptz, '2035-02-15T00:00:00+00:00'::timestamptz, '2035-02-15T00:00:00+00:00'::timestamptz, 'hash_p1b');
-- Roll back 0008, apply active @ 20 through restored 0007, reapply 0008:
SELECT public.service_apply_stripe_webhook('evt_p1b_t20_act', 'customer.subscription.updated', 20, '00000000-0000-4000-8100-00000000f102'::uuid, 'cus_p1b', 'sub_p1b', 'active', FALSE, '2035-01-15T00:00:00+00:00'::timestamptz, '2035-03-01T00:00:00+00:00'::timestamptz, '2035-03-01T00:00:00+00:00'::timestamptz, 'hash_p1b_act');
-- After reapply 0008: send distinct exact copy of active @ 20 payload:
SELECT public.service_apply_stripe_webhook('evt_p1b_t20_act2', 'customer.subscription.updated', 20, '00000000-0000-4000-8100-00000000f102'::uuid, 'cus_p1b', 'sub_p1b', 'active', FALSE, '2035-01-15T00:00:00+00:00'::timestamptz, '2035-03-01T00:00:00+00:00'::timestamptz, '2035-03-01T00:00:00+00:00'::timestamptz, 'hash_p1b_act');
-- Expected: reason='same_second_noop', status='active', synced_at IS NOT NULL, needs_reconciliation=FALSE, state_revision=2, has_active_pro=TRUE, get_pro_quota_status()->>'status'='active', both receipt tables count=3, dup replay='duplicate_event' (rev stays 2).
```

#### `P08-PROBE1C` — Same-ID Update With Unchanged Event Timestamp & Partial Payload After Reapply
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000f103', 'p08-p1c@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_apply_stripe_webhook('evt_p1c_t20_a', 'customer.subscription.updated', 20, '00000000-0000-4000-8100-00000000f103'::uuid, 'cus_p1c', 'sub_p1c', 'active', FALSE, '2035-01-15T00:00:00+00:00'::timestamptz, '2035-02-15T00:00:00+00:00'::timestamptz, '2035-02-15T00:00:00+00:00'::timestamptz, 'hash_p1c_a');
-- Roll back 0008, update SAME sub_p1c at SAME event_created=20 with hash_p1c_b through restored 0007, reapply 0008:
SELECT public.service_upsert_subscription('00000000-0000-4000-8100-00000000f103'::uuid, 'cus_p1c', 'sub_p1c', 'active', FALSE, '2035-01-15T00:00:00+00:00'::timestamptz, '2035-02-15T00:00:00+00:00'::timestamptz, '2035-02-15T00:00:00+00:00'::timestamptz, 'hash_p1c_b', 20, pg_catalog.now());
-- After reapply 0008: snapshot is NULL, rev=2. Send distinct partial payload at t=20 (billing_root_hash=NULL):
SELECT public.service_apply_stripe_webhook('evt_p1c_t20_part', 'customer.subscription.updated', 20, '00000000-0000-4000-8100-00000000f103'::uuid, 'cus_p1c', 'sub_p1c', 'active', FALSE, '2035-01-15T00:00:00+00:00'::timestamptz, '2035-02-15T00:00:00+00:00'::timestamptz, '2035-02-15T00:00:00+00:00'::timestamptz, NULL);
-- Expected: fails closed ('same_second_reconciliation_required'), status='expired', synced_at IS NULL, needs_reconciliation=TRUE, state_revision=3, has_active_pro=FALSE, both receipt tables count=2.
```

#### `P08-PROBE2` — Cross-TimeZone Snapshot Equivalence, Seasonal Offsets, 1-µs Difference & Caller TZ Preservation
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000f201', 'p08-p2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
-- Session 1 (UTC):
SET TIME ZONE 'UTC';
SELECT public.service_apply_stripe_webhook('evt_p2_utc', 'customer.subscription.updated', 500, '00000000-0000-4000-8100-00000000f201'::uuid, 'cus_p2', 'sub_p2', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-07-15T10:00:00+00:00'::timestamptz, '2035-07-15T10:00:00+00:00'::timestamptz, 'hash_p2');
-- Stored JSON timestamps MUST be canonical UTC microsecond strings: '2035-01-15T10:00:00.000000Z', '2035-07-15T10:00:00.000000Z'.
-- Session 2 (America/New_York):
SET TIME ZONE 'America/New_York';
SELECT public.service_apply_stripe_webhook('evt_p2_ny', 'customer.subscription.updated', 500, '00000000-0000-4000-8100-00000000f201'::uuid, 'cus_p2', 'sub_p2', 'active', FALSE, '2035-01-15T05:00:00-05:00'::timestamptz, '2035-07-15T06:00:00-04:00'::timestamptz, '2035-07-15T06:00:00-04:00'::timestamptz, 'hash_p2');
-- Expected: reason='same_second_noop', state_revision=1, status='active', needs_reconciliation=FALSE, has_active_pro=TRUE, get_pro_quota_status()->>'status'='active', current_setting('TimeZone')='America/New_York', both receipt tables count=2, dup replay='duplicate_event'.
-- Genuine 1-microsecond difference (effective_expires_at + 1 us):
SELECT public.service_apply_stripe_webhook('evt_p2_1us', 'customer.subscription.updated', 500, '00000000-0000-4000-8100-00000000f201'::uuid, 'cus_p2', 'sub_p2', 'active', FALSE, '2035-01-15T05:00:00-05:00'::timestamptz, '2035-07-15T06:00:00-04:00'::timestamptz, '2035-07-15T06:00:00.000001-04:00'::timestamptz, 'hash_p2');
-- Expected: reason='same_second_reconciliation_required', state_revision=2, status='expired', synced_at IS NULL, needs_reconciliation=TRUE, has_active_pro=FALSE, get_pro_quota_status()->>'status'='expired', both receipt tables count=3.
```

#### `P08-F6` — Isolated `T08` Negative Control (`ON_ERROR_STOP=1` Safe)
```sql
DROP TABLE IF EXISTS pg_temp._b12_0008_baseline;
CREATE TEMP TABLE _b12_0008_baseline (tbl text PRIMARY KEY, cnt bigint NOT NULL);
INSERT INTO _b12_0008_baseline VALUES ('private.subscriptions', (SELECT pg_catalog.count(*) FROM private.subscriptions));
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8100-00000000f006', 'p08-f6@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_upsert_subscription('00000000-0000-4000-8100-00000000f006'::uuid, 'cus_p08_f6', NULL, 'expired', FALSE, NULL, NULL, NULL, NULL, NULL, NULL);
DO $$
DECLARE v_rec record; v_actual bigint; v_caught boolean := FALSE;
BEGIN
  BEGIN
    FOR v_rec IN SELECT tbl, cnt FROM pg_temp._b12_0008_baseline ORDER BY tbl LOOP
      EXECUTE 'SELECT pg_catalog.count(*) FROM ' || v_rec.tbl INTO v_actual;
      IF v_actual IS DISTINCT FROM v_rec.cnt THEN
        RAISE EXCEPTION 'T08 failed: table % expected count % after ROLLBACK, got %', v_rec.tbl, v_rec.cnt, v_actual;
      END IF;
    END LOOP;
  EXCEPTION WHEN raise_exception THEN v_caught := TRUE;
  END;
  IF NOT v_caught THEN RAISE EXCEPTION 'P08-F6 failed: T08 did not detect leaked row'; END IF;
END;
$$;
DELETE FROM auth.users WHERE id = '00000000-0000-4000-8100-00000000f006'::uuid;
DROP TABLE IF EXISTS pg_temp._b12_0008_baseline;
```

---

## 8. Disposable Database Execution Runbook (UNEXECUTED)

1. Fresh `--network none --pull=never` PostgreSQL 15.20 container + cached GoTrue `auth migrate`.
2. Apply unchanged `0001`–`0005`, `0006_checkout_attempts.sql`, `0007_subscription_ownership.sql`.
3. Capture baseline `0002`/`0007` RPC definitions (normalized MD5) & grants.
4. Run Section 6 read-only preflight audit queries.
5. Apply `0008_subscription_ordering.sql` (`--single-transaction`).
6. Run `0008_subscription_ordering.tests.sql` **twice** (`ON_ERROR_STOP=1`, verify `T08` runtime assertion passes).
7. Run `0006_checkout_attempts.tests.sql` against `0006 + 0007 + 0008`.
8. Execute `P08-A` through `P08-E` capturing exact blocking PIDs and separate worker vs observer timestamps.
9. Execute `P08-F1`–`P08-F6` on separate fresh instances.
10. Tear down only run-owned containers; verify pre-existing inventory untouched.
