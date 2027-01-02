# Block12 Phase 2 completion assignment for Gemini 1

Work through the entire remaining Phase 2 web roadmap, including Phase 2A, in one continuous assignment. Codex will independently review the cumulative result after your final handoff. This replaces intermediate requests to stop for Codex review. It does not authorize production, database execution, external services or a change to the commercial terms.

## Start and checkpoints

1. Work in D:\Development\Block12 on development/block12-repair. The expected HEAD is a6072e7. Read applicable project instructions, ROADMAP.md in full, PROGRESS.md sections 52, 61, 67, 73, 88–90, 121, 153, 159, 169 and 171–172, the approved design in docs/designs and docs/launch-compliance.md. Check for newer progress before assigning section numbers.
2. Preserve all existing work, including untracked tests and ignored verification artifacts. Capture an initial file inventory and hashes so your edits can be distinguished from the cumulative working tree. Verify all 27 protected hashes from sections 134, 136, 148, 150, 152 and the raw runner correction in 153. Investigate unexpected drift without restoring or overwriting anyone's work.
3. Make a checklist from every Phase 2 acceptance criterion and the earlier review findings. Start with Section 172's four explicitly unfinished items. Preserve prior passing cases and review any fixture changes against the actual contract. The recorded baseline is 415 frontend tests, 59 backend units and one schema test. It is pending independent review.
4. Implement and test each workstream. Record a checkpoint after each in PROGRESS.md starting at the next free section, expected 173. Update ROADMAP.md with current results. Continue through independent tasks when an item is blocked. If interrupted, resume from the checklist and working tree without redoing completed work. Give one consolidated final handoff.

## 1. Finish the four outstanding offline implementations

### Ordered Checkout

- Use the actual stripe-billing handler, an injected typed adapter matching the pinned 0006 RPCs, and stateful synthetic database and Stripe doubles. Keep the current deployed-schema default. Only trusted server dependencies can select the candidate. Never fall back to a legacy write after an ordered error.
- Verify account, eligibility, server offer, price, currency, cadence, terms version, literal affirmative recurring consent and request key. Persist consent with the attempt before provider calls. Reject omitted, malformed, mismatched and disputed inputs with zero provider side effects. Never silently change an unavailable trial to immediate billing.
- Exercise reserve, equivalent-key reuse, dispatch, bind, completion and terminal replay. Prove concurrent requests with the same key and equivalent different keys create one payable session. Test lost responses, provider uncertainty, abandonment, expiration, completion before bind, replacement chains and conflicting late completions. Simulate independent handler instances sharing durable state. A process-local map alone cannot establish durable idempotency.
- Assert the provider request itself requires card collection, explicitly restricts payment methods to cards and requests exactly 14 trial days. Verify the approved terms reach the provider adapter. Require exact completed session ID and mode, matching attempt, account, customer and subscription, and explicit replacement authority. Preserve 0007 ownership and 0008 revision controls.

### Refunds and payment failures

- Connect the real ordered stripe-webhook handler to injected invoice retrieval and resolveRefundAttribution. Resolve charge, invoice, customer, account and subscription before affecting access. Cover a verified current full refund, partial and multiple refunds, an old invoice after replacement, conflicting identities, missing references, temporary lookup failure, retries and duplicate delivery. Verify actual database arguments and response handling. Preserve signature checks and recoverability.
- Exercise same-second disputes, stale events and reconciliation. Prove a failure cannot be silently acknowledged as recovered. Test stable first-failure evidence across distinct deliveries, first charge versus renewal, trial invoices and paid conversion. Use injected policies. Document any missing durable contract precisely.

### Mounted trial experience

- Connect the candidate entitlement evaluator to the real app, store, screens and mutation boundaries in an isolated, disabled-by-default testable mode. No query parameter, local storage switch or request field may grant entitlement. Use realistic synthetic server offers and a mocked checkout boundary. Do not collect card data in Block12.
- Mount registration, confirmation, sign-in, recovery, paywall, consent, Checkout return, portal, cancellation before conversion, paid conversion, payment failure, expiration, reactivation and complimentary access. Verify unchecked consent, clear recurring price, cadence, trial deadline, cancellation terms and explicit user action before Checkout. Verify existing users are never automatically enrolled.
- Exercise signed-out and restricted access on every route and delayed callback, including direct links, refresh, browser history, workout edits, logging, Stats, manual import, preview activation, AI generation and cloud sync. Preserve billing, recovery and account management as applicable. Explicitly test no permanent Free or guest access in the candidate. Keep current beta behavior and installed-client compatibility intact.
- Test same-account verified offline access, expiry while open and after restart, invalid clocks, missing limits, offline local-only capabilities and reconnect before remote actions. Unknown or contradictory evidence cannot grant privileges.

### Merge action

- Drive a controlled needs_merge result through AppStoreProvider. Require mergeState to exist, invoke resolveMerge('keep_local') unconditionally and verify the chosen account, persisted records after reopening IndexedDB, route, badge and outbox. Cover keep_cloud and cancellation separately. D11 must fail if the intended action never runs. Never re-enable automatic guest promotion.

## 2. Finish the remaining web reliability work

- Recheck every Section 169 and 171 reproduction through the actual entry point. Include ineligible session transitions, password recovery without workspace access, sign-out errors from both modal actions, rapid account switches, stale async work and device-data preservation.
- Require positive evidence for backup claims. Test edits while acknowledgments are held, draft changes across a restart, unsent active and archived plans, partial snapshots, unresolved conflicts and dead letters. Recheck equivalent restore, malformed snapshots, 20-plan limit, explicit replacement and cancellation during each transaction. Verify activation rollback, concurrent enqueue, restart after acknowledgment and distinct subsequent activations. Assert exact account, plan ID, queue contents and RPC counts.
- Check the production candidate against the approved four-consecutive-week contract and critical user journeys. Preserve historical free_copy_paste origins, local exercise history, existing backups and the independently accepted fixes. Keep guest migration, account import UI, exercise-history cloud sync, Issue 15 and unrelated security backlog work deferred.

## 3. Complete Phase 2 verification work beyond Phase 2A

- Inspect integration Tests 1–5 and the existing local safety checks. Prepare CI-runnable tests for both directions of cross-account isolation, RLS, Edge request routing, quota concurrency, sustained demand, lease expiry under load, failed generation, duplicate commits, trial-to-paid transitions and entitlement changes while a request is in flight. Preserve existing rollback and isolation assertions. Exercise offline doubles now and label real stack results separately.
- Build the runbook for combined 0006–0008 and Edge tests, including prerequisites, exact commands, synthetic fixtures, expected outcomes, isolation checks, rollback, cleanup and failure evidence. Previously approved disposable runs have ended. Obtain separate explicit owner approval before starting Docker, Supabase or executing SQL. Do not promote drafts to run a test. Keep hosted gateway, TLS and live provider checks separately gated.
- Use an existing local browser harness and synthetic data in an isolated profile if available. Block outbound provider calls. Record desktop and phone viewport results for onboarding, offline reload, queued edits, reconnect, activation, backup, account switching, cancellation, deletion with mocks, and retention of legacy guest data. Check built PWA reload behavior, navigation, accessibility, forms, errors, loading and recovery. Record actual browser observations independently of mounted tests. If unavailable, supply the runnable checklist and precise blocker.
- Compare each screen to the design's Critical User Journeys. Fix reproducible Phase 2 defects and misleading copy. Document public versus server-only variables, missing configuration and phone-beta differences in .env.example and project documentation using placeholders only. Keep real environment files, secrets, production configuration, headers and the deployed beta untouched. Record any remaining configuration work for approval.

## 4. Scope and verification

Work on the relevant web source, shared services, Edge handlers, tests, local test harnesses and project documentation. Keep changes focused. No edits to pinned artifacts or SQL, dependency or lockfile changes, installs, live provider calls, existing user records, deployments, Git history changes, merges or Phase 3 work. No actual billing or trial activation.

Preserve the approved email/password, card-up-front, explicit consent and 14-day trial offer with recurring billing unless canceled. Keep pricing, cadence, AI limits, offline window, payment-failure policies, expired capabilities, existing account transitions, import policy, taxes and identity retention as owner decisions. Use explicit test values only. Complete all policy-independent work.

Add permanent failing-first behavioral tests, fix each cause and test neighboring edge cases. Do not remove controls, loosen thresholds, extend timeouts to conceal races, or skip the action under test. Report failures and retries. Use SUPABASE_LIVE_TEST=false, cached tools and the existing Deno cache. Keep temporary work on D: and clean up only your own disposable outputs.

After the final source edits, run the affected race and recovery suites five consecutive times and all of the following.

~~~powershell
npm.cmd run typecheck
npm.cmd run lint
npm.cmd run check:deno
npm.cmd run test:deno:schema
npm.cmd run test:deno:unit
npm.cmd run test:coverage
npm.cmd run test:coverage
npm.cmd run test:coverage
npm.cmd run build
npm.cmd run build:beta
git diff --check
~~~

Require zero type errors, lint warnings and unhandled rejections. Preserve at least 85% overall frontend branch coverage, 90% in localBackup.ts and 85% in each gated Deno module. Recheck all 27 hashes and whitespace in new files.

## Final handoff for Codex

Provide a full Phase 2 matrix with one row per requirement, exact source and test paths, evidence, status, remaining blocker and next action. Include changed and untracked files, actual gate totals, failed attempts, browser results, integration commands, remaining owner decisions and separate approval requests. Distinguish mock, browser, disposable database and hosted evidence. Preserve reproducible evidence without secrets.

Stop when all authorized work has been exhausted. If any required acceptance criterion is unverified, mark Phase 2 open with the precise reason. Reserve independent sign-off for Codex.
