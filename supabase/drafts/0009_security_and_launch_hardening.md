# Block12 — Migration `0009` Verification & Rollback Guide

**Status:** Static SQL verification artifacts awaiting owner-approved isolated Docker execution. **Not executed against any database.**

## 1. Files
- Migration (existing, unchanged): `supabase/migrations/0009_security_and_launch_hardening.sql`
- Regression tests (UNEXECUTED): `supabase/drafts/0009_security_and_launch_hardening.tests.sql`
- Rollback script (UNEXECUTED): `supabase/drafts/0009_security_and_launch_hardening.rollback.sql`

## 2. Test Coverage Matrix (`0009_security_and_launch_hardening.tests.sql`)
| ID | Assertion |
|---|---|
| `T09-1` | `private.pro_quota_reservations.user_id` uses `ON DELETE SET NULL` and survives `auth.users` deletion. |
| `T09-2` | `private.comped_billing_hash(uuid)` is email-bound (`comped_email:*`) and invariant across delete/recreate. |
| `T09-3` | `service_reserve_pro_quota_lease` enforces dynamic `p_quota_limit` values `0`, `1`, and `5`. |
| `T09-4` | `private.trial_redemptions` records/checks `email_hmac` and `card_fingerprint_hmac` per offer. |
| `T09-5` | `service_record_or_get_first_payment_failure` preserves earliest timestamp and clears via `service_clear_payment_failure`. |
| `T09-6` | `service_get_account_billing_snapshot` returns real `superseded_subscription_ids` from `private.subscription_lifecycle_state`. |
| `T09-7` | `service_check_rate_limit` throttles above cap and `private.run_ttl_cleanup` deletes expired rate-limit rows while preserving `private.trial_redemptions`. |
| `T09-8` | Direct `INSERT`/`UPDATE`/`DELETE` privileges are revoked from `authenticated`/`anon` on `public.user_profiles` and `public.plans`. |
| `T09-9` | All `0009` `service_*` RPCs are executable strictly by `service_role`. |

## 3. Rollback & Reapplication Procedures (Fresh `--network none` Containers)
Always invoke `0009_security_and_launch_hardening.rollback.sql` with `psql -X -v ON_ERROR_STOP=1` (**NO `--single-transaction`**). If `0010` is applied, roll back `0010` first.

- **Empty DB rollback:** Apply `auth migrate` → `0001`–`0009` → execute `0009_security_and_launch_hardening.rollback.sql` → assert `private.trial_redemptions` and `private.edge_rate_limits` are dropped, `first_failed_invoice_id`/`first_payment_failure_at` are dropped, and `0003` 7-arg `service_reserve_pro_quota_lease` + `0002` `get_pro_quota_status` + `0001` table write policies are restored.
- **Populated DB rollback:** Seed `trial_redemptions`, `edge_rate_limits`, orphaned `pro_quota_reservations` (`user_id IS NULL`), and `first_payment_failure_at` → execute rollback → assert `RAISE NOTICE` preserves all populated tables/columns and zero rows are lost.

## 4. Preflight Read-Only Audit Queries
```sql
SELECT count(*) AS orphaned_quota_rows FROM private.pro_quota_reservations WHERE user_id IS NULL;
SELECT count(*) AS trial_redemption_rows FROM private.trial_redemptions;
SELECT count(*) AS populated_failure_rows FROM private.subscriptions WHERE first_failed_invoice_id IS NOT NULL OR first_payment_failure_at IS NOT NULL;
```

## 5. Owner-Deferred Policies
Retention windows for `private.trial_redemptions` and post-deletion trial eligibility rules are **not** automated in SQL cleanup and remain explicit owner policy decisions.
