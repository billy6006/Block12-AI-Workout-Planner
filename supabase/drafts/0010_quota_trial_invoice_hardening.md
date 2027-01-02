# Block12 — Migration `0010` Verification & Rollback Guide

**Status:** Static SQL verification artifacts awaiting owner-approved isolated Docker execution. **Not executed against any database.**

## 1. Files
- Migration (additive corrective): `supabase/migrations/0010_quota_trial_invoice_hardening.sql`
- Regression tests (UNEXECUTED): `supabase/drafts/0010_quota_trial_invoice_hardening.tests.sql`
- Rollback script (UNEXECUTED): `supabase/drafts/0010_quota_trial_invoice_hardening.rollback.sql`

## 2. Test Coverage Matrix (`0010_quota_trial_invoice_hardening.tests.sql`)
| ID | Assertion |
|---|---|
| `T10-1` | Dynamic quota consistency (`0`, `1`, `3`, `5`) across `service_get_pro_quota_usage`, `service_reserve_pro_quota_lease`, and `get_pro_quota_status` (`used_plans`, `committed_plans`, `reserved_plans`, `quota_limit`, `remaining_plans`). |
| `T10-2` | Reconciled trial-redemption RPCs fail closed on missing identity, record deduplicated email + card hash arrays, match per offer, and isolate across offers. |
| `T10-3a–h` | Scoped `(stripe_subscription_id, stripe_invoice_id)` payment failure tracking: duplicate/retry preserves earliest timestamp, delayed earlier delivery tightens grace deadline, independent invoices stay isolated, cleared invoices & out-of-order `invoice.paid` tombstones block grace reopening, cross-account conflict raises `23505`, replacement trigger clears old summary and blocks superseded subscriptions. |
| `T10-4` | All `0010` tables and `service_*` RPCs are inaccessible to `anon` and `authenticated`. |

## 3. Rollback & Reapplication Procedures (Fresh `--network none` Containers)
Always invoke `0010_quota_trial_invoice_hardening.rollback.sql` with `psql -X -v ON_ERROR_STOP=1` (**NO `--single-transaction`**).

- **Empty DB rollback:** Apply `auth migrate` → `0001`–`0010` → execute `0010_quota_trial_invoice_hardening.rollback.sql` → assert `private.account_quota_policies` and `private.subscription_invoice_failures` are dropped and exact `0009` RPC signatures are restored.
- **Populated DB rollback:** Seed `account_quota_policies` and `subscription_invoice_failures` → execute rollback → assert `RAISE NOTICE` preserves both tables with zero row loss.

## 4. Preflight Read-Only Audit Queries
```sql
SELECT count(*) AS quota_policy_rows FROM private.account_quota_policies;
SELECT count(*) AS invoice_failure_rows FROM private.subscription_invoice_failures;
SELECT count(*) AS active_invoice_failures FROM private.subscription_invoice_failures WHERE cleared_at IS NULL;
```
