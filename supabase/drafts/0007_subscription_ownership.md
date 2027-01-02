# Block12 — Draft 0007 (R2): Subscription Ownership Consistency & Coordination

**Assignment:** `B12-TRIAL-02C-2A-R2`
**Status:** Offline SQL candidate awaiting independent Codex Lead Engineer review. **Not applied, not executed, and not placed in `supabase/migrations/`. All SQL tests and concurrency procedures below are UNEXECUTED.**

---

## 1. Confirmed Defects & R1 Corrections

### 1.1 Original `0001` / `0002` Defects (Addressed in `0007`)
| ID | Source | Defect |
|---|---|---|
| A | `0002_rpcs_and_ttl_cron.sql:515–529` | `service_resolve_user_by_stripe` matched `(sub OR cus) LIMIT 1` with no conflict check and ignored `0006` linkage tables. |
| B | `0002_rpcs_and_ttl_cron.sql:456–513` | `service_upsert_subscription` accepted contradictory/cross-account IDs without coordination against `0006`. |
| C | `0002_rpcs_and_ttl_cron.sql:532–597` | `service_apply_stripe_webhook` trusted explicit `p_uid`, locked only `'webhook:' || COALESCE(p_uid, p_event_id)`, and inserted `stripe_webhook_events` before validating ownership. |
| D | `0001_core_tables_and_rls.sql:127–128` | Non-unique indexes did not prevent concurrent cross-account claims. |
| E | `0002` + `stripe-webhook/handler.ts:268` | Returned JSONB yields HTTP `200`; raising SQLSTATE exceptions ensures rejected writes surface as errors and never consume retryable events. |
| F | `0001` / `0002` | `DELETE FROM auth.users` cascades `private.subscriptions`, losing ownership evidence for pre-`0007` accounts. |

### 1.2 R1 Corrections (Section 131)
- **Package A (First-Write Legacy Subscription Replacement):** `private.apply_validated_subscription_upsert` now persists **BOTH** `v_stored_sub` and `v_sub` (plus both `v_stored_cus` and `v_cus`) in deterministic `ASC` order matching the held advisory locks **before** upserting `private.subscriptions`. Replacing a legacy subscription on its very first write via either `service_upsert_subscription` or `service_apply_stripe_webhook` never drops historical ownership of the old subscription ID.
- **Package B (Immutable Webhook Receipt Identity):** Added `private.stripe_webhook_event_identities` (`event_id` PK FK `ON DELETE CASCADE` to `private.stripe_webhook_events`, `event_created`, `stripe_customer_id`, `stripe_subscription_id`, `account_id_snapshot`, `recorded_at`), `SELECT`-only for `service_role`, guarded by `private.guard_webhook_event_identity_immutability()`. New receipts record immutable provider identifiers atomically across `applied`, `ignored`, and `stale_event` paths. Replays compare `event_created`, `stripe_customer_id`, `stripe_subscription_id`, and `account_id_snapshot` while preserving post-deletion `p_uid = NULL` retries and legacy pre-`0007` receipts (without inventing identity rows). Existing 90-day `private.run_ttl_cleanup()` cascades cleanly.
- **Package C (Regression Test Fixes):** Fixed `T07e1` (`23514` `subscription_ownership_identifier_mismatch` for `cus_b1 + sub_c2`), added `T07e1b` (`23505` `subscription_ownership_customer_conflict` for single-owner `cus_b1 + sub_b1`), fixed `T10` with fresh users `v_uid_sp1`/`v_uid_sp2` created before the savepoint with before/after existence checks, normalized `T01b` `DEFAULT pg_catalog.now()`, added pure `0006`-link-only `v_uid_chk_only`, expanded snapshots to 7 tables, and added exact error-prefix assertions.
- **Package D (Docs, Resolver Matrix & Runbook):** Corrected the safe-first-customer-bind resolver expectation (`v_uid_leg`), replaced the simplified lock list with actual source-traced lock paths across `0006`, `0007`, and `auth.users` deletion, added `P07-G` (deletion vs writer in both orders), moved preflight checks before applying `0007`, and separated setup, empty/non-empty rollback, and reapplication.

### 1.3 Real Edge Caller Compatibility
| Caller | File & Lines | Contract & Error Behavior |
|---|---|---|
| `createSubscriptionRpcDeps.getSubscription` | `supabase/functions/_shared/runtime.ts:48–58` | Untouched. Checkout links alone never grant Pro. |
| `createSubscriptionRpcDeps.upsertSubscription` | `supabase/functions/_shared/runtime.ts:59–77` | Exact 11-arg signature, `RETURNS void`, `service_role`-only. Throws on RPC error -> HTTP `500` via `stripe-billing/index.ts`. |
| `createStripeWebhookRpcDeps.resolveUserByStripe` | `supabase/functions/stripe-webhook/handler.ts:231–243` | Exact 2-arg signature, `RETURNS uuid`, `service_role`-only. Throws on RPC error -> HTTP `500`. |
| `createStripeWebhookRpcDeps.applyWebhook` | `supabase/functions/stripe-webhook/handler.ts:244–269` | Exact 12-arg signature, `RETURNS jsonb`, `service_role`-only. Throws on RPC error -> HTTP `500` (unconsumed, retryable). Intentional `duplicate_event`/`ignored`/`stale_event` return HTTP `200`. |
| `createLiveDeleteAccountDeps` | `supabase/functions/delete-account/handler.ts:199–226` | `BEFORE DELETE ON private.subscriptions` preserves unambiguous ownership links with `user_id = NULL`. |

> **Known blocker for separate event-ordering assignment (out of scope for `0007`):** Because `0007` preserves `0002`'s single account-level `last_event_created` watermark without per-subscription precedence, a delayed/out-of-order webhook referencing a **historical** subscription ID (`sub_old`) with an `event_created` timestamp **greater** than the active replacement subscription's `last_event_created` can overwrite active access. In `0007_subscription_ownership.tests.sql`, `T05l4` therefore exercises an older historical timestamp (`11 < 12`, returning `stale_event` and leaving active `sub_lru_new` unchanged), while `T05l5` separately verifies current-subscription retry (`13 > 12`). Fixing later-timestamp historical subscription events is an explicit blocker for the separate event-ordering assignment.

> **Future Edge note (out of scope here):** Permanent ownership conflicts (`23505`/`23514`/`23503`) currently surface as HTTP `500`; alertable permanent-conflict vs transient-retry classification belongs to later Edge work.

---

## 2. Ownership, Resolver & Webhook Replay Matrix

| Case | Supplied Inputs | Existing DB State | `service_resolve_user_by_stripe` | Writers (`upsert` / `webhook`) | DB Side Effects |
|---|---|---|---|---|---|
| Null / blank IDs | `(NULL, NULL)` / `('', '   ')` | Any | `NULL` | Upsert `p_uid = NULL` -> `22023`; live `p_uid` preserves stored IDs | None on reject |
| Unseen IDs | `(cus_new, sub_new)` | Not present | `NULL` | Live `p_uid` -> binds & persists links + sub; webhook `p_uid = NULL` -> `ignored` (records event + identity) | Atomic on accept |
| `0006` link only | `(cus_a, NULL)` / `(cus_a, sub_new)` | Only in `checkout_customer_links` / `checkout_attempts` | `v_uid_a` | `v_uid_a` succeeds (`has_active_pro = false` until real sub); other `p_uid` -> `23505` | None on reject |
| Legacy sub w/o links | `(cus_leg, sub_leg)` | Only in `private.subscriptions` | `v_uid_leg` | `v_uid_leg` backfills both link tables; other `p_uid` -> `23505` | None on reject |
| Legacy first-write replacement | `(cus_lru, sub_lru_new)` | `v_uid_lru` has `(cus_lru, sub_lru_old)` w/ zero links | `v_uid_lru` (for old or new) | Persists **BOTH** `sub_lru_old` and `sub_lru_new` + `cus_lru`, sets `sub_lru_new` current | Atomic on accept; none on reject |
| Safe first customer bind | `(cus_new, sub_leg)` | `v_uid_leg` has `(NULL, sub_leg)` | **`v_uid_leg`** (unambiguous live sub owner; verified in `T05b2`) | `v_uid_leg` binds `cus_new` + backfills `sub_leg` | Atomic on accept |
| Same-cus sub replacement | `(cus_c, sub_c2)` | `v_uid_c` owns `cus_c` + `sub_c1` | `v_uid_c` | Updates active sub to `sub_c2`, retains `sub_c1` link | Atomic on accept |
| Cross-ID mismatch (both dirs) | `(cus_a, sub_b)` / `(cus_b, sub_a)` | `cus` on A, `sub` on B | `23514` `identifier_mismatch` | `23514` `identifier_mismatch` | Zero writes; event unconsumed |
| Unseen cus mismatch | `(cus_unseen, sub_b)` | `sub_b` on B who already binds `cus_b` | `23514` `customer_mismatch` | `23514` `customer_mismatch` | Zero writes; event unconsumed |
| Single-owner conflict / hijack | `(cus_b, sub_new)` or `(cus_b, sub_b)` w/ `p_uid = att` | `cus_b`/`sub_b` owned by B | N/A | `23505` `customer_conflict` / `subscription_conflict` | Zero writes; event unconsumed |
| Actionable webhook, `p_uid = NULL` | `(cus_c, sub_c2)`, `p_uid = NULL`, `p_status = 'active'` | Owned by live `v_uid_c` | `v_uid_c` | `23514` `unresolved_owner` | Zero writes; event unconsumed |
| Deleted account (sole owner) | `(cus_del, NULL)` / `(NULL, sub_del)` | `account_id_snapshot` not in `auth.users` | `NULL` (cross-ID w/ live -> `23514`) | `23503` `deleted_account` | Zero writes; event unconsumed |
| Ambiguous historical dup | `(cus_dup, ...)` / `(..., sub_dup)` | `> 1` distinct owners | `23505` `ambiguous_*` | `23505` (even w/ `NULL` supplied IDs) | Zero writes; never guesses winner |
| Invalid `p_status` | `'trialing'` / `'bogus'` / upsert `NULL` | Any | N/A | `23514` `invalid_status` | Zero writes; event unconsumed |
| Webhook replay (new `0007` receipt, matching) | Same `event_id`, `event_type`, `event_created`, `cus`, `sub`, compatible `p_uid` (changed derived `p_status` allowed) | In `events` + `identities` | N/A | `{"applied": false, "reason": "duplicate_event"}` (incl. post-deletion `p_uid = NULL` retry) | Zero writes |
| Webhook replay (new `0007` receipt, conflicting) | Same `event_id` w/ altered `event_type`, `event_created`, `cus`, `sub`, or different `p_uid` (incl. customer-only `charge.refunded`) | In `events` + `identities` | N/A | `23514` `webhook_event_conflict` or `23505` `*_conflict` | Zero writes |
| Webhook replay (ignored unseen, matching vs different cus) | Same `event_id`, `p_uid = NULL`, `cus_u1` vs `cus_u2` | In `events` + `identities` (`account_id_snapshot = NULL`) | N/A | `cus_u1` -> `duplicate_event`; `cus_u2` -> `23514` | Zero writes |
| Webhook replay (legacy pre-`0007` receipt) | Same `event_id` | In `events` only (NO `identities` row) | N/A | Matches metadata + current ownership -> `duplicate_event` (does **NOT** invent identity row); conflicts -> `23514`/`23505` | Zero writes |
| Stale webhook (legitimate vs contradictory) | `p_event_created < last_event_created` | `subscriptions` row exists | N/A | Legitimate -> `stale_event` (records event + identity); cross-ID -> `23514`; single-owner -> `23505` | Zero writes on reject |

---

## 3. Source-Traced Lock Acquisition Paths & Deletion Analysis

Deadlock freedom is **not claimed as proven** until multi-session runtime verification completes. Below are the exact lock orders traced from the current SQL sources:

### 3.1 `0006` Draft RPC Paths (Unchanged)
| RPC | Exact Lock Order |
|---|---|
| `service_reserve_checkout_attempt` | `Account('checkout_attempt:' \|\| uid)` -> `request_keys`/`attempts FOR UPDATE` -> `Customer('checkout_customer:' \|\| cus)` (via `validate_and_lock_checkout_customer`) -> `checkout_customer_links` insert |
| `service_mark_checkout_dispatching` | `Account` -> `checkout_attempts FOR UPDATE` -> `Customer` -> `checkout_customer_links` insert |
| `service_bind_checkout_session` | `Account` -> `checkout_attempts FOR UPDATE` -> `Customer` -> `checkout_customer_links` insert |
| `service_complete_checkout_attempt` | Phase 1 read-only resolution -> `Account` -> `checkout_attempts FOR UPDATE` -> `Customer` -> chain rows `ORDER BY id FOR UPDATE OF a` -> `checkout_customer_links` insert |
| `service_transition_checkout_attempt` | `Account` -> `checkout_attempts FOR UPDATE` -> `Customer` -> `checkout_customer_links` insert |

### 3.2 `0007` Draft RPC Paths
| RPC | Exact Lock Order |
|---|---|
| `service_resolve_user_by_stripe` | Read-only (`STABLE`); no explicit row/advisory locks |
| `service_upsert_subscription` | `Account` -> `Customer[ASC]` -> `Subscription[ASC]` -> `auth.users FOR KEY SHARE` -> `private.subscriptions FOR UPDATE` -> link inserts -> `subscriptions` upsert |
| `service_apply_stripe_webhook` (new event) | `Event('stripe_webhook_event:' \|\| event_id)` -> `Account` -> `Customer[ASC]` -> `Subscription[ASC]` -> `auth.users FOR KEY SHARE` -> `subscriptions FOR UPDATE` -> `events` + `identities` insert -> link inserts -> `subscriptions` upsert |
| `service_apply_stripe_webhook` (duplicate) | `Event` -> read-only checks on `events`/`identities`/ownership tables |

### 3.3 `DELETE FROM auth.users` Interactions
1. PostgreSQL acquires `FOR UPDATE` on the `auth.users` row.
2. RI cascade runs `DELETE FROM private.subscriptions WHERE user_id = <uid>`, firing `BEFORE DELETE` trigger `private.preserve_subscription_ownership_on_delete()` which inserts unambiguous evidence (`user_id = NULL`) into `private.subscription_ownership_links` and `private.checkout_customer_links`.
3. RI `ON DELETE SET NULL` updates `user_id = NULL` on `private.checkout_attempts`, `private.checkout_attempt_request_keys`, `private.checkout_customer_links`, and `private.subscription_ownership_links`.
4. **Writer-vs-Deletion Alignment:** `0007` acquires `auth.users FOR KEY SHARE` **before** `private.subscriptions FOR UPDATE` (matching `auth.users -> subscriptions` parent-to-child order). If deletion commits first, `FOR KEY SHARE` finds zero rows and raises `23503` `subscription_ownership_deleted_account` with zero writes; if the writer holds `FOR KEY SHARE`, deletion waits until writer commits/rolls back, then preserves the newly committed link evidence with `user_id = NULL`.
5. **Known static nuance for runtime check (`P07-G`):** `0006` RPCs do not take `auth.users FOR KEY SHARE` before inserting `user_id = p_uid`, and `preserve_subscription_ownership_on_delete()` inserts into `checkout_customer_links` without advisory locks. Verify both orders under `P07-G` during disposable execution.

---

## 4. Read-Only Preflight Audit Queries (Run BEFORE Applying `0007`)

```sql
-- 1. Duplicate Stripe customer IDs across private.subscriptions
SELECT stripe_customer_id, array_agg(DISTINCT user_id ORDER BY user_id) AS accounts
FROM private.subscriptions WHERE stripe_customer_id IS NOT NULL
GROUP BY stripe_customer_id HAVING count(DISTINCT user_id) > 1;

-- 2. Duplicate Stripe subscription IDs across private.subscriptions
SELECT stripe_subscription_id, array_agg(DISTINCT user_id ORDER BY user_id) AS accounts
FROM private.subscriptions WHERE stripe_subscription_id IS NOT NULL
GROUP BY stripe_subscription_id HAVING count(DISTINCT user_id) > 1;

-- 3. Cross-table customer conflicts between private.subscriptions and 0006 tables
SELECT s.stripe_customer_id, s.user_id AS sub_user_id, l.account_id_snapshot AS link_account_id
FROM private.subscriptions s
JOIN private.checkout_customer_links l ON l.stripe_customer_id = s.stripe_customer_id
WHERE l.account_id_snapshot IS DISTINCT FROM s.user_id;

-- 4. Subscriptions missing auth.users owner
SELECT s.user_id, s.stripe_customer_id, s.stripe_subscription_id
FROM private.subscriptions s LEFT JOIN auth.users u ON u.id = s.user_id
WHERE u.id IS NULL;

-- 5. Accounts holding multiple distinct customer IDs across subscriptions + 0006
SELECT account_id, array_agg(DISTINCT cus_id ORDER BY cus_id) AS customer_ids
FROM (
  SELECT user_id AS account_id, NULLIF(btrim(COALESCE(stripe_customer_id, '')), '') AS cus_id FROM private.subscriptions
  UNION SELECT account_id_snapshot, stripe_customer_id FROM private.checkout_customer_links
  UNION SELECT account_id_snapshot, stripe_customer_id FROM private.checkout_attempts WHERE stripe_customer_id IS NOT NULL
) q
WHERE cus_id IS NOT NULL GROUP BY account_id HAVING count(DISTINCT cus_id) > 1;

-- 6. Existing pre-0007 webhook events count (informational; none will have identity receipts until new events arrive)
SELECT count(*) AS pre_0007_event_count FROM private.stripe_webhook_events;
```

---

## 5. Executable Multi-Session Concurrency Procedures (`P07-A`–`P07-G`, UNEXECUTED)

All commands target an approved disposable PostgreSQL 15+ database with migrations `0001`–`0005`, `0006_checkout_attempts.sql`, and `0007_subscription_ownership.sql` applied. Use `psql -X -v ON_ERROR_STOP=1` with three sessions where noted: **S1** (first actor), **S2** (competing actor), and **OBS** (observer).

Every procedure below uses **unique synthetic `@example.invalid` UUIDs** (zero cross-procedure state reuse), **exact argument counts** (13-arg `service_reserve_checkout_attempt`, 3-arg `service_mark_checkout_dispatching`, 11-arg `service_upsert_subscription`, 12-arg `service_apply_stripe_webhook`), and zero placeholder calls.

### 5.1 Reusable Session Preamble & Observer Template

Run at the start of **S1** and **S2** to capture backend PIDs and enforce bounded waits:

```sql
SELECT pg_catalog.pg_backend_pid() AS session_pid, pg_catalog.clock_timestamp() AS started_at;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
```

Run in **OBS** for every **forced-blocking** test (replacing `<s1_pid>` and `<s2_pid>` with the PIDs printed above) and record `observed_at` and `released_at` in the verification log:

```sql
SELECT pg_catalog.clock_timestamp() AS observed_at,
       pid AS worker_pid,
       pg_catalog.pg_blocking_pids(pid) AS blocking_pids,
       wait_event_type,
       wait_event,
       state,
       query
FROM pg_catalog.pg_stat_activity
WHERE pid = <s2_pid>;

-- Confirm S2 is blocked specifically by S1 before releasing S1:
SELECT pg_catalog.clock_timestamp() AS confirmed_at
WHERE <s1_pid> = ANY (pg_catalog.pg_blocking_pids(<s2_pid>));

-- After S1 executes COMMIT; or ROLLBACK; confirm release:
SELECT pg_catalog.clock_timestamp() AS released_at,
       pg_catalog.pg_blocking_pids(<s2_pid>) AS blocking_pids_after
FROM pg_catalog.pg_stat_activity
WHERE pid = <s2_pid>;
```

### 5.2 Forced-Blocking Procedures (`P07-A`, `P07-B`, `P07-C`, `P07-D`, `P07-E` Conflict)

#### `P07-A` — `0006` Checkout vs `service_upsert_subscription` on Same Customer (`COMMIT` & `ROLLBACK`)

**Setup (OBS, autocommit):**
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES
  ('00000000-0000-4000-7100-00000000a001', 'p07-a1-u1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000a002', 'p07-a1-u2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000a003', 'p07-a2-u1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000a004', 'p07-a2-u2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
```

**`P07-A1` (`COMMIT` path):**
- **S1 (hold open):**
```sql
SELECT pg_catalog.pg_backend_pid() AS s1_pid;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
SELECT public.service_reserve_checkout_attempt(
  '00000000-0000-4000-7100-00000000a001'::uuid,
  'idem-p07-a1-res',
  'trial_14d_to_paid',
  'price_1',
  'usd',
  1200,
  'month',
  14,
  TRUE,
  'terms-v1',
  'cus_p07_a1',
  1800,
  NULL
);
```
- **S2 (blocks on `checkout_customer:cus_p07_a1`):**
```sql
SELECT pg_catalog.pg_backend_pid() AS s2_pid;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
SELECT public.service_upsert_subscription(
  '00000000-0000-4000-7100-00000000a002'::uuid,
  'cus_p07_a1',
  'sub_p07_a1',
  'active',
  FALSE,
  '2026-12-01T00:00:00Z'::timestamptz,
  '2026-12-15T00:00:00Z'::timestamptz,
  '2026-12-15T00:00:00Z'::timestamptz,
  'hash_p07_a1',
  10,
  '2026-12-01T00:00:00Z'::timestamptz
);
```
- **OBS:** Verify `<s1_pid> = ANY (pg_blocking_pids(<s2_pid>))`.
- **S1:** `COMMIT;`
- **Expected S2:** SQLSTATE `23505`, message `subscription_ownership_customer_conflict%`. Run `ROLLBACK;` in S2.
- **Final Assertion (OBS):**
```sql
SELECT user_id, account_id_snapshot FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_p07_a1';
-- Expected: 1 row with user_id = 00000000-0000-4000-7100-00000000a001
SELECT count(*) AS bad_sub_cnt FROM private.subscriptions WHERE stripe_customer_id = 'cus_p07_a1' OR stripe_subscription_id = 'sub_p07_a1';
-- Expected: 0
SELECT count(*) AS bad_link_cnt FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_p07_a1';
-- Expected: 0
```

**`P07-A2` (`ROLLBACK` path):**
- Repeat S1/S2 using `00000000-0000-4000-7100-00000000a003` (S1), `00000000-0000-4000-7100-00000000a004` (S2), `'idem-p07-a2-res'`, `'cus_p07_a2'`, `'sub_p07_a2'`, `'hash_p07_a2'`.
- **S1:** `ROLLBACK;` after OBS confirms block.
- **Expected S2:** Succeeds; run `COMMIT;` in S2.
- **Final Assertion (OBS):**
```sql
SELECT user_id FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_p07_a2';
-- Expected: 00000000-0000-4000-7100-00000000a004
SELECT user_id, stripe_subscription_id FROM private.subscriptions WHERE stripe_customer_id = 'cus_p07_a2';
-- Expected: 00000000-0000-4000-7100-00000000a004 | sub_p07_a2
```

#### `P07-B` — `0006` Checkout vs `service_apply_stripe_webhook` on Same Customer (`COMMIT` & `ROLLBACK`)

**Setup (OBS, autocommit):**
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES
  ('00000000-0000-4000-7100-00000000b001', 'p07-b1-u1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000b002', 'p07-b1-u2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000b003', 'p07-b2-u1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000b004', 'p07-b2-u2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
```

**`P07-B1` (`COMMIT` path):**
- **S1 (hold open):**
```sql
SELECT pg_catalog.pg_backend_pid() AS s1_pid;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
SELECT public.service_reserve_checkout_attempt(
  '00000000-0000-4000-7100-00000000b001'::uuid,
  'idem-p07-b1-res',
  'trial_14d_to_paid',
  'price_1',
  'usd',
  1200,
  'month',
  14,
  TRUE,
  'terms-v1',
  'cus_p07_b1',
  1800,
  NULL
);
```
- **S2 (blocks on `checkout_customer:cus_p07_b1`):**
```sql
SELECT pg_catalog.pg_backend_pid() AS s2_pid;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
SELECT public.service_apply_stripe_webhook(
  'evt_p07_b1',
  'customer.subscription.created',
  10,
  '00000000-0000-4000-7100-00000000b002'::uuid,
  'cus_p07_b1',
  'sub_p07_b1',
  'active',
  FALSE,
  '2026-12-01T00:00:00Z'::timestamptz,
  '2026-12-15T00:00:00Z'::timestamptz,
  '2026-12-15T00:00:00Z'::timestamptz,
  'hash_p07_b1'
);
```
- **OBS:** Verify `<s1_pid> = ANY (pg_blocking_pids(<s2_pid>))`.
- **S1:** `COMMIT;`
- **Expected S2:** SQLSTATE `23505`, message `subscription_ownership_customer_conflict%`. Run `ROLLBACK;` in S2.
- **Final Assertion (OBS):**
```sql
SELECT count(*) AS evt_cnt FROM private.stripe_webhook_events WHERE event_id = 'evt_p07_b1';
-- Expected: 0
SELECT count(*) AS eid_cnt FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_p07_b1';
-- Expected: 0
SELECT user_id FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_p07_b1';
-- Expected: 00000000-0000-4000-7100-00000000b001
```

**`P07-B2` (`ROLLBACK` path):**
- Repeat S1/S2 using `00000000-0000-4000-7100-00000000b003` (S1), `00000000-0000-4000-7100-00000000b004` (S2), `'idem-p07-b2-res'`, `'evt_p07_b2'`, `'cus_p07_b2'`, `'sub_p07_b2'`, `'hash_p07_b2'`.
- **S1:** `ROLLBACK;` after OBS confirms block.
- **Expected S2:** Returns `{"applied": true, "status": "active"}`; run `COMMIT;` in S2.
- **Final Assertion (OBS):**
```sql
SELECT count(*) AS evt_cnt FROM private.stripe_webhook_events WHERE event_id = 'evt_p07_b2';
-- Expected: 1
SELECT stripe_customer_id, stripe_subscription_id, account_id_snapshot FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_p07_b2';
-- Expected: cus_p07_b2 | sub_p07_b2 | 00000000-0000-4000-7100-00000000b004
```

#### `P07-C` — Competing `service_upsert_subscription` Claiming Same `stripe_subscription_id` (`COMMIT` & `ROLLBACK`)

**Setup (OBS, autocommit):**
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES
  ('00000000-0000-4000-7100-00000000c001', 'p07-c1-u1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000c002', 'p07-c1-u2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000c003', 'p07-c2-u1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000c004', 'p07-c2-u2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
```

**`P07-C1` (`COMMIT` path):**
- **S1 (hold open):**
```sql
SELECT pg_catalog.pg_backend_pid() AS s1_pid;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
SELECT public.service_upsert_subscription(
  '00000000-0000-4000-7100-00000000c001'::uuid,
  'cus_p07_c1a',
  'sub_p07_c1',
  'active',
  FALSE,
  '2026-12-01T00:00:00Z'::timestamptz,
  '2026-12-15T00:00:00Z'::timestamptz,
  '2026-12-15T00:00:00Z'::timestamptz,
  'hash_p07_c1a',
  10,
  '2026-12-01T00:00:00Z'::timestamptz
);
```
- **S2 (blocks on `stripe_subscription:sub_p07_c1`):**
```sql
SELECT pg_catalog.pg_backend_pid() AS s2_pid;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
SELECT public.service_upsert_subscription(
  '00000000-0000-4000-7100-00000000c002'::uuid,
  'cus_p07_c1b',
  'sub_p07_c1',
  'active',
  FALSE,
  '2026-12-01T00:00:00Z'::timestamptz,
  '2026-12-15T00:00:00Z'::timestamptz,
  '2026-12-15T00:00:00Z'::timestamptz,
  'hash_p07_c1b',
  10,
  '2026-12-01T00:00:00Z'::timestamptz
);
```
- **OBS:** Verify `<s1_pid> = ANY (pg_blocking_pids(<s2_pid>))`.
- **S1:** `COMMIT;`
- **Expected S2:** SQLSTATE `23505`, message `subscription_ownership_subscription_conflict%`. Run `ROLLBACK;` in S2.
- **Final Assertion (OBS):**
```sql
SELECT user_id FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_p07_c1';
-- Expected: 00000000-0000-4000-7100-00000000c001
SELECT count(*) AS loser_cus_cnt FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_p07_c1b';
-- Expected: 0
```

**`P07-C2` (`ROLLBACK` path):**
- Repeat S1/S2 using `00000000-0000-4000-7100-00000000c003` (`'cus_p07_c2a'`), `00000000-0000-4000-7100-00000000c004` (`'cus_p07_c2b'`), `'sub_p07_c2'`.
- **S1:** `ROLLBACK;` after OBS confirms block.
- **Expected S2:** Succeeds; run `COMMIT;` in S2.
- **Final Assertion (OBS):**
```sql
SELECT user_id FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_p07_c2';
-- Expected: 00000000-0000-4000-7100-00000000c004
SELECT count(*) AS s1_cus_cnt FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_p07_c2a';
-- Expected: 0
```

#### `P07-D` — Competing `service_apply_stripe_webhook` Claiming Same `stripe_subscription_id` (`COMMIT` & `ROLLBACK`)

**Setup (OBS, autocommit):**
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES
  ('00000000-0000-4000-7100-00000000d001', 'p07-d1-u1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000d002', 'p07-d1-u2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000d003', 'p07-d2-u1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000d004', 'p07-d2-u2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
```

**`P07-D1` (`COMMIT` path):**
- **S1 (hold open):**
```sql
SELECT pg_catalog.pg_backend_pid() AS s1_pid;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
SELECT public.service_apply_stripe_webhook(
  'evt_p07_d1a',
  'customer.subscription.created',
  10,
  '00000000-0000-4000-7100-00000000d001'::uuid,
  'cus_p07_d1a',
  'sub_p07_d1',
  'active',
  FALSE,
  '2026-12-01T00:00:00Z'::timestamptz,
  '2026-12-15T00:00:00Z'::timestamptz,
  '2026-12-15T00:00:00Z'::timestamptz,
  'hash_p07_d1a'
);
```
- **S2 (blocks on `stripe_subscription:sub_p07_d1`):**
```sql
SELECT pg_catalog.pg_backend_pid() AS s2_pid;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
SELECT public.service_apply_stripe_webhook(
  'evt_p07_d1b',
  'customer.subscription.created',
  10,
  '00000000-0000-4000-7100-00000000d002'::uuid,
  'cus_p07_d1b',
  'sub_p07_d1',
  'active',
  FALSE,
  '2026-12-01T00:00:00Z'::timestamptz,
  '2026-12-15T00:00:00Z'::timestamptz,
  '2026-12-15T00:00:00Z'::timestamptz,
  'hash_p07_d1b'
);
```
- **OBS:** Verify `<s1_pid> = ANY (pg_blocking_pids(<s2_pid>))`.
- **S1:** `COMMIT;`
- **Expected S2:** SQLSTATE `23505`, message `subscription_ownership_subscription_conflict%`. Run `ROLLBACK;` in S2.
- **Final Assertion (OBS):**
```sql
SELECT user_id FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_p07_d1';
-- Expected: 00000000-0000-4000-7100-00000000d001
SELECT count(*) AS loser_cus_cnt FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_p07_d1b';
-- Expected: 0
SELECT count(*) AS loser_evt_cnt FROM private.stripe_webhook_events WHERE event_id = 'evt_p07_d1b';
-- Expected: 0
SELECT count(*) AS loser_eid_cnt FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_p07_d1b';
-- Expected: 0
```

**`P07-D2` (`ROLLBACK` path):**
- Repeat S1/S2 using `00000000-0000-4000-7100-00000000d003` (`'evt_p07_d2a'`, `'cus_p07_d2a'`), `00000000-0000-4000-7100-00000000d004` (`'evt_p07_d2b'`, `'cus_p07_d2b'`), `'sub_p07_d2'`.
- **S1:** `ROLLBACK;` after OBS confirms block.
- **Expected S2:** Returns `{"applied": true, "status": "active"}`; run `COMMIT;` in S2.
- **Final Assertion (OBS):**
```sql
SELECT user_id FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_p07_d2';
-- Expected: 00000000-0000-4000-7100-00000000d004
SELECT count(*) AS s1_evt_cnt FROM private.stripe_webhook_events WHERE event_id = 'evt_p07_d2a';
-- Expected: 0
SELECT count(*) AS s2_evt_cnt FROM private.stripe_webhook_events WHERE event_id = 'evt_p07_d2b';
-- Expected: 1
```

#### `P07-E` — Concurrent Deliveries of Same `event_id` (Simultaneous Matching & Forced-Blocking Conflicting Both Orders)

**Setup (OBS, autocommit):**
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES
  ('00000000-0000-4000-7100-00000000e001', 'p07-e-u1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-00000000e002', 'p07-e-u2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');

SELECT public.service_upsert_subscription(
  '00000000-0000-4000-7100-00000000e001'::uuid,
  'cus_p07_e_a', 'sub_p07_e_a', 'active', FALSE,
  '2026-12-01T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz,
  'hash_p07_e_a', 100, '2026-12-01T00:00:00Z'::timestamptz
);
SELECT public.service_upsert_subscription(
  '00000000-0000-4000-7100-00000000e002'::uuid,
  'cus_p07_e_b', 'sub_p07_e_b', 'active', FALSE,
  '2026-12-01T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz,
  'hash_p07_e_b', 100, '2026-12-01T00:00:00Z'::timestamptz
);
```

**`P07-E1` — Simultaneous Unheld Start (Matching Customer-Only Delivery):**
Launch both statements concurrently (no manual hold; Level 1 advisory lock serializes them):
```sql
-- S1 and S2 run identically at the same time (autocommit or single-statement tx):
SELECT public.service_apply_stripe_webhook(
  'evt_p07_e_match',
  'charge.refunded',
  200,
  '00000000-0000-4000-7100-00000000e001'::uuid,
  'cus_p07_e_a',
  NULL,
  'expired',
  FALSE,
  NULL,
  NULL,
  '2026-12-02T00:00:00Z'::timestamptz,
  NULL
);
```
- **Expected:** Exactly one session returns `{"applied": true, "status": "expired"}`; the other returns `{"applied": false, "reason": "duplicate_event"}`.
- **Final Assertion (OBS):**
```sql
SELECT count(*) AS evt_cnt FROM private.stripe_webhook_events WHERE event_id = 'evt_p07_e_match';
-- Expected: 1
SELECT stripe_customer_id, stripe_subscription_id, account_id_snapshot FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_p07_e_match';
-- Expected: cus_p07_e_a | NULL | 00000000-0000-4000-7100-00000000e001
```

**`P07-E2` — Forced Blocking (Conflicting Customer-Only Delivery, Order A then B):**
- **S1 (hold open):**
```sql
SELECT pg_catalog.pg_backend_pid() AS s1_pid;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
SELECT public.service_apply_stripe_webhook(
  'evt_p07_e_conf_ab', 'charge.refunded', 210,
  '00000000-0000-4000-7100-00000000e001'::uuid,
  'cus_p07_e_a', NULL, 'expired', FALSE, NULL, NULL,
  '2026-12-02T00:00:00Z'::timestamptz, NULL
);
```
- **S2 (blocks on `stripe_webhook_event:evt_p07_e_conf_ab`):**
```sql
SELECT pg_catalog.pg_backend_pid() AS s2_pid;
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
SELECT public.service_apply_stripe_webhook(
  'evt_p07_e_conf_ab', 'charge.refunded', 210,
  '00000000-0000-4000-7100-00000000e002'::uuid,
  'cus_p07_e_b', NULL, 'expired', FALSE, NULL, NULL,
  '2026-12-02T00:00:00Z'::timestamptz, NULL
);
```
- **OBS:** Verify `<s1_pid> = ANY (pg_blocking_pids(<s2_pid>))`.
- **S1:** `COMMIT;`
- **Expected S2:** SQLSTATE `23514`, message `subscription_webhook_event_conflict%`. Run `ROLLBACK;` in S2.
- **Final Assertion (OBS):**
```sql
SELECT stripe_customer_id, account_id_snapshot FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_p07_e_conf_ab';
-- Expected: cus_p07_e_a | 00000000-0000-4000-7100-00000000e001
```

**`P07-E3` — Forced Blocking (Conflicting Customer-Only Delivery, Reverse Order B then A):**
- Repeat `P07-E2` using event ID `'evt_p07_e_conf_ba'` with S1 sending `('00000000-0000-4000-7100-00000000e002', 'cus_p07_e_b')` and S2 sending `('00000000-0000-4000-7100-00000000e001', 'cus_p07_e_a')`.
- **Expected S2:** SQLSTATE `23514`, message `subscription_webhook_event_conflict%` after S1 commits.
- **Final Assertion (OBS):** `stripe_webhook_event_identities` row for `'evt_p07_e_conf_ba'` retains `cus_p07_e_b | 00000000-0000-4000-7100-00000000e002`.

### 5.3 Rollback & Reapplication Safety (`P07-F`)

- **`P07-F1` (Empty instance):** On a fresh disposable DB with `0001`–`0005` + `0006` + `0007` and zero rows in `private.subscription_ownership_links` and `private.stripe_webhook_event_identities`, execute `supabase/drafts/0007_subscription_ownership.rollback.sql` via `psql -X -v ON_ERROR_STOP=1 --single-transaction`. Assert exit `0`, `0002` RPC definitions restored, and both tables plus triggers/helpers dropped.
- **`P07-F2` (Non-empty instance + reapplication):** On a separate disposable DB with `0001`–`0005` + `0006` + `0007`, insert one user and apply one webhook so both new tables have 1 row:
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-7100-00000000f001', 'p07-f2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
SELECT public.service_apply_stripe_webhook(
  'evt_p07_f2', 'customer.subscription.created', 50,
  '00000000-0000-4000-7100-00000000f001'::uuid,
  'cus_p07_f2', 'sub_p07_f2', 'active', FALSE,
  '2026-12-01T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz,
  'hash_p07_f2'
);
```
  Execute `0007_subscription_ownership.rollback.sql`. Assert exit `0`, `RAISE NOTICE` row counts printed, `0002` RPC definitions restored, and **both** tables preserved with 1 row each, immutability triggers intact, and `SELECT`-only grants for `service_role`. Then re-apply `0007_subscription_ownership.sql` and assert exit `0`, preserved rows intact, and `0007` RPCs restored.

### 5.4 Deletion-versus-Writer Concurrency (`P07-G` — All 3 Paths, Both Orders)

Each sub-case uses a fresh committed user and `OBS` verifies blocking (`<s1_pid> = ANY (pg_blocking_pids(<s2_pid>))`) before S1 commits or rolls back.

**Setup (OBS, autocommit):**
```sql
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES
  ('00000000-0000-4000-7100-000000001011', 'p07-g1w@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-000000001012', 'p07-g1d@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-000000001021', 'p07-g2w@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-000000001022', 'p07-g2d@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-000000001031', 'p07-g3w@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7100-000000001032', 'p07-g3d@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');

INSERT INTO private.subscriptions (
  user_id, stripe_customer_id, stripe_subscription_id, status, cancel_at_period_end,
  period_start, period_end, effective_expires_at, billing_root_hash, last_event_created, synced_at
)
VALUES
  ('00000000-0000-4000-7100-000000001011', 'cus_p07_g1w', 'sub_p07_g1w_old', 'active', FALSE, '2026-12-01T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, 'hash_g1w', 10, '2026-12-01T00:00:00Z'::timestamptz),
  ('00000000-0000-4000-7100-000000001012', 'cus_p07_g1d', 'sub_p07_g1d_old', 'active', FALSE, '2026-12-01T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, 'hash_g1d', 10, '2026-12-01T00:00:00Z'::timestamptz),
  ('00000000-0000-4000-7100-000000001021', 'cus_p07_g2w', 'sub_p07_g2w_old', 'active', FALSE, '2026-12-01T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, 'hash_g2w', 10, '2026-12-01T00:00:00Z'::timestamptz),
  ('00000000-0000-4000-7100-000000001022', 'cus_p07_g2d', 'sub_p07_g2d_old', 'active', FALSE, '2026-12-01T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, 'hash_g2d', 10, '2026-12-01T00:00:00Z'::timestamptz),
  ('00000000-0000-4000-7100-000000001031', 'cus_p07_g3w', 'sub_p07_g3w_old', 'active', FALSE, '2026-12-01T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, 'hash_g3w', 10, '2026-12-01T00:00:00Z'::timestamptz),
  ('00000000-0000-4000-7100-000000001032', 'cus_p07_g3d', 'sub_p07_g3d_old', 'active', FALSE, '2026-12-01T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, 'hash_g3d', 10, '2026-12-01T00:00:00Z'::timestamptz);
```

#### `P07-G1` — `service_upsert_subscription` vs `DELETE FROM auth.users` (Both Orders)
- **Order 1 (writer first):**
  - S1 (hold open): `SELECT public.service_upsert_subscription('00000000-0000-4000-7100-000000001011'::uuid, 'cus_p07_g1w', 'sub_p07_g1w_new', 'active', FALSE, '2026-12-01T00:00:00Z'::timestamptz, '2026-12-22T00:00:00Z'::timestamptz, '2026-12-22T00:00:00Z'::timestamptz, 'hash_g1w_new', 12, '2026-12-02T00:00:00Z'::timestamptz);`
  - S2 (blocks on `auth.users` lock held `FOR KEY SHARE` by S1): `DELETE FROM auth.users WHERE id = '00000000-0000-4000-7100-000000001011'::uuid;`
  - OBS confirms block -> S1 executes `COMMIT;` -> S2 completes cleanly -> S2 executes `COMMIT;`.
  - Final Assertion (OBS): **both** `'sub_p07_g1w_old'` and `'sub_p07_g1w_new'` exist in `private.subscription_ownership_links` with `user_id IS NULL, account_id_snapshot = '00000000-0000-4000-7100-000000001011'`, and `'cus_p07_g1w'` exists in `private.checkout_customer_links` with `user_id IS NULL`.
- **Order 2 (deletion first):**
  - S1 (hold open): `DELETE FROM auth.users WHERE id = '00000000-0000-4000-7100-000000001012'::uuid;`
  - S2 (blocks on `auth.users FOR KEY SHARE`): `SELECT public.service_upsert_subscription('00000000-0000-4000-7100-000000001012'::uuid, 'cus_p07_g1d', 'sub_p07_g1d_new', 'active', FALSE, '2026-12-01T00:00:00Z'::timestamptz, '2026-12-22T00:00:00Z'::timestamptz, '2026-12-22T00:00:00Z'::timestamptz, 'hash_g1d_new', 12, '2026-12-02T00:00:00Z'::timestamptz);`
  - OBS confirms block -> S1 executes `COMMIT;`.
  - Expected S2: SQLSTATE `23503`, message `subscription_ownership_deleted_account%`. Run `ROLLBACK;` in S2.
  - Final Assertion (OBS): `'sub_p07_g1d_old'` and `'cus_p07_g1d'` preserved with `user_id IS NULL`; `'sub_p07_g1d_new'` count is `0`.

#### `P07-G2` — `service_apply_stripe_webhook` vs `DELETE FROM auth.users` (Both Orders)
- **Order 1 (webhook first):**
  - S1 (hold open): `SELECT public.service_apply_stripe_webhook('evt_p07_g2w', 'customer.subscription.updated', 12, '00000000-0000-4000-7100-000000001021'::uuid, 'cus_p07_g2w', 'sub_p07_g2w_new', 'active', FALSE, '2026-12-01T00:00:00Z'::timestamptz, '2026-12-22T00:00:00Z'::timestamptz, '2026-12-22T00:00:00Z'::timestamptz, 'hash_g2w_new');`
  - S2 (blocks on `auth.users`): `DELETE FROM auth.users WHERE id = '00000000-0000-4000-7100-000000001021'::uuid;`
  - OBS confirms block -> S1 `COMMIT;` -> S2 completes & `COMMIT;`.
  - Final Assertion (OBS): **both** `'sub_p07_g2w_old'` and `'sub_p07_g2w_new'` preserved with `user_id IS NULL`, and `'evt_p07_g2w'` exists in both `stripe_webhook_events` and `stripe_webhook_event_identities` (`account_id_snapshot = '00000000-0000-4000-7100-000000001021'`).
- **Order 2 (deletion first):**
  - S1 (hold open): `DELETE FROM auth.users WHERE id = '00000000-0000-4000-7100-000000001022'::uuid;`
  - S2 (blocks on `auth.users FOR KEY SHARE`): `SELECT public.service_apply_stripe_webhook('evt_p07_g2d', 'customer.subscription.updated', 12, '00000000-0000-4000-7100-000000001022'::uuid, 'cus_p07_g2d', 'sub_p07_g2d_new', 'active', FALSE, '2026-12-01T00:00:00Z'::timestamptz, '2026-12-22T00:00:00Z'::timestamptz, '2026-12-22T00:00:00Z'::timestamptz, 'hash_g2d_new');`
  - OBS confirms block -> S1 `COMMIT;`.
  - Expected S2: SQLSTATE `23503`, message `subscription_ownership_deleted_account%`. Run `ROLLBACK;` in S2.
  - Final Assertion (OBS): `'sub_p07_g2d_old'` and `'cus_p07_g2d'` preserved (`user_id IS NULL`); `'sub_p07_g2d_new'` count is `0`; `'evt_p07_g2d'` is **unconsumed** (`0` rows in both `stripe_webhook_events` and `stripe_webhook_event_identities`).

#### `P07-G3` — `0006` Reserve/Dispatch vs `DELETE FROM auth.users` (Both Orders)
`0006` RPCs do not explicitly take `auth.users FOR KEY SHARE` prior to inserting `user_id = p_uid`, and `preserve_subscription_ownership_on_delete()` inserts into `checkout_customer_links` without advisory locks. Verify both outcomes cleanly (either serialized lock-wait or `40P01` deadlock abort — both must remain atomic with zero orphaned rows):
- **Order 1 (`0006` reserve + dispatch first):**
  - S1 (hold open):
```sql
SELECT public.service_reserve_checkout_attempt(
  '00000000-0000-4000-7100-000000001031'::uuid,
  'idem-p07-g3w-res',
  'trial_14d_to_paid',
  'price_1',
  'usd',
  1200,
  'month',
  14,
  TRUE,
  'terms-v1',
  'cus_p07_g3w',
  1800,
  NULL
);
-- Using the returned attempt.id (replace <attempt_id_g3w>):
SELECT public.service_mark_checkout_dispatching(
  '00000000-0000-4000-7100-000000001031'::uuid,
  '<attempt_id_g3w>'::uuid,
  'cus_p07_g3w'
);
```
  - S2 (blocks on FK/table row locks): `DELETE FROM auth.users WHERE id = '00000000-0000-4000-7100-000000001031'::uuid;`
  - OBS confirms block -> S1 `COMMIT;` -> S2 finishes & `COMMIT;`.
  - Final Assertion (OBS): `auth.users` row deleted; `checkout_attempts`, `checkout_customer_links`, and `subscription_ownership_links` for `account_id_snapshot = '00000000-0000-4000-7100-000000001031'` all have `user_id IS NULL`. Zero rows in `private.subscriptions` for that user.
- **Order 2 (deletion first):**
  - S1 (hold open): `DELETE FROM auth.users WHERE id = '00000000-0000-4000-7100-000000001032'::uuid;`
  - S2 (starts `0006` reserve — blocks on `auth.users` FK check or `checkout_customer_links` unique index):
```sql
SELECT public.service_reserve_checkout_attempt(
  '00000000-0000-4000-7100-000000001032'::uuid,
  'idem-p07-g3d-res',
  'trial_14d_to_paid',
  'price_1',
  'usd',
  1200,
  'month',
  14,
  TRUE,
  'terms-v1',
  'cus_p07_g3d',
  1800,
  NULL
);
```
  - OBS confirms block -> S1 `COMMIT;`.
  - Expected S2: Fails atomically (either `23503` FK violation, `customer_ownership_conflict` outcome from `unique_violation`, or `40P01` deadlock abort — record exact outcome & SQLSTATE). Run `ROLLBACK;` in S2.
  - Final Assertion (OBS): `auth.users` row deleted; `'cus_p07_g3d'` and `'sub_p07_g3d_old'` preserved with `user_id IS NULL`; `checkout_attempts` count for `'idem-p07-g3d-res'` is `0`.

*Cleanup:* Remove run-owned disposable containers via `docker rm -f -v`; confirm pre-existing containers/volumes remain untouched.

---

## 6. Disposable Database Execution Runbook (UNEXECUTED)

1. Create a fresh `--network none --pull=never` `public.ecr.aws/supabase/postgres:15.20.0.012` container (zero published ports, zero existing volumes).
2. Run cached `public.ecr.aws/supabase/gotrue:v2.200.0 auth migrate` strictly inside `--network container:<name>`.
3. Verify all 9 baseline SHA-256 hashes (`0001`–`0005` + four `0006` drafts) and the 4 `0007` draft hashes.
4. Apply `0001`–`0005` and `0006_checkout_attempts.sql` with `psql -X -v ON_ERROR_STOP=1 --single-transaction`.
5. **Run read-only preflight queries (Section 4) BEFORE applying `0007`** -> confirm zero conflict rows (queries 1–5 return 0 rows; record query 6 informational count).
6. Apply `0007_subscription_ownership.sql` with `psql -X -v ON_ERROR_STOP=1 --single-transaction`.
7. Run `0007_subscription_ownership.tests.sql` **twice** back-to-back -> both exit `0`, end in `ROLLBACK`, leaving 0 residual rows across all 7 tables.
8. Run Procedures `P07-A` through `P07-E` and `P07-G` capturing exact `blocker_pid`, `worker_pid`, `pg_blocking_pids`, `observed_at`, `released_at`, outcomes, and snapshots.
9. Run `0006_checkout_attempts.tests.sql` against the `0006 + 0007` stack to confirm zero cross-draft regression.
10. On fresh isolated instances, run **empty rollback** and **non-empty rollback** (`P07-F`), then test **reapplication** of `0007_subscription_ownership.sql` onto the non-empty rolled-back instance (verifying preserved rows remain intact and `0007` RPCs return cleanly).
11. Tear down only run-owned containers (`docker rm -f -v`), preserve reproducible runner & timestamped logs, and confirm pre-existing containers/volumes are untouched.

---

## 7. Regression Coverage Matrix (`0007_subscription_ownership.tests.sql`, UNEXECUTED)

| Test ID | Scope | Key Assertions |
|---|---|---|
| T01 | Signatures, normalized `DEFAULT now()`, `SECURITY DEFINER`, `search_path=""`, grants | Exact `0002` signatures; all 6 `private.*` helpers revoked from `service_role`/`authenticated`/`anon`; 3 public RPCs `service_role`-only |
| T02 | Null/blank/unseen IDs, pure `0006`-link-only `v_uid_chk_only`, zero entitlement | `NULL` for unseen; live owner for `0006` link; `has_active_pro = false` |
| T03 | Resolver contradictory IDs (both directions) & unseen customer mismatch | `23514` `identifier_mismatch` / `customer_mismatch` |
| T04 | Normal checkout customer creation, first bind, null updates, replacement sub | Links created atomically; historical `sub_c1` link retained |
| T05a–g | Legacy subs w/o links + `T05b2` resolver check before first customer bind | `T05b2` returns `v_uid_leg2`; attacker blocked (`23505` + prefix, event unconsumed); backfill succeeds |
| T05h, T05h1b | **R2 Package 1 — validation failure precedence** | Foreign customer `cus_lrw` -> `23505` `customer_conflict`; unseen replacement `cus_lru_unseen_swap` -> `23514` `customer_mismatch`; `subscriptions` & both link tables unchanged |
| T05i–q | **Package A — first-write legacy replacement & R2 Package 2 (`T05l4`/`T05l5`)** | Both `old` & `new` links persisted; older historical hijack (`11 < 12`) rejected unconsumed, retry returns `stale_event` w/ receipt identity, duplicate replay, active `sub_lru_new` byte-for-byte unchanged (`T05l4`); separate current-subscription retry control (`13 > 12`) applied (`T05l5`); deletion preserves both (`user_id = NULL`, post-delete `23503`) |
| T06 | Explicit-user bypass, pure `0006`-link-only hijack, 7-table zero-write snapshot | Exact SQLSTATEs + message prefixes; identical 7-table snapshot; rejected event retried cleanly |
| T07a–e | Duplicate, conflicting metadata, ignored, unresolved live owner, stale `T07e1` (`23514`) + `T07e1b` (`23505`) | Exact SQLSTATEs + prefixes; unconsumed on reject; legitimate `stale_event` recorded |
| T07f–m | **Package B — customer-only replay identity (both orders), ignored/stale receipts, deletion, legacy events, TTL cascade** | Immutable `event_created`/`cus`/`sub` enforced; legacy events not invented; `run_ttl_cleanup()` cascades cleanly |
| T08 | Account deletion (modern & pre-`0007` legacy) + cross-ID w/ live + `p_uid = NULL` post-delete | Evidence preserved (`user_id = NULL`); cross-ID `23514`; future writes `23503` unconsumed |
| T09 | Legacy duplicate records & preflight conflict detection | Preflight finds duplicates; resolver & writers fail closed (`23505`) |
| T10 | **Package C — savepoint claim rollback w/ fresh `v_uid_sp1`/`v_uid_sp2`** | Exists before rollback, absent after rollback, `v_uid_sp2` succeeds afterward |
| T10b | **R2 Package 1 — post-write savepoint rollback of valid first legacy replacement** | Fresh `v_uid_leg_rep_rb` (`cus_lrrb`, `sub_lrrb_old`); valid replacement writes new row & both links before rollback; `ROLLBACK TO SAVEPOINT sp_leg_rep_rb` restores exact pre-write state (zero links); clean retry succeeds |
| T11 | Immutability triggers & role privileges (`ownership_links` + `event_identities`) | `check_violation` on update; `insufficient_privilege` on direct writes / non-service reads |
| T12 | Default `ROLLBACK;` | Zero synthetic rows remain |
