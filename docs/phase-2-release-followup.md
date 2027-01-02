# Block12 payment readiness work for Gemini

Start only after the earlier editing session finishes. Reconcile this assignment with the actual tree before writing code. During Section 186 a parallel editor added local migration copies 0006 through 0008 and a new 0009. Do not apply, move, remove or duplicate these files. Compare their contracts with the protected drafts and check how they affect the existing runbook. The presence of a file is no evidence of a successful database run. Reuse completed fixes and avoid a competing quota implementation.

First reproduce any remaining failures on an unchanged snapshot. Five backend checks failed during concurrent edits, involving invoice timing (two), quota text, ordered checkout setup and local gateway response status. A later snapshot passed 85/85 with the coverage thresholds met. Inspect the latest results before changing expectations. Keep coverage of the original intended behavior and explain any changed contract. If another process is still editing the same files, pause those edits and work on independent items.

Act as the implementation engineer in `D:\Development\Block12`, branch `development/block12-repair`, expected HEAD `a6072e7`. Complete the independent local work below in one pass. Return the evidence for Codex review. Live payments remain on hold.

## Start from the current files

Read the current ROADMAP, PROGRESS Sections 182 through 186 and any newer entries, the phase 2 completion plan, browser checklist, database and Edge runbook, and launch checklist. Record the starting branch, HEAD and working tree, including untracked files. Preserve existing work. Check all 27 hashes in `scripts/phase2-baseline.sha256` before and after. Stop affected work on unexplained drift.

Preserve the card-required 14-day trial, explicit recurring consent, cancellation before conversion, separate consent for immediate paid reactivation, four-week plans, email/password accounts and previous workout data. No automatic paid enrollment. Preserve the Section 185 checkout recovery and Section 186 signup and reset codes. Use the mounted HTTP 409 test as the control for expired Checkout sessions.

## Work in this order

1. **Billing lifecycle and account closure.** Trace ordinary signup, customer creation, incomplete checkout, completion, renewal, cancellation, reactivation and deletion through the actual ordered adapters. Verify the configured recurring price and product mapping consistently at checkout, subscription refresh and webhook processing. Account for existing approved prices without silently changing a customer's terms. Make pending checkout and deleted-account outcomes explicit. Resolve pending payable sessions before finalizing deletion. If cancellation or provider state is uncertain, preserve recovery information and show a retryable outcome. Confirm delayed events cannot recreate a deleted workspace. Distinguish a confirmed deleted account from a temporary lookup failure. Include tests for already-completed and already-canceled cases.

2. **Invoice and refund accuracy.** Replace repeated account-wide event scans with durable invoice-specific first-failure tracking. Define how duplicate and out-of-order deliveries converge without extending a deadline. Keep first-payment and renewal handling separate. Preserve current-subscription matching and verify historical refund classification with the real lifecycle adapter. Test partial, full and delayed refunds. Keep unapproved grace choices unset. Make subscription history pagination consistent in the generation adapter. Verify how customer-only accounts with prior history recover without another automatic trial or an immediate charge.

3. **Quota consistency.** Compare the server offer, quota read, reservation, commit, release, replay and both client displays. Prepare additive draft SQL and tests for server-selected trial, paid and complimentary limits. Derive the phase from verified billing data. Ensure the read and atomic reservation use the same period and allowance. Preserve existing reservations and usage. Cover zero, one, three and greater than three with synthetic test policies, simultaneous final-credit requests, trial conversion and renewal. Preserve the explicit reserved-only requirement. Keep new contracts opt-in until their database dependencies are verified. Flag post-deletion trial eligibility and retention for owner review. Do not collect new personal identifiers or set a retention period.

4. **Offline and local recovery.** Implement account-scoped cold-start recovery for an existing verified membership using the configured validity window and membership expiry. Test a full unmount and IndexedDB reopen with a valid account, expiry, clock changes, sign-out, account change, deletion and reconnect. Preserve workouts. Keep generation and cloud operations online only. If a required policy or server verification capability is missing, keep the path disabled and explain the dependency. Check removal of plan-specific last-session markers during explicit workspace deletion while preserving other accounts and normal sign-out history.

5. **Build and release checks.** Add a separate release preflight that identifies the intended subscription artifact, validates required public build configuration and checks emitted hosting headers without printing configuration values. Preserve offline development builds. Check displayed price formatting against the approved minor-unit convention. Record build mode, migration prerequisites, provider test-mode lifecycle steps and any browser checks still outstanding. Never label an unconfigured build ready to publish.

## Boundaries

Use synthetic fixtures and existing tools. Work locally with `SUPABASE_LIVE_TEST=false`. No external API calls, Docker or SQL execution, installs, lockfile edits, deployment, production switches, Git history changes or edits to the 27 protected files. Keep new database work in new numbered drafts with tests, rollback and a runbook. Identify every unexecuted check. Keep old callers compatible until coordinated cutover. Do not invent prices, allowances, grace, tax, offline, deletion, retention or existing-customer policies. Continue independent tasks when a decision blocks one item.

## Evidence required

For each issue, write a focused regression before changing behavior. Record the actual failure and the passing result. For a claim that does not reproduce, keep the positive control and explain the evidence. Do not weaken assertions or coverage gates. Report any failed attempts.

Run affected suites five consecutive times. Then run the following sequentially.

~~~powershell
npm.cmd run typecheck
npm.cmd run lint
npm.cmd run check:deno
deno check --config supabase/functions/deno.json supabase/functions/tests/edge_functions.test.ts
npm.cmd run test:deno:schema
npm.cmd run test:deno:unit
npm.cmd run test:coverage
npm.cmd run test:coverage
npm.cmd run test:coverage
npm.cmd run build
npm.cmd run build:beta
npm.cmd run build:subscription
npm.cmd run build:phone:subscription
git diff --check
~~~

Check each exit code. Require zero TypeScript errors, lint warnings and unhandled rejections. Keep branch coverage at least 85% overall, 90% for localBackup.ts and 85% for each gated Edge module. Verify new files separately for whitespace. Append the next free PROGRESS section and update ROADMAP. Return a table of confirmed fixes, passing controls, unexecuted checks and remaining decisions, with exact changed files and gate results. Separate local completion from permission to take payments.
