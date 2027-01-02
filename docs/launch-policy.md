# Block12 Pro — Owner-Approved Production Policy

**Approved:** January 1, 2027 (Section 188).
**Launch status:** Policy approved and wired locally. Paid launch remains on hold pending independent Codex Lead Engineer review, isolated Docker DB+Edge verification (`0001`–`0010` + rollbacks), staging setup, and real-device QA.

## 1. Approved Commercial & Operational Parameters

| Policy area | Owner decision | Production Edge Function env var |
|---|---|---|
| Offer ID | `block12_pro_14d_monthly_v1` | `BLOCK12_CHECKOUT_OFFER_ID=block12_pro_14d_monthly_v1` |
| Terms version | `2027-01-01-v1` | `BLOCK12_CHECKOUT_TERMS_VERSION=2027-01-01-v1` |
| Recurring price | **$9.99 / month** (USD, tax-exclusive) | `BLOCK12_CHECKOUT_CURRENCY=usd`, `BLOCK12_CHECKOUT_RECURRING_AMOUNT_MINOR=999`, `BLOCK12_CHECKOUT_BILLING_INTERVAL=month` |
| Trial offer | 14-day trial, payment card required upfront (`payment_method_collection: 'always'`), explicit unchecked recurring consent | Enforced in `validateCheckoutAttemptRequest` / `stripe-billing` |
| Sales tax / VAT | **Stripe Automatic Tax enabled (exclusive)**; billing address collected automatically at Checkout | `BLOCK12_STRIPE_AUTOMATIC_TAX=true` |
| Trial AI allowance | **1** AI 4-week plan generation during the 14-day trial | `BLOCK12_TRIAL_AI_ALLOWANCE=1` |
| Paid / comped AI allowance | **3** AI 4-week plan generations per billing cycle | `BLOCK12_PAID_AI_ALLOWANCE=3` |
| Renewal failure grace period | **0 seconds** — immediately pause Pro access until payment succeeds (0 offline usage, 0 AI usage) | `BLOCK12_RENEWAL_GRACE_SECONDS=0` |
| First-payment failure | **0 seconds** — no grace period | Enforced in `stripe-webhook` (`classifyPaymentFailure`) |
| Offline cold-start validity | **30 days** (`2,592,000,000 ms`) for offline workout viewing & logging when payment succeeded (still bounded by `accessExpiresAtMs`). AI generation and cloud sync remain online-only. Payment failure / expiry clears cached entitlement immediately (0 offline usage, 0 AI usage). | `BLOCK12_OFFLINE_VALIDITY_MS=2592000000` |
| Trial redemption ledger retention | **Indefinite** — retain HMAC hashes in `private.trial_redemptions` (never purged by `private.run_ttl_cleanup()`). | Enforced in `0009` / `0010` migrations |
| Returning / deleted-and-recreated accounts | Block second free trial and offer **immediate paid signup** with separate explicit immediate-charge consent (no automatic enrollment). | `BLOCK12_ALLOW_IMMEDIATE_PAID_NO_TRIAL=true` |
| Complimentary tester list | **Empty at launch** (`private.comped_emails` has 0 initial rows); owner may add emails later via Supabase Table Editor. | `private.comped_emails` |
| Existing accounts | Never auto-enroll or auto-charge existing accounts. | Enforced in `entitlementCandidate.ts` / `stripe-billing` |

## 2. Stripe Setup Alignment Notes

1. Create a recurring USD price in Stripe (`$9.99 / month`, `tax_behavior: 'exclusive'`) in Test Mode first, then Live Mode after staging sign-off.
2. Enable **Stripe Tax** (Automatic Tax) in the Stripe Dashboard with your business registrations / origin address before setting `BLOCK12_STRIPE_AUTOMATIC_TAX=true`.
3. `stripe-billing` sets `automatic_tax: { enabled: true }` and `customer_update: { address: 'auto' }` on Checkout Sessions only when `BLOCK12_STRIPE_AUTOMATIC_TAX=true`.
4. Immediate paid reactivation / post-deletion immediate paid signup omits `trial_period_days` (never sends `trial_period_days: 0`) and records `checkout_offer_type: 'immediate_paid'` so `stripe-webhook` does not insert a trial-redemption record for a non-trial purchase.
