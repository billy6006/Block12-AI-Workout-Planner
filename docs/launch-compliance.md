# Block12 Stage 2 Production & Compliance Launch Checklist

**Release on hold.** Complete the isolated verification in [the database and Edge runbook](phase-2-db-edge-runbook.md), record the rollback results and obtain approval for the release candidate. Run the [browser and PWA checklist](phase-2-browser-checklist.md) against a configured staging build before live checkout.

## 1. Database release order

1. Confirm the production project, service plan, backup and restore procedure, and migration review. Rehearse deployment and rollback on staging.
2. Apply the approved baseline migrations in order and verify the recorded migration versions.

   - `0001_core_tables_and_rls.sql`
   - `0002_rpcs_and_ttl_cron.sql`
   - `0003_issue6_bind_idempotency_and_transactional_commit.sql`
   - `0004_hc04_atomic_sync_plan_activation.sql`
   - `0005_active_plan_ownership_fk.sql`

   Keep `0006_checkout_attempts.sql`, `0007_subscription_ownership.sql` and `0008_subscription_ordering.sql` in `supabase/drafts/` until separately approved. Confirm the 0006 Procedure E release timing evidence. After approval promote the reviewed forward scripts only, in that order. Coordinate the ordered Edge cutover with 0008 because the legacy subscription writer cannot update existing rows under the new contract. Stop on any partial cutover.

3. Confirm in **Database → Extensions** that `pg_cron` is enabled so `block12_ttl_cleanup` (`0 3 * * *`) purges expired idempotency/audit/webhook rows.
4. Confirm `private` is **not** listed under **Settings → API → Exposed schemas** (only `public` and `graphql_public`).

## 2. Complimentary tester access

Obtain approval for the complimentary list and quota policy before making changes. Existing accounts retain their records. Never start a trial or charge an existing account automatically.

1. Open **Supabase Dashboard → Table Editor**, switch schema dropdown to **`private`**, and open **`comped_emails`**.
2. Insert a row with lowercase trimmed `email` (e.g., `coach@example.com`) and an optional `note`.
3. Note: The user must sign up and complete the **6-digit email verification OTP** before comped Pro activates.

## 3. Custom Paid SMTP & 6-Digit Email OTP
1. Configure a paid transactional SMTP provider (Resend paid tier or Postmark) under **Authentication → SMTP Settings** so you are not capped at 100 emails/day.
2. Set **Sender Name** to `Block12` and **Sender Email** to your verified domain address.
3. Upload the two 6-digit OTP email templates:
   - **Confirm signup:** `supabase/templates/confirm_signup_otp.html`
   - **Reset password:** `supabase/templates/recovery_otp.html`
4. Ensure **Enable email confirmations** is ON (`enable_confirmations = true`) and **Site URL** / **Redirect URLs** match `https://block12-ai-workout-planner.pages.dev`.

## 4. Cloudflare Turnstile Bot Protection
1. In **Cloudflare Dashboard → Turnstile**, create a widget for:
   - `block12-ai-workout-planner.pages.dev` (plus your custom domain if added, and `localhost` for dev).
2. Enable **Attack Protection / Bot Protection** in **Supabase Dashboard → Authentication → Bot and Abuse Protection**, choose **Cloudflare Turnstile**, and paste the **Turnstile Secret Key**.
3. Copy the **Turnstile Site Key** into Cloudflare Pages as `VITE_TURNSTILE_SITE_KEY`.

## 5. Stripe Billing (Test Mode -> Live Mode)
1. In Stripe test mode, create the approved recurring price matching [launch-policy.md](launch-policy.md): **$9.99 / month USD** (`999` minor units, `month`, `tax_behavior: 'exclusive'`), offer ID `block12_pro_14d_monthly_v1`, terms version `2027-01-01-v1`. Enable **Stripe Tax** (Automatic Tax) and configure your origin address / tax registrations before enabling `BLOCK12_STRIPE_AUTOMATIC_TAX=true`. Check the displayed amount at checkout. Use the corresponding live price only after approval.
2. Enable **Stripe Customer Portal** (allow users to view invoices and cancel subscription).
3. Create a **Stripe Webhook endpoint** pointing to:
   `https://<your-supabase-ref>.supabase.co/functions/v1/stripe-webhook`
   Listen for events:
   - `checkout.session.completed`
   - `checkout.session.expired`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `invoice.paid`
   - `invoice.payment_failed`
   - `charge.refunded`
4. Copy the webhook signing secret (`whsec_...`) into Supabase Edge Function secret `STRIPE_WEBHOOK_SECRET`.

## 6. Supabase Edge Function Secrets & Deploy
Set these secrets in Supabase (`supabase secrets set ...`) — never commit any of them:
- `GEMINI_API_KEY` (your Google AI Studio `AQ.` / `AIza` key)
- `GEMINI_MODEL=gemini-flash-latest`
- `STRIPE_SECRET_KEY`
- `STRIPE_PRO_MONTHLY_PRICE_ID`
- `STRIPE_WEBHOOK_SECRET`
- `BILLING_HASH_HMAC_SECRET` (random 32+ byte hex secret)
- `ALLOWED_WEB_ORIGINS=https://block12-ai-workout-planner.pages.dev`

### Ordered checkout settings

Owner-approved production values are recorded in [launch-policy.md](launch-policy.md):

| Server setting | Approved production value / verification |
|---|---|
| `BLOCK12_CHECKOUT_OFFER_ID`, `BLOCK12_CHECKOUT_TERMS_VERSION` | `block12_pro_14d_monthly_v1`, `2027-01-01-v1` (match consent screen) |
| `BLOCK12_CHECKOUT_CURRENCY`, `BLOCK12_CHECKOUT_RECURRING_AMOUNT_MINOR`, `BLOCK12_CHECKOUT_BILLING_INTERVAL` | `usd`, `999`, `month` (match `STRIPE_PRO_MONTHLY_PRICE_ID`, tax-exclusive) |
| `BLOCK12_TRIAL_AI_ALLOWANCE`, `BLOCK12_PAID_AI_ALLOWANCE` | `1` (14-day trial), `3` (paid / comped cycle) |
| `BLOCK12_OFFLINE_VALIDITY_MS` | `2592000000` (30 days for offline workout viewing/logging after verified payment; 0 on payment failure) |
| `BLOCK12_RENEWAL_GRACE_SECONDS` | `0` (immediate pause on payment failure; 0 offline usage, 0 AI usage) |
| `BLOCK12_STRIPE_AUTOMATIC_TAX` | `true` (enables Stripe Automatic Tax + `customer_update: { address: 'auto' }` on Checkout) |
| `BLOCK12_ALLOW_IMMEDIATE_PAID_NO_TRIAL` | `true` (blocks second trial on deleted/recreated accounts; offers immediate paid signup with separate consent) |

Any populated ordered-subscription `BLOCK12_*` setting selects ordered mode. Keep the server configuration consistent across handlers and verify `action=access` before serving the subscription build. A missing offer or required allowance must leave checkout unavailable in the app. An unconfigured server still has legacy behavior.

Run the deployment commands only for an explicitly approved environment and release window.

```bash
supabase functions deploy generate-plan --no-verify-jwt
supabase functions deploy stripe-billing --no-verify-jwt
supabase functions deploy stripe-webhook --no-verify-jwt
supabase functions deploy delete-account --no-verify-jwt
```

## 7. Cloudflare Pages Environment Variables
In **Cloudflare Pages → Settings → Environment variables** (Production):
- `NODE_VERSION` = `22`
- `VITE_SUPABASE_URL` = `https://<your-supabase-ref>.supabase.co`
- `VITE_SUPABASE_ANON_KEY` = `<your-supabase-anon-key>`
- `VITE_TURNSTILE_SITE_KEY` = `<your-turnstile-site-key>`
- Remove the old test `GEMINI_API_KEY` from Cloudflare Pages once `functions/api/generate-plan.ts` is retired.

### Subscription build selection

- Use `npm run build:subscription` and publish `dist-subscription/` for the approved web build. Use `npm run build:phone:subscription` and `phone-subscription/` for configured mobile QA.
- The default build retains the legacy flow. The separate `build:beta` output strips configuration. Neither is the trial-only release.
- Verify configured origins, authentication, email delivery, Turnstile, CSP, hosted gateway, TLS and installed PWA updates on staging. Obtain sign-off on launch documents, dependencies, support, monitoring and rollback before production.

## 8. Pre-launch smoke tests

1. Register by email and password. Verify the confirmation code, resend, sign-out and recovery.
2. Verify that declining consent makes no purchase. An eligible account must supply a card and explicitly accept the 14-day trial and recurring amount. Check successful browser return, closing the browser before return, duplicate events, session expiry, cancellation before conversion and paid reactivation with new immediate-charge consent.
3. Verify the 4-week plan generator, quota usage, preview, activation, backup, payment failure, refunds, expiry and retention of local history.
4. Test `/delete-account` with fresh password/OTP (`< 5 min` `amr`) -> confirm Stripe subscription auto-cancels and user rows cascade.
