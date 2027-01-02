# Block12 Phase 1 review follow-up

## Review complete

The five health check repairs passed local review. The assignments below are historical. See PROGRESS.md for current status. Four database suites remain unexecuted.

## Second review — completed

Work in D:\Development\Block12 on development/block12-repair. Verify the branch and preserve all existing work. Only the three checks below remain in this batch. HC-01 and HC-02A passed. HC-04 passed source review and still awaits separate disposable database testing. Leave migrations and Issue #7 untouched.

1. **HC-02B — Preserve account data that exists only on the device.** In applyGuestMergeTransaction, a cloud profile replaces the local account profile and the code deletes all account plans before inserting the cloud list. An empty outbox does not prove the account has no local edits. Test both cloud choices with a cloud plan at 80 kg and a matching account plan. Use saveIntakeDraft on the account to save 95 kg without enqueuing anything, then add a guest plan. I observed 80 kg after keep_local and no draft after keep_cloud. In a separate case, seed an extra device-only archived account plan. It disappeared with either choice. Preserve a unique unfinished draft. If plans or drafts conflict and cannot be reconciled safely, defer before any writes and explain the conflict. Avoid silently re-uploading a plan that may have been deleted remotely. Assert the original data survives reopening.
2. **HC-02B — Roll back interrupted writes.** In fake IndexedDB, seed a cloud plan and two guest plans. Make the second outbox add throw a synchronous DataCloneError without explicitly aborting the transaction in the test. I observed account plans persisted with only one queued upload, and both guest plans still present. Explicitly abort on a write failure, handle the transaction completion rejection and propagate the original failure. Also test a transaction abort during queuing. Verify both workspaces and queues exactly match their pre-merge state, no unhandled rejection or flush occurs, and one retry creates one operation per guest plan. Restore mocks after each test.
3. **HC-03 — Require a complete Stripe page.** In listAllStripeCustomerSubscriptions, require a boolean has_more. Only explicit false ends pagination successfully. A mocked masked subscription with a customer ID and an empty page missing has_more or returning null currently allows auth deletion. Test missing, null and malformed flags, including after an earlier page with a billable subscription. Require HTTP 502 with zero cancellations and zero deletions. Preserve normal true/false pagination and the safety limit.

Reproduce each case first, keep permanent regression tests and use the verification and boundaries section of GEMINI_HANDOFF.md. Use synthetic records and mocks only. Keep files and caches on D:. No installs, live service calls, database execution, deployment or Git history changes. Update PROGRESS.md and stop for one review.

## Previous assignment — historical reference only

Work on development/block12-repair in D:\Development\Block12. Verify the branch and preserve all uncommitted work. HC-01 and HC-02A passed review. Address only the three items below, in order, with one final report. Keep Issue #7 paused.

## 1. HC-02B — Keep guest history and previews safe

Reproduce with fake IndexedDB and the real sign-in and merge services. Seed one cloud account plan, one active guest plan, one archived guest plan and a valid guest preview. Make the upload fail. I reproduced these outcomes in applyMergeChoice in src/services/authService.ts.

- keep_local loses the guest archive from both workspaces and the outbox.
- keep_cloud leaves both guest plans only in the outbox. Neither appears in the account's local plan list.
- Both choices delete the guest preview. Separately, when both local workspaces have previews, mergeGuestIntoLocalAccount in src/services/localWorkspace.ts drops the guest preview.

Add failing tests first. Ensure every retained plan and its history are accessible offline after reopening the workspace, with the selected plan active and the others archived. Preserve existing pending writes, logs, drafts and previews. If two versions cannot safely coexist, defer the merge with a clear message and preserve both workspaces. Never silently discard a conflicting record.

Check both workspaces for changes before writing. Make local copies, pending sync operations and guest cleanup atomic or safely recoverable. Simulate interruption before queue completion and an edit during cloud fetch. Assert no loss, no duplicate uploads on retry and no overwriting newer edits. Keep the 20-plan limit and successful empty-account promotion.

## 2. HC-03 — Verify the entire Stripe subscription list

In supabase/functions/delete-account/handler.ts the live adapter returns only the first page. Follow all pages or block deletion if completeness is uncertain. Include any separately known subscription and verify ownership of every candidate before the first cancellation. Keep existing reauthentication and retry behavior.

Mock the adapter's pagination. Test a masked subscription ID with the only active subscription on page two, a page-two failure and a later ownership mismatch. Assert cancellation precedes deletion on success and zero cancellations or deletions on incomplete lookup or uncertain ownership.

## 3. HC-04 — Prove cloud conflicts preserve data

In the unapplied 0004 migration, reject null expected versions before mutations. Ordinary SQL inequality comparisons can miss nulls. Preserve the RPC contract and migrations 0001–0003.

Strengthen the gated tests in supabase/functions/tests/edge_functions.test.ts. Use active plan A, archived target B and prune candidate C. Pass C in the prune list. For stale profile, stale target and null versions, compare the complete profile and sorted plan rows before and after, including the active pointer and counters. Exercise rollback after a write, verify the first-insert race leaves only the winner, and verify the capacity case leaves exactly 20 plans with the correct active and pruned IDs. Check setup, query and RPC errors explicitly. Leave database tests unexecuted.

## Verification and stop

Follow the verification and boundaries section of GEMINI_HANDOFF.md. Use local synthetic data and mocks only. Keep caches and files on D:. No dependency changes, live calls, database execution, migration application, resets, commits, pushes, merges or deployments. Keep the four-week design and prior tests. Update PROGRESS.md with concise results. Report what failed before, what passes now, skipped tests and remaining risks. Stop for review before Issue #7.
