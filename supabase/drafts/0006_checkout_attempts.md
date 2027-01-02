# Block12 — Draft Migration 0006 (R5A): Expired Reservation Replacement, Reconciliation Completeness, and Disposable Test Runbook

**Assignment:** `B12-TRIAL-02C-1-R5A`
**Status** — Static review completed in Section 127. The candidate remains in drafts. All SQL tests and concurrency procedures below are unexecuted and require separate owner approval.

---

## 1. Summary of R5 & R5A Corrections (Sections 123 & 125)

- **R5A-01 (Explicit Replacement of Elapsed `reserved` Row):** In `public.service_reserve_checkout_attempt`, only the exact locked `reserved` blocking row already determined to be elapsed (`v_replaced.status = 'reserved' AND v_expire_blocking_id IS NOT NULL AND v_replaced.id = v_expire_blocking_id`) is now eligible for explicit `p_replaces_attempt_id` replacement. The actual `UPDATE ... SET status = 'reservation_expired'` remains strictly inside the accepted `BEGIN ... EXCEPTION` write block, so any rejected control (customer conflict, invalid parent, already replaced, completed chain, still-live reservation) leaves all three evidence tables completely unchanged.
- **R5-01 (Multi-Attempt Reconciliation Summaries):** Added `private.summarize_checkout_chain_reconciliation(uuid, uuid, uuid)` (revoked from `PUBLIC, anon, authenticated, service_role`) which walks the entire account-owned replacement chain (`ancestors` -> `chain_root` -> `chain`, excluding self) and returns:
  - `reconciliation_required` (`true` when any other `completed` or live dispatched attempt exists in the chain)
  - `reconciliation_status` (`duplicate_completed` > `unresolved` > `resolved` > `none`)
  - Primary `conflicting_attempt_id`, `conflicting_attempt_status`, `conflicting_session_id` (preserving the 2-attempt contract)
  - `duplicate_completed_attempts` (JSONB array of ALL other `completed` attempts in the chain, ordered by `completed_at ASC NULLS LAST, created_at ASC, id ASC`)
  - `unresolved_dispatched_attempts` (JSONB array of ALL other live dispatched attempts in `('provider_dispatching', 'provider_uncertain', 'session_created', 'locally_abandoned')`, ordered by `created_at ASC, id ASC`)
  - Both initial `'completed'` responses and `already_completed` replays call this helper, so in a 3+ attempt chain (`A <- B <- C`) canceling `C` never masks the duplicate completion between `A` and `B`, and immutable `reconciliation_conflicting_attempt_id` links remain untouched.
- **R5-02 (Completed-Chain Protection):** `public.service_reserve_checkout_attempt` rejects new replacements targeting any chain that already contains a `completed` attempt with `{ outcome: 'replaced_chain_already_completed', completed_attempt_id: <id> }` before creating any customer link, attempt, or request-key row. `public.service_mark_checkout_dispatching` repeats the check as defense-in-depth before dispatching a reserved replacement. Accepted idempotency-key replays and fresh independent checkouts (`p_replaces_attempt_id = NULL`) remain permitted.
- **R5-03 (Zero-Write Rejected Reservations):** `public.service_reserve_checkout_attempt` defers expiring an elapsed `reserved` blocking row (`v_expire_blocking_id`) until ALL replacement, chain, and customer validations pass, executing the `UPDATE ... SET status = 'reservation_expired'` only inside the accepted `BEGIN ... EXCEPTION` subtransaction immediately before inserting the new reservation. Rejected calls leave all 3 evidence tables (including `status`, `closed_at`, and `updated_at`) unchanged.
- **R5-04 (Duplicate JSON Key Cleanup):** Removed the duplicate `'reconciliation_conflicting_attempt_id'` entry from `private.format_checkout_attempt`.
- **Preserved Guarantees (R1–R4):** Immutable `replaces_attempt_id`, durable request-key mappings, 60-second minimum production reservation TTL, post-lock `pg_catalog.clock_timestamp()` checks, read-only customer validation split from transactional link persistence, two-phase read-only identifier resolution in `service_complete_checkout_attempt`, `REVOKE ALL` on all 8 `private.*` helpers, 6 public `service_role`-only RPCs, and lossless locked rollback.

---

## 2. Reconciliation Outcome Matrix

| Scenario | State in Chain | Response (`completed` or `already_completed`) | `duplicate_completed_attempts` | `unresolved_dispatched_attempts` |
|---|---|---|---|---|
| Fresh completion (no partner) | No other rows | `reconciliation_required = false`, `reconciliation_status = 'none'` | `[]` | `[]` |
| Unrelated open `G3` (`replaces_attempt_id = NULL`) | Not in chain | `reconciliation_required = false`, `reconciliation_status = 'none'` (`G3` untouched) | `[]` | `[]` |
| Late `G1` while `G2` is undispatched `reserved` | `G2` superseded | `reconciliation_required = false`, `reconciliation_status = 'none'`, `superseded_attempt_id = G2` | `[]` | `[]` |
| Forward order: `G1` completes while `G2` live | `G2` dispatched/bound | `reconciliation_required = true`, `reconciliation_status = 'unresolved'`, `conflicting_attempt_id = G2` | `[]` | `[G2]` |
| Forward order resolution: `G2` canceled/expired | `G2` closed | `reconciliation_required = false`, `reconciliation_status = 'resolved'`, `conflicting_attempt_id = G2` | `[]` | `[]` |
| Forward or Reverse 2-attempt duplicate (`G1` & `G2` completed) | Partner `completed` | `reconciliation_required = true`, `reconciliation_status = 'duplicate_completed'`, partner ID & session | `[partner]` | `[]` |
| 3-attempt chain (`A <- B <- C`): `A` late, `B` late, `C` live | `A` & `B` `completed`, `C` `session_created` | Both `A` & `B`: `reconciliation_required = true`, `duplicate_completed` | `[other completed]` | `[C]` |
| 3-attempt chain after `C` canceled (`provider_canceled`) | `A` & `B` `completed`, `C` canceled | Both `A` & `B`: `reconciliation_required = true`, `duplicate_completed` (never `resolved`/`false`) | `[other completed]` | `[]` |
| 3-attempt chain with all 3 completed (`B1`, `B2`, `B3`) | All 3 `completed` | Every replay: `reconciliation_required = true`, `duplicate_completed` | Both other completed attempts | `[]` |

---

## 3. Genuine Two-Session `psql` Concurrency Test Procedures (UNEXECUTED)

Run **ONLY** against an approved disposable PostgreSQL 15+ database with migrations `0001`–`0005` and `0006_checkout_attempts.sql` loaded. Every `SET LOCAL` appears **strictly inside `BEGIN; ... COMMIT/ROLLBACK;`**.

### Procedure A — Concurrent equivalent reservations (`idem-conc-01` vs `idem-conc-02`)
1. *Setup:* Committed synthetic user `<uidA>`.
2. *Session 1 (Blocker/First writer):* `BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'; SELECT public.service_reserve_checkout_attempt('<uidA>', 'idem-conc-01', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', NULL, 1800, NULL);` (hold open).
3. *Session 2 (Worker):* `BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'; SELECT public.service_reserve_checkout_attempt('<uidA>', 'idem-conc-02', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', NULL, 1800, NULL);` (blocks on `pg_catalog.hashtextextended('checkout_attempt:' || '<uidA>', 0)`).
4. *Release:* Session 1 `COMMIT;`.
5. *Expected:* Session 2 returns `reused_open_attempt` with Session 1's `attempt.id`; `SELECT COUNT(*) FROM private.checkout_attempt_request_keys WHERE user_id = '<uidA>'` = `2`.
6. Session 2 commits. Retain the fixture for inspection until teardown.

### Procedure B — Concurrent cross-account session bind
1. *Setup:* Committed `provider_dispatching` attempts `<attA>` (`<uidA>`) and `<attB>` (`<uidB>`).
2. *Session 1:* `BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'; SELECT public.service_bind_checkout_session('<uidA>', '<attA>', 'cs_race_b', NULL);` (hold open).
3. *Session 2:* `BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'; SELECT public.service_bind_checkout_session('<uidB>', '<attB>', 'cs_race_b', NULL);` (blocks on unique index).
4. *Release:* Session 1 `COMMIT;`.
5. *Expected:* Session 2 returns `session_conflict`; count of rows with `cs_race_b` = `1`.
6. Session 2 commits. Retain the fixture for inspection until teardown.

### Procedure C — Writer racing lossless rollback (both orders, 3 tables)
1. *Rollback first (empty tables):* Session 1 runs `BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'; LOCK TABLE private.checkout_attempt_request_keys IN ACCESS EXCLUSIVE MODE; LOCK TABLE private.checkout_attempts IN ACCESS EXCLUSIVE MODE; LOCK TABLE private.checkout_customer_links IN ACCESS EXCLUSIVE MODE;`. Session 2 runs:
   ```sql
   BEGIN;
   SET LOCAL lock_timeout = '10s';
   SET LOCAL statement_timeout = '15s';
   SELECT public.service_reserve_checkout_attempt(
     '<uidC>', 'idem-proc-c1', 'trial_14d_to_paid', 'price_1', 'usd',
     1200, 'month', 14, TRUE, 'terms-v1', 'cus_proc_c1', 1800, NULL
   );
   ```
   *(Blocks.)* Session 1 verifies 0 rows, executes drops, and `COMMIT;`s; Session 2 fails cleanly with missing relation.
2. *Writer first:* Session 2 executes the complete call above (uncommitted). Session 1 runs `0006_checkout_attempts.rollback.sql` (with `SET LOCAL lock_timeout = '10s';` inside its transaction) and blocks. Session 2 `COMMIT;`s; Session 1 acquires all 3 locks, counts `> 0`, and aborts safely without dropping anything.
3. Use independent fresh disposable instances for the two orders. Record both outcomes before teardown.

### Procedure D — Concurrent cross-account customer claim (valid 8+ char distinct keys)
1. *Commit run (`cus_race_commit`, `<uidD1>`/`<uidD2>`):*
   - Session 1: `BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'; SELECT public.service_reserve_checkout_attempt('<uidD1>', 'idem-proc-d1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_race_commit', 1800, NULL);` (hold open).
   - Session 2: `BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'; SELECT public.service_reserve_checkout_attempt('<uidD2>', 'idem-proc-d2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_race_commit', 1800, NULL);` (blocks on `pg_catalog.hashtextextended('checkout_customer:' || 'cus_race_commit', 0)`).
   - Release: Session 1 `COMMIT;`. *Expected:* Session 2 returns `customer_ownership_conflict`.
2. *Rollback run (`cus_race_rollback`, `<uidD3>`/`<uidD4>`):*
   - Repeat with `'idem-proc-d3'` (Session 1) and `'idem-proc-d4'` (Session 2) claiming `'cus_race_rollback'`.
   - Release: Session 1 `ROLLBACK;`. *Expected:* Session 2 returns `reserved` and owns `'cus_race_rollback'`.
3. Commit Session 2 in each case. Keep the customer IDs distinct across cases.

Use a separate fixture for every case. Begin each blocking worker transaction with `BEGIN; SET LOCAL lock_timeout = '90s'; SET LOCAL statement_timeout = '120s';`. Hold the specified lock in an explicit blocker transaction, release it only after the observed deadline and commit the worker before inspecting final state. Discard a run as inconclusive if the observer misses the pre-expiry block.
### Procedure E — Lock wait crossing the REAL 60-second minimum production TTL (6 cases)
Roles: **Session 1 (Blocker)**, **Session 2 (Worker)**, **Session 3 (Observer)**. Uses committed reservations with `p_reservation_ttl_seconds = 60` (no constraint weakening).
Before each blocking case:
- Record `<blocker_pid>` via `SELECT pg_catalog.pg_backend_pid();` in Session 1.
- Record `<worker_pid>` via `SELECT pg_catalog.pg_backend_pid();` in Session 2.
- Record baseline 3-table snapshots (`v_att_before`, `v_key_before`, `v_cus_before`) via `COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(t) ORDER BY ...), '[]'::jsonb)` in Session 3.
- In Session 3 (Observer), confirm **actual blocking relationship BEFORE `v_exp`**:
  ```sql
  SELECT pid, wait_event_type, wait_event, pg_catalog.pg_blocking_pids(pid) AS blockers,
         pg_catalog.clock_timestamp() AS observed_at
  FROM pg_catalog.pg_stat_activity
  WHERE pid = <worker_pid>;
  ```
  Assert `wait_event_type = 'Lock'`, `<blocker_pid> = ANY(blockers)`, and `observed_at < v_exp`.

1. *User advisory lock (dispatch):* Reserve & `COMMIT` `<attE1>` for `<uidE1>` with `p_reservation_ttl_seconds = 60`. Record `v_exp = expires_at` (`v_exp - created_at = 60s`).
   - Session 1 (Blocker): `BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '120s'; SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('checkout_attempt:' || '<uidE1>', 0));`.
   - Session 2 (Worker): `BEGIN; SET LOCAL lock_timeout = '90s'; SET LOCAL statement_timeout = '120s'; SELECT public.service_mark_checkout_dispatching('<uidE1>', '<attE1>', 'cus_e1_late');`.
   - Session 3 (Observer): Confirm `<blocker_pid> = ANY(pg_catalog.pg_blocking_pids(<worker_pid>))` while `clock_timestamp() < v_exp`.
   - Wait until `pg_catalog.clock_timestamp() >= v_exp + interval '1 second'`, then Session 1 `ROLLBACK;`.
   - *Expected:* Session 2 returns `reservation_expired` (leaving `<attE1>` expired) and creates zero `'cus_e1_late'` customer link. Session 2 `COMMIT;`.
2. *Attempt row lock (dispatch):* Committed 60s `<attE2>` (`<uidE2>`); Blocker holds `SELECT id FROM private.checkout_attempts WHERE id = '<attE2>' FOR UPDATE;`; Observer confirms `<blocker_pid> = ANY(pg_catalog.pg_blocking_pids(<worker_pid>))` before `v_exp`; after expiry Blocker `ROLLBACK;`s. *Expected:* Worker returns `reservation_expired`, zero `'cus_e2_late'` link.
3. *Customer advisory lock (dispatch):* Committed 60s `<attE3>` (`<uidE3>`); Blocker holds `pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('checkout_customer:' || 'cus_e3_late', 0))`; Observer confirms `<blocker_pid> = ANY(pg_catalog.pg_blocking_pids(<worker_pid>))` before `v_exp`; after expiry Blocker `ROLLBACK;`s. *Expected:* Worker returns `reservation_expired`, zero `'cus_e3_late'` link.
4. *Positive control (dispatch before expiry):* Committed 60s `<attE4>` (`<uidE4>`); Worker calls `service_mark_checkout_dispatching` immediately while `clock_timestamp() < v_exp`. *Expected:* returns `dispatching`.
5. *Positive control (replacement after genuine expiry):* After `<attE1>` is `reservation_expired`, Worker reserves replacement with `p_replaces_attempt_id => '<attE1>'` and `p_reservation_ttl_seconds = 60`. *Expected:* returns `reserved` with `expires_at - created_at = 60s`.
6. *Reservation crossing expiry (distinct from dispatch — accepted AND rejected):*
   - *E-6a (Accepted explicit replacement after wait crosses expiry):* Committed 60s `<attE6a>` (`<uidE6a>`) with `status = 'reserved'` (NOT previously expired or dispatched). Blocker holds user advisory lock `pg_catalog.hashtextextended('checkout_attempt:' || '<uidE6a>', 0)`. Worker calls `public.service_reserve_checkout_attempt('<uidE6a>', 'idem-e6a-new', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', NULL, 60, '<attE6a>')`. Observer confirms `<blocker_pid> = ANY(pg_catalog.pg_blocking_pids(<worker_pid>))` before `v_exp`. Wait until `clock_timestamp() >= v_exp + interval '1 second'`, Blocker `ROLLBACK;`s. *Expected:* Worker returns `reserved`, `attempt.replaces_attempt_id = '<attE6a>'`, `<attE6a>` transitions atomically to `reservation_expired` with `closed_at IS NOT NULL`, old key replays `<attE6a>` as `terminal = true`.
   - *E-6b (Rejected reservation after wait crosses expiry — zero writes):* Repeat with `<attE6b>` (`<uidE6b>`) using a distinct new key `idem-e6b-new`. Commit the other account's customer claim before taking the baseline snapshots. The worker passes a conflicting customer ID (`'cus_proc_e_conflict'`, already owned by another account) and `p_replaces_attempt_id => '<attE6b>'`. Observer confirms blocking before `v_exp`. Wait past expiry, Blocker `ROLLBACK;`s. *Expected:* Worker returns `customer_ownership_conflict`; Worker commits the rejected call. Observer re-queries full 3-table snapshots and asserts `v_att_after = v_att_before`, `v_key_after = v_key_before`, and `v_cus_after = v_cus_before` (specifically `<attE6b>` remains `status = 'reserved'`, `closed_at IS NULL`, `updated_at` unchanged).

#### Serialized Race Orders for `T16l` (Late Completion vs Replacement Reserve / Dispatch)
- **Order 1 (`T16l1`–`T16l10`, late `A` completes BEFORE `C` is reserved):** `A` expires -> `B` replaces `A` and dispatches -> late `A` completes (`unresolved` -> `B`) -> `B` expires -> attempt to reserve `C` replacing `B` returns `replaced_chain_already_completed` with `completed_attempt_id = A` and zero writes across all 3 tables.
- **Order 2 (`T16l11`–`T16l19`, `C` reserved BEFORE late `A` completes):** `A` expires -> `B` replaces `A` and fails (`creation_failed`) -> `C` is reserved (undispatched) replacing `B` -> late `A` completes, automatically superseding `C` to `superseded_by_completion` (`superseded_attempt_id = C`, `reconciliation_required = false`) -> subsequent `service_mark_checkout_dispatching` on `C` returns `invalid_transition` with the ID of C and status `superseded_by_completion`. All three evidence tables stay unchanged.

### Procedure F — Reversed cross-account completion identifier race
1. *Setup:* Committed bound attempts `<A1>` (`cs_rev_a`, `<uidA>`) and `<B1>` (`cs_rev_b`, `<uidB>`).
2. Session 1: `BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'; SELECT public.service_complete_checkout_attempt('<uidA>', 'cs_rev_a', NULL, NULL, '<B1>', NULL);`.
3. Session 2 (concurrently): `BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'; SELECT public.service_complete_checkout_attempt('<uidB>', 'cs_rev_b', NULL, NULL, '<A1>', NULL);`.
4. *Expected:* Both return `identifier_conflict` without deadlocking or mutating either row.
5. *Cleanup:* `ROLLBACK;` both sessions.

### Procedure G — Two-Session Completion Ordering & Replay (Unique Fixtures Per Sub-Case)
Each sub-case uses its own committed user, customer ID, and session IDs (zero fixture reuse):
1. **G-fwd (`<uidGf>`, `cus_proc_g_fwd`, `cs_proc_g_fwd_1` expired, `cs_proc_g_fwd_2` bound replacement):**
   - Session 1: `BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'; SELECT public.service_complete_checkout_attempt('<uidGf>', 'cs_proc_g_fwd_1', 'cus_proc_g_fwd');` (hold open).
   - Session 2: `BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '15s'; SELECT public.service_complete_checkout_attempt('<uidGf>', 'cs_proc_g_fwd_2', 'cus_proc_g_fwd');` (blocks on user lock).
   - Session 1 `COMMIT;`. Session 2 receives `completed`, `reconciliation_required = true`, `reconciliation_status = 'duplicate_completed'`, `conflicting_attempt_id = '<G1f>'`, `conflicting_session_id = 'cs_proc_g_fwd_1'`. Session 2 **`COMMIT;`**.
   - Cross-session replays of BOTH `cs_proc_g_fwd_1` and `cs_proc_g_fwd_2` (after both commits) return `already_completed`, `duplicate_completed`, symmetric partner IDs/sessions.
2. **G-rev (`<uidGr>`, `cus_proc_g_rev`, `cs_proc_g_rev_1` expired, `cs_proc_g_rev_2` bound replacement):**
   - Session 1 completes `cs_proc_g_rev_2` first (hold open); Session 2 calls `cs_proc_g_rev_1` (blocks); Session 1 `COMMIT;`.
   - Session 1 returns `completed`/`none`; Session 2 returns `completed`/`duplicate_completed` with `cs_proc_g_rev_2`. Session 2 **`COMMIT;`**.
   - Cross-session replays of BOTH return `already_completed`, `duplicate_completed`, symmetric partner IDs/sessions.
3. **G-conc (`<uidGc>`, `cus_proc_g_conc`, `cs_proc_g_conc_1` expired, `cs_proc_g_conc_2` bound replacement):**
   - Launch both `service_complete_checkout_attempt` transactions simultaneously without holding either artificially.
   - *Expected:* Per-user advisory lock serializes them deterministically into either G-fwd or G-rev outcome (zero deadlocks). Commit both transactions; replays of both return `duplicate_completed` symmetrically.
4. Retain the fixtures for inspection until teardown.

### Full-script repetition (UNEXECUTED)
Execute `0006_checkout_attempts.tests.sql` twice back-to-back in fresh `psql` invocations against a disposable database; both runs must complete cleanly ending in `ROLLBACK`.

---

## 4. Regression Coverage Matrix (`0006_checkout_attempts.tests.sql`, UNEXECUTED)

| Test ID | Requirement | Assertion |
|---|---|---|
| T01–T02 | Input & NULL validation (incl. TTL `< 60`) | `IS DISTINCT FROM` expected error outcome |
| T03 | R3-01 rejected calls/replays leave all 3 tables unchanged | Exact `jsonb_agg` equality across all 3 tables |
| T04–T15 | Key replay, dispatch, bind, exact session closure, completion-before-bind, elapsed expiry w/ zero link | Explicit outcomes & zero entitlement |
| T16a–e | All terminal-state replays + R3-03 durable reconciliation | Exact IDs, `consent_terms_version`, `consented_at`, `terminal = true` |
| T16f–j | R4 reverse/forward (incl. `T16g10` G2 replay), chain traversal, clean `T16i3`/`T16i4` replacement validation, unrelated `G3` isolation | Exact `duplicate_completed` / `unresolved` / `none`, zero writes on rejection |
| T16k | **R5/R5A — 3-attempt chain (`A <- B <- C` w/ C live, C canceled, C expired, reversed late B->A order, 3-way completed, independent purchase excluded)** | Exact set of other attempt & session IDs on all 3 replays (excluding self, duplicates, independent purchases); both `A` & `B` always report `duplicate_completed` |
| T16l | **R5/R5A — completed-chain protection (both serialized orders)** | Order 1: `replaced_chain_already_completed` w/ zero writes; Order 2: undispatched `C` superseded, dispatch returns `invalid_transition` w/ zero writes |
| T16m | **R5 Package C — rejected reservation w/ elapsed `reserved` row** | Zero writes (including `status`, `closed_at`, `updated_at`); valid `NULL`-parent call (`T16m5`) expires row |
| T16n | **R5A Package A — explicit replacement of elapsed `reserved` row `R` (no prior replay/dispatch/transition)** | Open lookup hides `R`; rejected controls (customer conflict, missing/foreign/live parent) leave 3 tables unchanged; valid fresh key expires `R` atomically, creates 1 successor, old/new keys replay accurately |
| T17–T21 | Immutability, existing records untouched, account deletion retains 3 tables, `service_role` denied 3 tables + 3 direct helper calls (`T20g`, `T20h`, `T20j`) + `T20k` catalog `has_function_privilege` = `FALSE` for ALL 8 `private.*` helpers across `service_role`, `authenticated`, `anon` | `check_violation`, `to_jsonb()`, `insufficient_privilege`, `has_function_privilege` |
| T22–T23 | Savepoint repeat check & default `ROLLBACK;` | Identical `reserved`; zero residual rows |
| Proc A–G | Two-session concurrency, rollback race, customer claim race (8+ char keys), real 60s lock-wait expiry (Blocker/Worker/Observer + `pg_blocking_pids` + Case E-6 reservation crossing expiry), reversed ID race, unique completion-order races | Documented above (unexecuted) |

---

## 5. Disposable Database Execution Runbook (UNEXECUTED — Next Assignment Preparation)

Only run with explicit owner approval in a newly created disposable local PostgreSQL 15+ container. Use a cached image, isolated temporary storage, no published ports, no external network and no existing database or application volume. Keep production, staging, shared services and previous disposable stacks untouched.

### 5.1 Isolation & Exact Prerequisites
1. Verify the local engine, unique container ID, isolated mounts, network mode and a unique run marker before applying SQL. Use the container-local socket. Confirm the database name, server version, expected role and empty application tables. Require the Supabase roles `anon`, `authenticated`, `service_role`, the expected `auth.users` schema and `auth.uid()`. Stop if any prerequisite is unavailable. Record whether optional pg_cron is installed.
2. Verify all 5 prerequisite migrations are applied in exact order with matching SHA-256 hashes:
   - `0001_core_tables_and_rls.sql`: `B8AAE3E64C591C9A576DA659CD21FEF6A7C5D9AFCE5D4ABFE62DC794404E552C`
   - `0002_rpcs_and_ttl_cron.sql`: `0DBFC8C8B04FEE0133D341FA873899A2218B415ED0B5E9539814CE03B7439301`
   - `0003_issue6_bind_idempotency_and_transactional_commit.sql`: `8549BB7445D75ACCFAF5592BAA4BEB95E3574AE6FDEB3F94C3BE0AD66E2E2735`
   - `0004_hc04_atomic_sync_plan_activation.sql`: `1508FE0CAF231AA24FFEF76AF489C60FBB0F89CFB40AF69410ACA5366A6F1F79`
   - `0005_active_plan_ownership_fk.sql`: `83006CC248E40EFC65E5DAF1B8AD2FE42CA57DC0B622B5689F0EE8F871AE4F0D`
3. Confirm `supabase/drafts/0006_checkout_attempts.sql` is **NOT** in `supabase/migrations/`.
4. For each psql invocation in this runbook use `psql -X -v ON_ERROR_STOP=1` with explicit local socket, database and user inside the verified container. Ignore inherited connection settings. Open independent sessions for concurrent workers. Use fresh isolated fixtures for every order, including each rollback race. Cleanup means disposing only of this run’s new resources.

### 5.2 Controlled Execution Order & Stop-on-Error Checks
1. **Apply candidate:** Execute `0006_checkout_attempts.sql` inside a single transaction (`psql -v ON_ERROR_STOP=1 --single-transaction -f supabase/drafts/0006_checkout_attempts.sql`). Confirm zero errors, all 3 `private.checkout_*` tables exist, and all 14 functions exist (6 `public.service_*`, 8 `private.*`).
2. **Test script Run 1 (synthetic, rollback-only):** Execute `psql -v ON_ERROR_STOP=1 -f supabase/drafts/0006_checkout_attempts.tests.sql`. Must end with `ROLLBACK` and zero errors. Record exit code `0`.
3. **Test script Run 2 (repeatability check):** Execute `psql -v ON_ERROR_STOP=1 -f supabase/drafts/0006_checkout_attempts.tests.sql` a second time back-to-back in a fresh `psql` session. Must end with `ROLLBACK` and zero errors. Verify `COUNT(*) = 0` across all 3 `private.checkout_*` tables afterward.
4. **Concurrency Procedures A, B, D, E (Cases 1–6), F, G (fwd/rev/conc):** Run each procedure with independent synthetic `@example.invalid` users, distinct 8+ char `idem-*` keys, distinct `cus_*`/`cs_*` IDs, and explicit `pg_backend_pid()` + `pg_blocking_pids()` assertions for Procedure E. Stop immediately if any assertion, deadlock, or zero-write snapshot check fails.
5. **Writer first (Procedure C2).** Use a fresh fixture with no existing checkout records. Hold the synthetic writer transaction, observe the rollback waiting, then commit the writer. Require the exact refusal message for nonempty evidence tables and a nonzero exit. Verify all evidence is unchanged and the three tables, triggers and 14 functions remain. Other errors fail this check.
6. **Rollback first (Procedure C1) and empty rollback.** Use fresh isolated instances with 0001 through 0005 and the candidate, including a synthetic user for C1. Verify the three evidence tables are empty. Run C1 as described above and check that the waiting writer cannot commit. Separately run the unmodified rollback script on an empty candidate. Require exit 0, absence of all three candidate tables and 14 candidate functions, and continued presence of the 0001 through 0005 baseline. Do not clear existing data to simulate empty tables.
7. **Teardown.** Remove only the new containers and temporary resources verified by the recorded IDs and run marker. Confirm cleanup and that all pre-existing resources are intact.
