# Block12 Stage 2 Production & Compliance Launch Checklist

Follow these steps before switching from Open Test Mode (`functions/api/generate-plan.ts`, removed in Stage 2) to full Stage 2 Pro billing, auth, and cloud sync:

## 1. Supabase Pro (\$25/month) & Database Migrations
1. Create a production Supabase project and upgrade it to **Supabase Pro** before public launch (prevents 7-day Free-tier inactivity pauses and enables daily backups + `pg_cron`).
2. Push migrations in order via Supabase CLI or SQL Editor:
   - `supabase/migrations/0001_core_tables_and_rls.sql`
   - `supabase/migrations/0002_rpcs_and_ttl_cron.sql`
3. Confirm in **Database → Extensions** that `pg_cron` is enabled so `block12_ttl_cleanup` (`0 3 * * *`) purges expired idempotency/audit/webhook rows.
4. Confirm `private` is **not** listed under **Settings → API → Exposed schemas** (only `public` and `graphql_public`).

## 2. Free Comped Tester Allowlist (`private.comped_emails`)
To grant someone free Pro access (still enforcing the **3 AI plans per UTC calendar month** cap):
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
1. In **Stripe Dashboard → Product Catalog**, create **Block12 Pro** with one **recurring monthly Price** and copy its `price_...` ID into `STRIPE_PRO_MONTHLY_PRICE_ID`.
2. Enable **Stripe Customer Portal** (allow users to view invoices and cancel subscription).
3. Create a **Stripe Webhook endpoint** pointing to:
   `https://<your-supabase-ref>.supabase.co/functions/v1/stripe-webhook`
   Listen for events:
   - `checkout.session.completed`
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

Deploy all four Edge Functions (`--no-verify-jwt` because each handler checks `getUser(token)` internally):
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

## 8. Pre-Launch Smoke Test
Verify in order on staging/production:
1. Sign up with Turnstile -> receive 6-digit OTP email -> verify OTP (`"Wrong email? Edit & resend"` works).
2. Complete Stripe test Checkout -> land on `/pro/success?session_id=...` -> Pro status turns `active`.
3. Tap **Generate Plan with AI (1-Tap)** -> confirm 1 of 3 monthly credits consumed -> verify **Plan Preview** -> **Activate Plan** -> confirm **Backed up** badge.
4. Test `/delete-account` with fresh password/OTP (`< 5 min` `amr`) -> confirm Stripe subscription auto-cancels and user rows cascade.
