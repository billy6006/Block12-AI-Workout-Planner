# Block12 Phase 2 — Local Browser & PWA Verification Checklist

> **Partial browser results (Section 181)** - Edge 159.0.4402.78 reopened the integrated phone-beta shell at 1280 x 800 with the loopback server stopped after worker installation. The screen showed Account Sign-In Unavailable. In a separate synthetic build, Edge exercised intake, four-week import, activation, set logging, calendar focus and Escape, Stats, Settings and restart at 320, 375, 390 and 1280 CSS pixels wide. The logged weight and running timer survived all four restarts. Keep the checks below open for the configured application and installed PWA.

> **Environment status (Section 174)** - Chrome failed during headless startup and Edge timed out during navigation in isolated profiles. Playwright and Puppeteer are unavailable in the workspace. Browser and installed PWA verification remain open. Run this checklist with synthetic accounts and external provider calls blocked. Record browser, viewport, build, steps, expected and observed results for each case.

## Desktop & Phone Viewport Checklist (`390×844` and `1280×800`)
- [ ] With test email and Turnstile configured, enter a six-digit signup code with a leading zero. Repeat with a fresh code after resend and after reopening the app. Confirm onboarding starts only after verification.
- [ ] Request a reset code, try an expired code, resend and enter the latest code. Confirm the new password form opens, the recovery query clears after saving and the updated password works. Also exercise the recovery link flow.
- [ ] **Onboarding & Mandatory Account:** Signed-out root `/` shows Sign In / Create Account / Forgot Password (zero guest entry in account build); direct navigation to `/plan`, `/stats`, `/settings`, `/intake`, `/pro` redirects to `/`.
- [ ] **Email Confirmation & Recovery:** `/auth?type=recovery` renders New Password without loading account workspace data or calling quota RPC; query clears after password update.
- [ ] **4-Week Intake & Activation:** Complete 9-step intake, verify exact 4 consecutive weeks on `/preview` and `/plan`.
- [ ] **Offline Reload & Queued Edits:** Disable network in DevTools → reload built PWA (`dist/` and `phone-beta/`) → verify cached shell loads, logged sets persist, edits queue without data loss.
- [ ] **Reconnect & Sync Badge Accuracy:** Re-enable network → verify truthful badge transitions (`pending_sync` → `backed_up` only when verified, `sync_failed` on dead-letter, `local_only` on unsent draft/plan).
- [ ] **Account Switching & Sign-Out Truthfulness:** Switch `A → B → A` → verify zero cross-account form/plan leakage; trigger sign-out error → verify inline error alert (not unsynced-work modal) and retry path.
- [ ] **Legacy Guest Retention:** Verify existing guest data under `guest` scope remains untouched when signing in as an account user.
- [ ] **Accessibility & Error States:** Check focus order, `role="alert"` announcements, loading indicators, and recovery controls on failed workspace load and failed workout saves.

## Section 182 subscription builds — pending configured QA

Use the configured web and phone subscription builds on separate staging origins. Record browser, device, build, install state and actual result for each run. Keep synthetic prices separate from commercial approval.

- [ ] First launch with a missing offer or unavailable verification shows retry and sign-out without checkout. Verify successful retry.
- [ ] On the subscription screen, simulate a temporary sign-out failure. Confirm the alert is announced, the account stays visible and a second attempt returns to the welcome screen.
- [ ] Confirm the offer, upfront card, unchecked box, trial duration, renewal amount and cancellation copy. A change of terms resets consent.
- [ ] Check return to the same account after startup and manual retry. Close a second checkout before browser return and verify webhook-only activation.
- [ ] After Checkout confirms, delay membership access or return an unavailable result. Confirm the return page stays open with a retry button and no second offer. Restore access and retry in the same tab. Expect one session reconciliation, two access reads and the correct membership screen.
- [ ] Check provider expiry after abandonment. A fresh checkout requires deliberate consent. Existing paid users must see neither a second trial nor an automatic charge.
- [ ] Verify paid restart shows the immediate amount, active membership opens the portal, and cancellation and payment failures match approved policy.
- [ ] Verify generation counts after each plan, local history after expiry and reactivation, offline limits, cold start and installed PWA update. Record any discrepancy between UI and server quotas.
