# Block12 | Phase 1 repair batch

Work in D:\Development\Block12 on development/block12-repair. Verify branch and working tree before editing. Preserve all existing uncommitted work. Check the latest HC-02 section of PROGRESS.md and the relevant source first. Issues #1–#6 and HC-01 have prior approval. HC-02 is awaiting the follow-up below. This batch takes precedence over stale roadmap status.

Complete the following five tasks in order, with one final review. Reproduce each failure first, add a focused regression test, make the smallest reliable fix and run the affected tests. Continue through independent tasks if one is blocked. Record concise results in PROGRESS.md. Preserve four-week plans, the existing UI, offline access, user history, per-account isolation and all previous regression tests. Keep files and caches on D:.

## 1. HC-02A — Bind restore confirmation to the original data

In appStore, Settings and localWorkspace, replace blanket overwrite permission with a single-use confirmation tied to the original account, local revision, cloud contents and reason. Recheck on confirmation. Cancel on account change, sign-out, stale response or changed data. Require fresh review before overwriting anything different. Keep the final local revision check in the IndexedDB write transaction. Give users plain-language messages without database field names or raw errors.

Test with the real store and simulated cloud reads. Start with one plan and one pending edit, open the overwrite prompt, add another plan and edit, then confirm. Both plans and both pending edits must survive. Also test changed cloud results, switched accounts, double clicks, cancellation, and a legitimate confirmed restore with unchanged data.

## 2. HC-02B — Protect both workspaces on sign-in

In authService and localWorkspace, remove automatic forced replacement when cloud data is absent but the account already has local data. Check for plans, profiles, drafts, previews, exercise history and pending writes before moving guest data. Preserve both workspaces and offer a safe choice or defer the merge if they conflict. The existing cloud merge assumes a nonempty cloud backup. Handle a local-only conflict explicitly. Surface errors in AuthScreens and allow cancellation.

Test an unsynced account plan plus a different guest plan with an empty cloud. Verify neither disappears, both histories remain accessible, and pending operations still match their plans. Test a full or nearly full 20-plan workspace, interrupted merge and failed upload. Never clear guest records without a durable copy. Preserve successful promotion into an empty account.

## 3. HC-03 — Prevent continued billing after account deletion

Trace full refunds through stripe-webhook, service_get_subscription and delete-account. Local expired access alone cannot establish cancellation. Verify Stripe billing state for subscriptions belonging to this account, including when the entitlement lookup masks a subscription. Cancel any still-billable subscription before deleting the auth user. Block deletion on uncertain ownership, ambiguous missing-resource responses, lookup errors or cancellation failure. Preserve recent reauthentication and genuine free, complimentary and already-canceled cases. Make retries safe if cancellation succeeded but auth deletion failed. Use mocked Stripe and Supabase only.

## 4. HC-04 — Make cloud activation atomic on conflicts

Review sync_plan_activation in migration 0002. Prepare a new local migration after 0003. Preserve the existing signature, grants, account isolation, Pro checks and 20-plan limit. Check versions and protect concurrent first inserts. Every stale_version outcome must leave the profile, active plan, archives, pruned rows and version counters unchanged, including conflicts discovered after a write. Cover stale profile, stale target plan, first-insert races, and successful activation at capacity. Document rollback and add disposable-database tests. Leave execution for separate approval.

## 5. HC-01 follow-up — Pro button stuck on loading

In a simulated signed-in Pro session, opening /pro with a local plan and no saved generation sometimes left “Generating your 4-week plan...” on screen with zero requests. Reproduce the timing where recovery finishes between initial render and the observer effect. Investigate before changing code. Restore the enabled button when idle and eligible, prevent duplicate generation, and preserve recovery with the original key. Test zero requests before a click, one after, offline and expired recovery, and leaving the screen mid-request. Keep observation read-only.

## Verification and boundaries

- Use synthetic records and mocked services. No live service calls, real user data, dependency installs or upgrades, database execution, migration application, resets, commits, pushes, merges or deployments. Leave unrelated cleanup and Issue #7 onward for later. Keep existing migrations intact.
- Run npm run typecheck, npm run lint, npm run test:coverage, npm run build, npm run check:deno, npm run test:deno:schema, npm run test:deno:unit and git diff --check. Keep SUPABASE_LIVE_TEST=false for npm run test:deno:integration. Report skipped tests separately. Review untracked files too.
- Return one concise report with each task's outcome, changed files, verification, outstanding risks and unexecuted database tests. Include screenshots of changed UI states if available. Stop for lead engineer review.
