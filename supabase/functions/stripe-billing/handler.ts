import type { User } from '@supabase/supabase-js';
import type Stripe from 'stripe';
import {
  orderedBillingEnabled,
  validateCheckoutAttemptRequest,
  type CheckoutOfferPolicy,
} from '../_shared/billingPolicy.ts';
import {
  createOrderedSubscriptionRpcDeps,
  createRateLimitChecker,
  createServiceClient,
  createStripeClient,
  createSubscriptionRpcDeps,
  handleOptions,
  hmacSha256Hex,
  jsonResponse,
  mapStripeSubscription,
  readLimitedText,
  reconcileExistingSubscription,
  requireBillingHashSecret,
  resolveAllowedOrigin,
  SubscriptionDatabaseError,
  verifySubscriptionMatchesPrice,
  verifyUserJwt,
  type OrderedSubscriptionRpcDeps,
  type RateLimitCheckFn,
  type SubscriptionDeps,
} from '../_shared/runtime.ts';

const COOLDOWN_MS = 60_000;
const MAX_BILLING_REQUEST_BYTES = 16_384;

function extractStripeId(field: string | { id?: string } | null | undefined): string | null {
  if (typeof field === 'string') {
    const trimmed = field.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (field && typeof field === 'object' && typeof field.id === 'string') {
    const trimmed = field.id.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function unixSecondsToIso(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    return null;
  }
  const ms = value * 1000;
  if (!Number.isSafeInteger(ms)) return null;
  const iso = new Date(ms).toISOString();
  return iso;
}

function mapOrderedStripeStatus(status: unknown): 'active' | 'expired' | 'deferred' {
  if (status === 'active' || status === 'trialing') return 'active';
  if (status === 'canceled' || status === 'incomplete_expired') return 'expired';
  return 'deferred';
}

function isValidCheckoutOffer(
  offer: Required<CheckoutOfferPolicy> & { stripePriceId: string },
  priceId: string
): boolean {
  return (
    Boolean(priceId) &&
    offer.stripePriceId === priceId &&
    offer.trialDays === 14 &&
    offer.requiresCardUpfront === true &&
    Boolean(offer.offerId?.trim()) &&
    Boolean(offer.termsVersion?.trim()) &&
    typeof offer.currency === 'string' &&
    /^[a-z]{3}$/.test(offer.currency) &&
    Number.isSafeInteger(offer.recurringAmountMinor) &&
    offer.recurringAmountMinor > 0 &&
    (offer.billingInterval === 'month' || offer.billingInterval === 'year')
  );
}

export type CheckoutAttemptReserveResult =
  | {
      status: 'reserved';
      attemptId: string;
      providerIdempotencyKey: string;
      stripeCustomerId?: string | null;
    }
  | { status: 'reused_active'; attemptId: string; checkoutUrl: string; sessionId?: string }
  | {
      status: 'reused_open';
      attemptId: string;
      attemptStatus:
        | 'reserved'
        | 'provider_dispatching'
        | 'provider_uncertain'
        | 'session_created'
        | 'locally_abandoned';
      providerIdempotencyKey: string;
      stripeCustomerId: string | null;
      sessionId: string | null;
      checkoutUrl?: string | null;
    }
  | { status: 'reused_terminal' | 'conflict' | 'disputed'; outcome?: string; attemptId?: string };

export interface OrderedCheckoutAttemptDeps {
  checkTrialEligibility: (params: {
    userId: string;
    userEmail?: string | null;
    stripeCustomerId: string | null;
    offerId: string;
  }) => Promise<boolean>;
  reserveAttempt: (params: {
    userId: string;
    requestKey: string;
    offerId: string;
    priceId: string;
    termsVersion: string;
    trialDays: 14 | 0;
    paymentMethodCollection: 'always';
    consentChecked: true;
    stripeCustomerId: string | null;
    currency?: string;
    recurringAmountMinor?: number;
    billingInterval?: 'month' | 'year';
    replacesAttemptId?: string | null;
  }) => Promise<CheckoutAttemptReserveResult>;
  markDispatched: (params: {
    attemptId: string;
    userId: string;
    stripeCustomerId: string;
    providerIdempotencyKey: string;
  }) => Promise<{ ok: boolean; reason?: string }>;
  bindSession: (params: {
    attemptId: string;
    userId: string;
    stripeCustomerId: string;
    sessionId: string;
    checkoutUrl: string;
  }) => Promise<{ ok: boolean; alreadyCompleted?: boolean }>;
  transitionAttempt?: (params: {
    attemptId: string;
    userId: string;
    expectedStatus?: string;
    expectedSessionId?: string;
    toStatus:
      | 'provider_uncertain'
      | 'locally_abandoned'
      | 'reservation_expired'
      | 'creation_failed'
      | 'provider_expired'
      | 'provider_canceled';
    stripeCustomerId?: string | null;
    reason?: string;
  }) => Promise<{ ok: boolean }>;
  completeAttempt?: (params: {
    userId: string;
    sessionId: string;
    stripeCustomerId: string | null;
    attemptId?: string | null;
  }) => Promise<{ ok: boolean; outcome?: string; reconciliationRequired?: boolean }>;
  verifySessionAttempt?: (params: {
    userId: string;
    sessionId: string;
    stripeCustomerId: string | null;
    stripeSubscriptionId: string;
  }) => Promise<boolean>;
}

export type CheckoutSessionResult = { id: string; url: string } | string | null;

export interface StripeBillingDeps extends SubscriptionDeps {
  getEnv: (name: string) => string | undefined;
  verifyJwt: (authHeader: string | null) => Promise<{ ok: true; user: User } | { ok: false }>;
  createStripeCustomer: (email: string | undefined, userId: string, idempotencyKey?: string) => Promise<string>;
  createCheckoutSession: (params: {
    customerId: string;
    userId: string;
    priceId: string;
    successUrl: string;
    cancelUrl: string;
    trialDays?: 14;
    replacesSubscriptionId?: string;
    immediatePaid?: boolean;
    automaticTax?: boolean;
    paymentMethodCollection?: 'always';
    paymentMethodTypes?: ['card'];
    idempotencyKey?: string;
    attemptId?: string;
    offerId?: string;
    termsVersion?: string;
  }) => Promise<CheckoutSessionResult>;
  createPortalSession: (customerId: string, returnUrl: string) => Promise<string>;
  retrieveCheckoutSession: (sessionId: string) => Promise<Stripe.Checkout.Session>;
  retrieveSubscription: (subId: string) => Promise<Stripe.Subscription>;
  listCustomerSubscriptions: (customerId: string) => Promise<Stripe.Subscription[]>;
  nowMs?: () => number;
  orderedReconcile?: OrderedSubscriptionRpcDeps;
  checkoutOffer?: Required<CheckoutOfferPolicy> & { stripePriceId: string };
  checkoutAttempts?: OrderedCheckoutAttemptDeps;
  checkRateLimit?: RateLimitCheckFn;
  getQuotaUsage?: (params: {
    userId: string;
    billingRootHash: string;
    periodStart: string;
    quotaLimit: number;
  }) => Promise<{
    committedPlans: number;
    reservedPlans: number;
    usedPlans: number;
    remainingPlans: number;
  }>;
}

export async function handleStripeBillingRequest(
  req: Request,
  deps: StripeBillingDeps
): Promise<Response> {
  const allowedOrigins = deps.getEnv('ALLOWED_WEB_ORIGINS');
  if (req.method === 'OPTIONS') {
    return handleOptions(req, allowedOrigins);
  }
  if (req.method !== 'POST') {
    return jsonResponse(
      req,
      405,
      { error_code: 'method_not_allowed', message: 'Method not allowed.' },
      allowedOrigins
    );
  }

  const auth = await deps.verifyJwt(req.headers.get('authorization'));
  if (!auth.ok) {
    return jsonResponse(
      req,
      401,
      { error_code: 'unauthorized', message: 'Sign in required.' },
      allowedOrigins
    );
  }
  const user = auth.user;
  const origin = resolveAllowedOrigin(req, allowedOrigins);
  const nowMs = deps.nowMs ?? (() => Date.now());

  let body: {
    action?: unknown;
    immediateChargeConsent?: unknown;
    sessionId?: unknown;
    consentChecked?: unknown;
    requestKey?: unknown;
    termsVersion?: unknown;
    offerId?: unknown;
    trialEligible?: unknown;
    userId?: unknown;
    currency?: unknown;
    unitAmountCents?: unknown;
    recurringAmountMinor?: unknown;
    billingInterval?: unknown;
    priceId?: unknown;
    stripePriceId?: unknown;
    replacesAttemptId?: unknown;
  };
  const bodyRead = await readLimitedText(req, MAX_BILLING_REQUEST_BYTES);
  if (!bodyRead.ok) {
    return jsonResponse(
      req,
      413,
      { error_code: 'payload_too_large', message: 'Request payload exceeds 16 KB limit.' },
      allowedOrigins
    );
  }
  try {
    body = JSON.parse(bodyRead.text) as typeof body;
  } catch {
    return jsonResponse(
      req,
      400,
      { error_code: 'invalid_json', message: 'Request body must be valid JSON.' },
      allowedOrigins
    );
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse(
      req,
      400,
      { error_code: 'invalid_json', message: 'Request body must be a JSON object.' },
      allowedOrigins
    );
  }

  const action = typeof body.action === 'string' ? body.action : '';
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (sessionId && !/^[A-Za-z0-9_-]{4,255}$/.test(sessionId)) {
    return jsonResponse(
      req,
      400,
      { error_code: 'invalid_session_id', message: 'Checkout session identifier is invalid.' },
      allowedOrigins
    );
  }

  const isUnconfiguredOrderedAction = Boolean(
    deps.orderedReconcile &&
      (action === 'checkout' || action === 'reactivate' || action === 'access') &&
      (!deps.checkoutOffer || !deps.checkoutAttempts)
  );
  if (deps.checkRateLimit && !isUnconfiguredOrderedAction) {
    const limitByAction: Record<string, number> = {
      access: 30,
      reconcile: sessionId ? 15 : 20,
      checkout: 10,
      reactivate: 10,
      portal: 10,
    };
    const maxReq = limitByAction[action] ?? 20;
    const rl = await deps.checkRateLimit(`stripe-billing:${action || 'other'}:${user.id}`, maxReq, 60);
    if (!rl.allowed) {
      return jsonResponse(
        req,
        429,
        { error_code: 'rate_limited', message: 'Too many billing requests. Please wait a moment and try again.' },
        allowedOrigins,
        { 'Retry-After': String(rl.retryAfterSeconds ?? 60) }
      );
    }
  }

  if (action === 'reconcile' && !sessionId && deps.orderedReconcile) {
    const ordered = deps.orderedReconcile;
    const currentNowMs = nowMs();

    let initial;
    try {
      initial = await ordered.getOrderedSubscription(user.id);
    } catch (err) {
      if (err instanceof SubscriptionDatabaseError) {
        return jsonResponse(
          req,
          503,
          { error_code: 'subscription_unavailable', message: 'Unable to verify subscription state.' },
          allowedOrigins
        );
      }
      return jsonResponse(
        req,
        503,
        { error_code: 'subscription_unavailable', message: 'Unable to verify subscription state.' },
        allowedOrigins
      );
    }

    const postReadNowMs = nowMs();

    if (initial.is_comped) {
      const expMs = initial.effective_expires_at ? Date.parse(initial.effective_expires_at) : NaN;
      const startMs = initial.period_start ? Date.parse(initial.period_start) : NaN;
      if (!Number.isFinite(expMs) || !Number.isFinite(startMs) || startMs > postReadNowMs || expMs <= postReadNowMs) {
        return jsonResponse(
          req,
          503,
          { error_code: 'subscription_unavailable', message: 'Unable to verify subscription state.' },
          allowedOrigins
        );
      }
      return jsonResponse(
        req,
        200,
        { status: 'active', cached: true, is_comped: true },
        allowedOrigins
      );
    }

    if (!initial.found || !initial.stripe_customer_id || !initial.stripe_subscription_id) {
      return jsonResponse(req, 200, { status: 'none', cached: false }, allowedOrigins);
    }

    const syncedAtMs = initial.synced_at ? Date.parse(initial.synced_at) : NaN;
    const isFreshSyncedAt =
      Boolean(initial.synced_at) &&
      Number.isFinite(syncedAtMs) &&
      syncedAtMs <= postReadNowMs &&
      postReadNowMs - syncedAtMs < COOLDOWN_MS;
    const startAtMs = initial.period_start ? Date.parse(initial.period_start) : NaN;
    const expAtMs = initial.effective_expires_at ? Date.parse(initial.effective_expires_at) : NaN;
    const hasCurrentCachedEntitlement =
      initial.status === 'expired' ||
      ((initial.status === 'active' || initial.status === 'in_grace_period') &&
        Number.isFinite(startAtMs) &&
        startAtMs <= postReadNowMs &&
        Number.isFinite(expAtMs) &&
        expAtMs > postReadNowMs);

    if (!initial.needs_reconciliation && isFreshSyncedAt && hasCurrentCachedEntitlement) {
      return jsonResponse(
        req,
        200,
        { status: initial.status ?? 'expired', cached: true },
        allowedOrigins
      );
    }

    let deferralCode: 'reconciliation_deferred' | 'ownership_conflict' | 'provider_error' | null =
      null;
    let reusedInitial = false;
    const outcome = await reconcileExistingSubscription(user.id, {
      getOrderedSubscription: async (uid) => {
        if (!reusedInitial && uid === user.id) {
          reusedInitial = true;
          return initial;
        }
        return await ordered.getOrderedSubscription(uid);
      },
      reconcileSubscription: ordered.reconcileSubscription,
      nowIso: () => new Date(nowMs()).toISOString(),
      fetchProviderEvidence: async (ctx) => {
        let stripeSub: Stripe.Subscription;
        try {
          stripeSub = await deps.retrieveSubscription(ctx.stripeSubscriptionId);
        } catch {
          deferralCode = 'provider_error';
          throw new Error('provider_fetch_failed');
        }
        const subId = extractStripeId(stripeSub?.id);
        const custId = extractStripeId(stripeSub?.customer as string | { id?: string } | null);
        const metaUid =
          typeof stripeSub?.metadata?.supabase_user_id === 'string'
            ? stripeSub.metadata.supabase_user_id.trim()
            : '';
        if (
          !subId ||
          subId !== ctx.stripeSubscriptionId ||
          !custId ||
          custId !== ctx.stripeCustomerId ||
          (metaUid && metaUid !== ctx.userId) ||
          !verifySubscriptionMatchesPrice(stripeSub, deps.getEnv('STRIPE_PRO_MONTHLY_PRICE_ID'))
        ) {
          deferralCode = 'ownership_conflict';
          throw new Error('ownership_mismatch');
        }
        const mappedStatus = mapOrderedStripeStatus(stripeSub.status);
        if (mappedStatus === 'deferred' || typeof stripeSub.cancel_at_period_end !== 'boolean') {
          deferralCode = 'reconciliation_deferred';
          throw new Error('ambiguous_status');
        }
        const periodStart = unixSecondsToIso(stripeSub.current_period_start);
        const periodEnd = unixSecondsToIso(stripeSub.current_period_end);
        const checkNowMs = nowMs();
        const psMs = periodStart ? Date.parse(periodStart) : NaN;
        if (
          mappedStatus === 'active' &&
          (!Number.isFinite(psMs) || psMs > checkNowMs)
        ) {
          deferralCode = 'reconciliation_deferred';
          throw new Error('future_period_start');
        }
        const billingRootHash = await hmacSha256Hex(
          requireBillingHashSecret(deps.getEnv('BILLING_HASH_HMAC_SECRET')),
          subId
        );
        return {
          stripeCustomerId: custId,
          stripeSubscriptionId: subId,
          status: mappedStatus,
          cancelAtPeriodEnd: stripeSub.cancel_at_period_end,
          periodStart,
          periodEnd,
          effectiveExpiresAt: periodEnd,
          billingRootHash,
          providerEventCreated: null,
        };
      },
    });

    if (outcome.ok) {
      if (outcome.outcome === 'comped') {
        return jsonResponse(
          req,
          200,
          { status: 'active', cached: true, is_comped: true },
          allowedOrigins
        );
      }
      return jsonResponse(req, 200, { status: outcome.status, cached: false }, allowedOrigins);
    }

    if (deferralCode === 'reconciliation_deferred') {
      return jsonResponse(
        req,
        503,
        { error_code: 'reconciliation_deferred', message: 'Subscription status requires authoritative verification.' },
        allowedOrigins
      );
    }
    if (
      deferralCode === 'ownership_conflict' ||
      outcome.reason === 'customer_mismatch' ||
      outcome.reason === 'subscription_mismatch' ||
      outcome.reason === 'ownership_conflict'
    ) {
      return jsonResponse(
        req,
        409,
        { error_code: 'ownership_conflict', message: 'Subscription ownership could not be verified.' },
        allowedOrigins
      );
    }
    return jsonResponse(
      req,
      503,
      { error_code: 'reconciliation_failed', message: 'Unable to reconcile subscription state.' },
      allowedOrigins
    );
  }

  // Package B2: Ordered checkout bootstrap (expectedRevision=0 ONLY for absent rows; preserve customer-only rows).
  if (action === 'access') {
    const unavailable = () => jsonResponse(req, 503, {
      error_code: 'access_unavailable', message: 'Subscription verification is unavailable. Please retry.',
    }, allowedOrigins);
    const { orderedReconcile, checkoutOffer: offer, checkoutAttempts } = deps;
    const priceId = deps.getEnv('STRIPE_PRO_MONTHLY_PRICE_ID')?.trim() ?? '';
    if (!orderedReconcile || !offer || !checkoutAttempts || !isValidCheckoutOffer(offer, priceId)) {
      return unavailable();
    }
    try {
      const readPolicy = (key: string) => {
        const raw = deps.getEnv(key)?.trim() ?? '';
        if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error('Missing policy');
        return Number(raw);
      };
      const trialAiAllowance = readPolicy('BLOCK12_TRIAL_AI_ALLOWANCE');
      const paidAiAllowance = readPolicy('BLOCK12_PAID_AI_ALLOWANCE');
      const offlineMaxValidityMs = readPolicy('BLOCK12_OFFLINE_VALIDITY_MS');
      const state = await orderedReconcile.getOrderedSubscription(user.id);
      if (state.needs_reconciliation) return unavailable();
      const now = nowMs();
      const customer = state.stripe_customer_id ?? null;
      const subscription = state.stripe_subscription_id;
      const startMs = Date.parse(state.period_start ?? '');
      const expiry = Date.parse(state.effective_expires_at ?? '');
      let phase = 'no_subscription';
      let checkoutKind: 'trial' | 'reactivate' | null = null;
      let accessExpiresAtMs: number | null = null;
      if (state.is_comped) {
        if (!(startMs <= now && expiry > now)) return unavailable();
        phase = 'comped';
        accessExpiresAtMs = expiry;
      } else if (subscription && customer) {
        const sub = await deps.retrieveSubscription(subscription);
        const metaUid =
          typeof sub.metadata?.supabase_user_id === 'string'
            ? sub.metadata.supabase_user_id.trim()
            : '';
        if (
          sub.id !== subscription ||
          extractStripeId(sub.customer) !== customer ||
          (metaUid && metaUid !== user.id) ||
          !verifySubscriptionMatchesPrice(sub, priceId)
        ) {
          return unavailable();
        }
        if (sub.status === 'canceled' || sub.status === 'incomplete_expired') {
          phase = 'expired';
          if (state.status === 'expired') checkoutKind = 'reactivate';
        } else if (state.status === 'in_grace_period' && sub.status === 'past_due' && expiry > now) {
          phase = 'in_grace_period';
          accessExpiresAtMs = expiry;
        } else if (state.status === 'active' && (sub.status === 'active' || sub.status === 'trialing')) {
          if (
            !Number.isSafeInteger(sub.current_period_start) ||
            sub.current_period_start <= 0 ||
            !Number.isSafeInteger(sub.current_period_end) ||
            sub.current_period_end <= sub.current_period_start
          ) {
            return unavailable();
          }
          if (
            startMs <= now &&
            sub.current_period_start * 1000 <= now &&
            Math.min(expiry, sub.current_period_end * 1000) > now
          ) {
            phase = sub.status === 'trialing' ? 'trialing' : 'active_paid';
            accessExpiresAtMs = Math.min(expiry, sub.current_period_end * 1000);
          } else {
            phase = 'past_due_blocked';
          }
        } else {
          phase = 'past_due_blocked';
        }
      } else if (await checkoutAttempts.checkTrialEligibility({
        userId: user.id, userEmail: user.email ?? null, stripeCustomerId: customer, offerId: offer.offerId,
      })) {
        checkoutKind = 'trial';
      } else if (
        deps.getEnv('BLOCK12_ALLOW_IMMEDIATE_PAID_NO_TRIAL')?.trim().toLowerCase() === 'true' &&
        (!state.found || (!state.stripe_subscription_id && (state.last_event_created ?? 0) === 0))
      ) {
        phase = 'expired';
        checkoutKind = 'reactivate';
        accessExpiresAtMs = null;
      } else {
        return unavailable();
      }
      const entitled =
        phase === 'trialing' ||
        phase === 'active_paid' ||
        phase === 'comped' ||
        phase === 'in_grace_period';
      const aiPlansAllowance = !entitled
        ? 0
        : phase === 'trialing'
          ? trialAiAllowance
          : paidAiAllowance;
      let aiPlansUsed = 0;
      let aiPlansRemaining = 0;
      if (entitled && deps.getQuotaUsage) {
        if (!state.billing_root_hash?.trim() || !state.period_start?.trim()) {
          return unavailable();
        }
        const usage = await deps.getQuotaUsage({
          userId: user.id,
          billingRootHash: state.billing_root_hash,
          periodStart: state.period_start,
          quotaLimit: aiPlansAllowance,
        });
        if (!Number.isSafeInteger(usage.usedPlans) || usage.usedPlans < 0) {
          return unavailable();
        }
        aiPlansUsed = usage.usedPlans;
        aiPlansRemaining = Math.max(0, aiPlansAllowance - aiPlansUsed);
      }
      return jsonResponse(req, 200, {
        userId: user.id, phase, checkoutKind, accessExpiresAtMs, hasCustomer: Boolean(customer),
        aiPlansAllowance,
        ...(entitled && deps.getQuotaUsage ? { aiPlansUsed, aiPlansRemaining } : !entitled ? { aiPlansUsed: 0, aiPlansRemaining: 0 } : {}),
        offer: { offerId: offer.offerId, termsVersion: offer.termsVersion, currency: offer.currency,
          billingInterval: offer.billingInterval, unitAmountCents: offer.recurringAmountMinor,
          trialAiAllowance, paidAiAllowance, offlineMaxValidityMs },
      }, allowedOrigins);
    } catch {
      return unavailable();
    }
  }

  const paidReturn = action === 'reactivate';
  if (paidReturn && (!deps.orderedReconcile || body.immediateChargeConsent !== true)) {
    return jsonResponse(req, 400, { error_code: 'paid_consent_required', message: 'Confirm the immediate charge separately.' }, allowedOrigins);
  }
  if ((action === 'checkout' || paidReturn) && deps.orderedReconcile) {
    const ordered = deps.orderedReconcile;
    const currentNowMs = nowMs();
    if (body.consentChecked !== true) {
      return jsonResponse(
        req,
        400,
        { error_code: 'consent_required', message: 'Explicit recurring billing consent is required.' },
        allowedOrigins
      );
    }
    if (!deps.checkoutOffer || !deps.checkoutAttempts) {
      return jsonResponse(
        req,
        503,
        { error_code: 'checkout_not_configured', message: 'Ordered checkout policy and adapter must be configured.' },
        allowedOrigins
      );
    }
    const checkoutOffer = deps.checkoutOffer;
    const checkoutAttempts = deps.checkoutAttempts;
    const priceId = deps.getEnv('STRIPE_PRO_MONTHLY_PRICE_ID')?.trim();
    if (!priceId) {
      return jsonResponse(
        req,
        503,
        { error_code: 'missing_price_id', message: 'Stripe price ID not configured.' },
        allowedOrigins
      );
    }
    let initial;
    try {
      initial = await ordered.getOrderedSubscription(user.id);
    } catch {
      return jsonResponse(
        req,
        503,
        { error_code: 'subscription_unavailable', message: 'Unable to verify subscription state.' },
        allowedOrigins
      );
    }
    if (initial.needs_reconciliation) {
      return jsonResponse(
        req,
        409,
        { error_code: 'reconciliation_required', message: 'Subscription status must be reconciled before checkout.' },
        allowedOrigins
      );
    }
    const active = Boolean(
      initial.found &&
        (initial.is_comped ||
          (!initial.needs_reconciliation &&
            (initial.status === 'active' || initial.status === 'in_grace_period') &&
            initial.effective_expires_at &&
            Date.parse(initial.effective_expires_at) > currentNowMs))
    );
    if (active) {
      return jsonResponse(
        req,
        409,
        { error_code: 'already_subscribed', message: 'Your account already has active Pro access.' },
        allowedOrigins
      );
    }

    if (!isValidCheckoutOffer(checkoutOffer, priceId)) {
      return jsonResponse(req, 503, { error_code: 'checkout_not_configured', message: 'Checkout terms are unavailable.' }, allowedOrigins);
    }
    if (
      body.userId !== user.id || body.currency !== checkoutOffer.currency ||
      body.unitAmountCents !== checkoutOffer.recurringAmountMinor || body.billingInterval !== checkoutOffer.billingInterval ||
      (body.recurringAmountMinor !== undefined && body.recurringAmountMinor !== body.unitAmountCents) ||
      (body.priceId !== undefined && body.priceId !== priceId) ||
      (body.stripePriceId !== undefined && body.stripePriceId !== priceId)
    ) {
      return jsonResponse(req, 400, { error_code: 'invalid_offer', message: 'Review the current offer and try again.' }, allowedOrigins);
    }

    // Never trust client body.trialEligible — require trusted server eligibility BEFORE any side effects.
    let serverTrialEligible: boolean;
    try {
      serverTrialEligible = await checkoutAttempts.checkTrialEligibility({
        userId: user.id,
        userEmail: user.email ?? null,
        stripeCustomerId: initial.stripe_customer_id ?? null,
        offerId: checkoutOffer.offerId,
      });
    } catch {
      return jsonResponse(
        req,
        503,
        { error_code: 'eligibility_unavailable', message: 'Unable to verify trial eligibility.' },
        allowedOrigins
      );
    }

    const requestKey = typeof body.requestKey === 'string' ? body.requestKey.trim() : '';
    const check = validateCheckoutAttemptRequest(
      {
        userId: user.id,
        requestKey,
        consentChecked: true,
        termsVersion: typeof body.termsVersion === 'string' ? body.termsVersion : '',
        trialEligible: serverTrialEligible === true,
        currency: body.currency,
        recurringAmountMinor: body.unitAmountCents,
        billingInterval: checkoutOffer.billingInterval,
        offerId: typeof body.offerId === 'string' ? body.offerId : '',
      },
      checkoutOffer
    );
    if (!check.ok && !(paidReturn && check.reason === 'trial_not_eligible')) {
      return jsonResponse(
        req,
        check.reason === 'trial_not_eligible' ? 409 : 400,
        { error_code: check.reason, message: 'Checkout request did not pass offer/consent checks.' },
        allowedOrigins
      );
    }

    const allowImmediatePaidNoTrial =
      deps.getEnv('BLOCK12_ALLOW_IMMEDIATE_PAID_NO_TRIAL')?.trim().toLowerCase() === 'true';
    const automaticTax =
      deps.getEnv('BLOCK12_STRIPE_AUTOMATIC_TAX')?.trim().toLowerCase() === 'true';
    if (paidReturn) {
      const priorId = initial.stripe_subscription_id;
      const customer = initial.stripe_customer_id;
      const reject = () => jsonResponse(req, 409, {
        error_code: 'reactivation_unavailable', message: 'Verify your previous subscription before restarting.',
      }, allowedOrigins);
      const terminal = (sub: Stripe.Subscription) => sub.status === 'canceled' || sub.status === 'incomplete_expired';
      const isEligibleNewPaidAccount =
        allowImmediatePaidNoTrial &&
        !serverTrialEligible &&
        !priorId &&
        (!initial.found || (initial.status === 'expired' && (initial.last_event_created ?? 0) === 0));
      if (serverTrialEligible) return reject();
      if (priorId) {
        if (!customer || initial.status !== 'expired') return reject();
        try {
          const previous = await deps.retrieveSubscription(priorId);
          const prevMetaUid =
            typeof previous.metadata?.supabase_user_id === 'string'
              ? previous.metadata.supabase_user_id.trim()
              : '';
          if (
            previous.id !== priorId ||
            extractStripeId(previous.customer) !== customer ||
            (prevMetaUid && prevMetaUid !== user.id) ||
            !terminal(previous)
          ) {
            return reject();
          }
          if ((await deps.listCustomerSubscriptions(customer)).some(sub => !terminal(sub))) return reject();
        } catch {
          return jsonResponse(req, 503, { error_code: 'provider_unavailable', message: 'Unable to verify subscription history.' }, allowedOrigins);
        }
      } else if (isEligibleNewPaidAccount) {
        if (customer) {
          try {
            if ((await deps.listCustomerSubscriptions(customer)).some(sub => !terminal(sub))) return reject();
          } catch {
            return jsonResponse(req, 503, { error_code: 'provider_unavailable', message: 'Unable to verify subscription history.' }, allowedOrigins);
          }
        }
      } else {
        return reject();
      }
    }

    const replacesAttemptId =
      typeof body.replacesAttemptId === 'string' && body.replacesAttemptId.trim().length > 0
        ? body.replacesAttemptId.trim()
        : null;

    // Sec176-4: Reserve and persist consent FIRST (before creating a Stripe customer or bootstrapping DB rows).
    const reserve = await checkoutAttempts.reserveAttempt({
      userId: user.id,
      requestKey,
      offerId: checkoutOffer.offerId,
      priceId,
      termsVersion: checkoutOffer.termsVersion,
      trialDays: paidReturn ? 0 : 14,
      paymentMethodCollection: 'always',
      consentChecked: true,
      stripeCustomerId: initial.stripe_customer_id ?? null,
      currency: checkoutOffer.currency,
      recurringAmountMinor: checkoutOffer.recurringAmountMinor,
      billingInterval: checkoutOffer.billingInterval,
      replacesAttemptId,
    });
    if (reserve.status === 'reused_active' ||
        (reserve.status === 'reused_open' && (reserve.attemptStatus === 'session_created' ||
          reserve.attemptStatus === 'locally_abandoned' || reserve.sessionId !== null))) {
      const sessionId = reserve.sessionId;
      const customer = reserve.status === 'reused_active' ? initial.stripe_customer_id : reserve.stripeCustomerId;
      if (sessionId && customer && (!initial.stripe_customer_id || initial.stripe_customer_id === customer) &&
          (reserve.status === 'reused_active' || reserve.attemptStatus === 'session_created' ||
          reserve.attemptStatus === 'locally_abandoned')) {
        try {
          const session = await deps.retrieveCheckoutSession(sessionId);
          const ref = session.client_reference_id;
          const meta = session.metadata?.supabase_user_id;
          const attempt = session.metadata?.checkout_attempt_id;
          if (session.status === 'expired' && session.id === sessionId && session.mode === 'subscription' &&
              extractStripeId(session.customer) === customer && (ref ?? meta) === user.id &&
              (meta == null || meta === user.id) && attempt === reserve.attemptId && checkoutAttempts.transitionAttempt) {
            const closed = await checkoutAttempts.transitionAttempt({
              userId: user.id, stripeCustomerId: customer, attemptId: reserve.attemptId,
              expectedSessionId: sessionId, expectedStatus: reserve.status === 'reused_open'
                ? reserve.attemptStatus : 'session_created', toStatus: 'provider_expired',
            });
            if (closed.ok) return jsonResponse(req, 409, {
              error_code: 'session_expired', message: 'Checkout expired. Review the terms again to start a new session.',
            }, allowedOrigins);
          }
          if ((reserve.status === 'reused_active' || reserve.attemptStatus === 'session_created') &&
            session.id === sessionId && session.mode === 'subscription' && session.status === 'open' &&
              extractStripeId(session.customer) === customer && (ref || meta) &&
              (ref == null || ref === user.id) && (meta == null || meta === user.id) &&
              (attempt == null || attempt === reserve.attemptId) &&
              (session.metadata?.offer_id == null || session.metadata.offer_id === checkoutOffer.offerId) &&
              (session.metadata?.terms_version == null || session.metadata.terms_version === checkoutOffer.termsVersion) &&
              session.url?.trim()) {
            return jsonResponse(req, 200, { url: session.url, sessionId, reused: true }, allowedOrigins);
          }
        } catch {
          return jsonResponse(req, 503, { error_code: 'checkout_unavailable', message: 'Unable to verify checkout.' }, allowedOrigins);
        }
      }
      return jsonResponse(req, 409, { error_code: 'checkout_conflict', message: 'Checkout session cannot be reused.' }, allowedOrigins);
    }
    if (reserve.status !== 'reserved' && reserve.status !== 'reused_open') {
      return jsonResponse(
        req,
        409,
        { error_code: 'checkout_conflict', message: 'Checkout attempt cannot be reused.' },
        allowedOrigins
      );
    }

    const attemptId = reserve.attemptId;
    const providerIdempotencyKey = reserve.providerIdempotencyKey;
    const priorAttemptStatus =
      reserve.status === 'reused_open' ? reserve.attemptStatus : 'reserved';

    if (!attemptId.trim() || !providerIdempotencyKey.trim() ||
        (priorAttemptStatus !== 'reserved' && !reserve.stripeCustomerId?.trim()) ||
        (reserve.stripeCustomerId && initial.stripe_customer_id && reserve.stripeCustomerId !== initial.stripe_customer_id)) {
      return jsonResponse(req, 409, { error_code: 'checkout_conflict', message: 'Checkout must be reconciled before retrying.' }, allowedOrigins);
    }

    // Side effects (customer creation & subscription row bootstrap) occur ONLY after reserve succeeds.
    let customerId = reserve.stripeCustomerId ?? initial.stripe_customer_id ?? null;
    if (!customerId) {
      try {
        customerId = await deps.createStripeCustomer(user.email, user.id, 'customer_' + attemptId);
        if (!customerId?.trim()) throw new Error('Missing customer');
      } catch {
        return jsonResponse(req, 503, { error_code: 'checkout_unavailable', message: 'Retry checkout to confirm customer creation.' }, allowedOrigins);
      }
      if (!initial.found) {
        try {
          await ordered.reconcileSubscription({
            userId: user.id,
            stripeCustomerId: customerId,
            stripeSubscriptionId: null,
            status: 'expired',
            cancelAtPeriodEnd: false,
            periodStart: null,
            periodEnd: null,
            effectiveExpiresAt: null,
            billingRootHash: null,
            expectedRevision: 0,
            providerEventCreated: null,
            allowSubscriptionReplacement: false,
            source: 'checkout_bootstrap',
            syncedAt: null,
          });
        } catch (err) {
          if (err instanceof SubscriptionDatabaseError && err.retryable) {
            return jsonResponse(
              req,
              409,
              { error_code: 'checkout_conflict', message: 'Checkout initialization conflicted. Please retry.' },
              allowedOrigins
            );
          }
          return jsonResponse(
            req,
            503,
            { error_code: 'subscription_unavailable', message: 'Unable to initialize checkout record.' },
            allowedOrigins
          );
        }
      }
    }

    let currentAttemptStatus = priorAttemptStatus;
    if (currentAttemptStatus === 'reserved') {
      const dispatchRes = await checkoutAttempts.markDispatched({
        attemptId,
        userId: user.id,
        stripeCustomerId: customerId,
        providerIdempotencyKey,
      });
      if (!dispatchRes.ok) {
        return jsonResponse(
          req,
          409,
          { error_code: 'checkout_dispatch_conflict', message: 'Checkout attempt could not be dispatched.' },
          allowedOrigins
        );
      }
      currentAttemptStatus = 'provider_dispatching';
    }

    let created: CheckoutSessionResult;
    try {
      created = await deps.createCheckoutSession({
        customerId,
        userId: user.id,
        priceId,
        successUrl: `${origin}/pro/success?session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${origin}/pro`,
        ...(paidReturn
          ? {
              immediatePaid: true,
              ...(initial.stripe_subscription_id ? { replacesSubscriptionId: initial.stripe_subscription_id } : {}),
            }
          : { trialDays: 14 as const }),
        ...(automaticTax ? { automaticTax: true } : {}),
        paymentMethodCollection: 'always' as const,
        paymentMethodTypes: ['card'] as ['card'],
        offerId: checkoutOffer.offerId,
        termsVersion: checkoutOffer.termsVersion,
        idempotencyKey: providerIdempotencyKey,
        attemptId,
      });
    } catch {
      if (checkoutAttempts.transitionAttempt) {
        await checkoutAttempts.transitionAttempt({
          attemptId,
          userId: user.id,
          expectedStatus: currentAttemptStatus,
          toStatus: 'provider_uncertain',
          stripeCustomerId: customerId,
          reason: 'provider_create_error',
        });
      }
      return jsonResponse(
        req,
        503,
        { error_code: 'checkout_unavailable', message: 'Checkout session status is uncertain. Please retry.' },
        allowedOrigins
      );
    }

    const sessionIdValue =
      created && typeof created === 'object' && typeof created.id === 'string'
        ? created.id.trim()
        : '';
    const checkoutUrlValue =
      created && typeof created === 'object' && typeof created.url === 'string'
        ? created.url.trim()
        : '';
    if (!sessionIdValue || !checkoutUrlValue) {
      if (checkoutAttempts.transitionAttempt) {
        await checkoutAttempts.transitionAttempt({
          attemptId,
          userId: user.id,
          expectedStatus: currentAttemptStatus,
          toStatus: 'provider_uncertain',
          stripeCustomerId: customerId,
          reason: 'invalid_provider_session_response',
        });
      }
      return jsonResponse(
        req,
        503,
        { error_code: 'checkout_unavailable', message: 'Checkout session response was incomplete.' },
        allowedOrigins
      );
    }

    const bindRes = await checkoutAttempts.bindSession({
      attemptId,
      userId: user.id,
      stripeCustomerId: customerId,
      sessionId: sessionIdValue,
      checkoutUrl: checkoutUrlValue,
    });
    if (bindRes.alreadyCompleted) {
      return jsonResponse(req, 409, { error_code: 'checkout_completed', message: 'Checkout already completed. Refresh your subscription.' }, allowedOrigins);
    }
    if (!bindRes.ok) {
      return jsonResponse(
        req,
        503,
        { error_code: 'checkout_bind_failed', message: 'Checkout session binding failed.' },
        allowedOrigins
      );
    }
    return jsonResponse(req, 200, { url: checkoutUrlValue, sessionId: sessionIdValue }, allowedOrigins);
  }

  // Package B3: Ordered checkout-session reconciliation with session-verified replacement authority.
  if (action === 'reconcile' && sessionId && deps.orderedReconcile) {
    const ordered = deps.orderedReconcile;
    let initial;
    try {
      initial = await ordered.getOrderedSubscription(user.id);
    } catch {
      return jsonResponse(
        req,
        503,
        { error_code: 'subscription_unavailable', message: 'Unable to verify subscription state.' },
        allowedOrigins
      );
    }
    if (initial.is_comped) {
      return jsonResponse(
        req,
        200,
        { status: 'active', cached: true, is_comped: true },
        allowedOrigins
      );
    }
    const checkoutSession = await deps.retrieveCheckoutSession(sessionId);
    const refOwner =
      typeof checkoutSession.client_reference_id === 'string' &&
      checkoutSession.client_reference_id.trim().length > 0
        ? checkoutSession.client_reference_id.trim()
        : null;
    const metaOwner =
      typeof checkoutSession.metadata?.supabase_user_id === 'string' &&
      checkoutSession.metadata.supabase_user_id.trim().length > 0
        ? checkoutSession.metadata.supabase_user_id.trim()
        : null;
    const ownerMatches =
      Boolean(refOwner || metaOwner) &&
      (!refOwner || refOwner === user.id) &&
      (!metaOwner || metaOwner === user.id);
    if (!ownerMatches) {
      return jsonResponse(
        req,
        403,
        { error_code: 'forbidden', message: 'Checkout session belongs to a different account.' },
        allowedOrigins
      );
    }
    if (checkoutSession.status !== 'complete') {
      return jsonResponse(
        req,
        409,
        { error_code: 'checkout_incomplete', message: 'Checkout session has not completed.' },
        allowedOrigins
      );
    }
    if (
      typeof checkoutSession.id !== 'string' ||
      checkoutSession.id !== sessionId ||
      checkoutSession.mode !== 'subscription'
    ) {
      return jsonResponse(
        req,
        409,
        { error_code: 'checkout_mismatch', message: 'Checkout session did not match request.' },
        allowedOrigins
      );
    }
    const stripeSubId = extractStripeId(
      checkoutSession.subscription as string | { id?: string } | null
    );
    const sessionCustomerId = extractStripeId(
      checkoutSession.customer as string | { id?: string } | null
    );
    if (!stripeSubId) {
      return jsonResponse(req, 200, { status: 'none', cached: false }, allowedOrigins);
    }
    if (!sessionCustomerId || (initial.stripe_customer_id && initial.stripe_customer_id !== sessionCustomerId)) {
      return jsonResponse(
        req,
        409,
        { error_code: 'ownership_conflict', message: 'Checkout customer does not match account.' },
        allowedOrigins
      );
    }
    const stripeSub = await deps.retrieveSubscription(stripeSubId);
    const subId = extractStripeId(stripeSub?.id);
    const subCustomerId = extractStripeId(stripeSub?.customer as string | { id?: string } | null);
    const expectedCustomerId = initial.stripe_customer_id ?? sessionCustomerId;
    const metaUid =
      typeof stripeSub?.metadata?.supabase_user_id === 'string'
        ? stripeSub.metadata.supabase_user_id.trim()
        : '';
    if (
      !subId ||
      subId !== stripeSubId ||
      !subCustomerId ||
      subCustomerId !== sessionCustomerId ||
      subCustomerId !== expectedCustomerId ||
      (metaUid && metaUid !== user.id) ||
      !verifySubscriptionMatchesPrice(stripeSub, deps.getEnv('STRIPE_PRO_MONTHLY_PRICE_ID'))
    ) {
      return jsonResponse(
        req,
        409,
        { error_code: 'ownership_conflict', message: 'Subscription ownership could not be verified.' },
        allowedOrigins
      );
    }
    const mappedStatus = mapOrderedStripeStatus(stripeSub.status);
    if (mappedStatus === 'deferred' || typeof stripeSub.cancel_at_period_end !== 'boolean') {
      return jsonResponse(
        req,
        503,
        { error_code: 'reconciliation_deferred', message: 'Subscription status requires authoritative verification.' },
        allowedOrigins
      );
    }
    const periodStart = unixSecondsToIso(stripeSub.current_period_start);
    const periodEnd = unixSecondsToIso(stripeSub.current_period_end);
    const psMs = periodStart ? Date.parse(periodStart) : NaN;
    const peMs = periodEnd ? Date.parse(periodEnd) : NaN;
    const freshNowMs = nowMs();
    if (
      !Number.isFinite(psMs) ||
      !Number.isFinite(peMs) ||
      peMs <= psMs ||
      (mappedStatus === 'active' && (psMs > freshNowMs || peMs <= freshNowMs))
    ) {
      return jsonResponse(
        req,
        503,
        { error_code: 'reconciliation_deferred', message: 'Subscription period is incomplete or not currently active.' },
        allowedOrigins
      );
    }
    const billingRootHash = await hmacSha256Hex(
      requireBillingHashSecret(deps.getEnv('BILLING_HASH_HMAC_SECRET')),
      subId
    );
    const isReplacement =
      Boolean(initial.stripe_subscription_id) && initial.stripe_subscription_id !== subId;
    let completionVerified = false;
    if (deps.checkoutAttempts?.completeAttempt) {
      const comp = await deps.checkoutAttempts.completeAttempt({
        userId: user.id,
        sessionId,
        stripeCustomerId: subCustomerId,
        attemptId:
          typeof checkoutSession.metadata?.checkout_attempt_id === 'string'
            ? checkoutSession.metadata.checkout_attempt_id
            : null,
      });
      if (comp.reconciliationRequired || comp.outcome === 'duplicate_completed') {
        return jsonResponse(
          req,
          409,
          { error_code: 'duplicate_checkout_completion', message: 'Checkout completion requires reconciliation.' },
          allowedOrigins
        );
      }
      if (comp.ok !== true) {
        return jsonResponse(
          req,
          403,
          { error_code: 'unlinked_checkout_session', message: 'Checkout session is not authorized for completion.' },
          allowedOrigins
        );
      }
      completionVerified = true;
    }
    if (!completionVerified) {
      const verifier = deps.checkoutAttempts?.verifySessionAttempt;
      if (!verifier) {
        return jsonResponse(
          req,
          403,
          { error_code: 'unlinked_checkout_session', message: 'Checkout session verifier is required for completion.' },
          allowedOrigins
        );
      }
      const verified = await verifier({
        userId: user.id,
        sessionId,
        stripeCustomerId: subCustomerId,
        stripeSubscriptionId: subId,
      });
      if (verified !== true) {
        return jsonResponse(
          req,
          403,
          { error_code: 'unlinked_checkout_session', message: 'Checkout session is not authorized for completion.' },
          allowedOrigins
        );
      }
    }
    const currentNowMs = nowMs();
    if (!Number.isFinite(currentNowMs) || (mappedStatus === 'active' && (psMs > currentNowMs || peMs <= currentNowMs))) {
      return jsonResponse(req, 503, { error_code: 'reconciliation_deferred', message: 'Refresh the subscription period before retrying.' }, allowedOrigins);
    }
    try {
      const ack = await ordered.reconcileSubscription({
        userId: user.id,
        stripeCustomerId: subCustomerId,
        stripeSubscriptionId: subId,
        status: mappedStatus,
        cancelAtPeriodEnd: stripeSub.cancel_at_period_end === true,
        periodStart,
        periodEnd,
        effectiveExpiresAt: periodEnd,
        billingRootHash,
        expectedRevision: initial.state_revision,
        providerEventCreated: null,
        allowSubscriptionReplacement: isReplacement && ownerMatches,
        source: 'checkout_session_reconcile',
        syncedAt: new Date(currentNowMs).toISOString(),
      });
      return jsonResponse(req, 200, { status: ack.status, cached: false }, allowedOrigins);
    } catch (err) {
      if (err instanceof SubscriptionDatabaseError && (err.kind === 'historical_subscription' || err.kind === 'ownership_conflict')) {
        return jsonResponse(
          req,
          409,
          { error_code: err.kind, message: 'Subscription could not be applied to this account.' },
          allowedOrigins
        );
      }
      return jsonResponse(
        req,
        503,
        { error_code: 'reconciliation_failed', message: 'Unable to reconcile checkout session.' },
        allowedOrigins
      );
    }
  }

  const sub = deps.orderedReconcile
    ? await deps.orderedReconcile.getOrderedSubscription(user.id)
    : await deps.getSubscription(user.id);
  const isSubActive = Boolean(
    sub.found &&
      (sub.is_comped ||
        ((sub.status === 'active' || sub.status === 'in_grace_period') &&
          sub.effective_expires_at &&
          Date.parse(sub.effective_expires_at) > nowMs()))
  );

  if (action === 'checkout') {
    if (isSubActive) {
      return jsonResponse(
        req,
        409,
        { error_code: 'already_subscribed', message: 'Your account already has active Pro access.' },
        allowedOrigins
      );
    }

    const priceId = deps.getEnv('STRIPE_PRO_MONTHLY_PRICE_ID')?.trim();
    if (!priceId) {
      return jsonResponse(
        req,
        503,
        { error_code: 'missing_price_id', message: 'Stripe price ID not configured.' },
        allowedOrigins
      );
    }

    const customerId =
      sub.stripe_customer_id ||
      (await deps.createStripeCustomer(user.email, user.id, `legacy_cust_${user.id}`));

    await deps.upsertSubscription({
      userId: user.id,
      stripeCustomerId: customerId,
      stripeSubscriptionId: sub.stripe_subscription_id ?? null,
      status: sub.status ?? 'expired',
      cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
      periodStart: sub.period_start ?? null,
      periodEnd: sub.period_end ?? null,
      effectiveExpiresAt: sub.effective_expires_at ?? null,
      billingRootHash: sub.billing_root_hash ?? null,
      syncedAt: null,
    });

    const checkoutResult = await deps.createCheckoutSession({
      customerId,
      userId: user.id,
      priceId,
      successUrl: `${origin}/pro/success?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${origin}/pro`,
      idempotencyKey: `legacy_cs_${user.id}_${Math.floor(nowMs() / 300_000)}`,
    });
    const checkoutUrl =
      typeof checkoutResult === 'string'
        ? checkoutResult
        : checkoutResult?.url ?? null;

    return jsonResponse(req, 200, { url: checkoutUrl }, allowedOrigins);
  }

  if (action === 'portal') {
    if (!sub.stripe_customer_id) {
      return jsonResponse(
        req,
        404,
        { error_code: 'no_billing_customer', message: 'No Stripe customer record found for this account.' },
        allowedOrigins
      );
    }
    const url = await deps.createPortalSession(sub.stripe_customer_id, `${origin}/settings`);
    return jsonResponse(req, 200, { url }, allowedOrigins);
  }

  if (action === 'reconcile') {
    if (sub.is_comped) {
      return jsonResponse(
        req,
        200,
        { status: 'active', cached: true, is_comped: true },
        allowedOrigins
      );
    }

    const cachedNoneOrExpired = !sub.found || sub.status === 'expired';
    const allowSessionBypass = Boolean(sessionId && cachedNoneOrExpired);
    const syncedAtMs = sub.synced_at ? Date.parse(sub.synced_at) : 0;

    if (!allowSessionBypass && sub.synced_at && nowMs() - syncedAtMs < COOLDOWN_MS) {
      return jsonResponse(
        req,
        200,
        { status: sub.status ?? 'expired', cached: true },
        allowedOrigins
      );
    }

    if (sessionId) {
      const checkoutSession = await deps.retrieveCheckoutSession(sessionId);
      const refUid = checkoutSession.client_reference_id?.trim() || null;
      const metaUid = checkoutSession.metadata?.supabase_user_id?.trim() || null;
      const ownerMatches =
        Boolean(refUid || metaUid) &&
        (!refUid || refUid === user.id) &&
        (!metaUid || metaUid === user.id);

      if (!ownerMatches) {
        return jsonResponse(
          req,
          403,
          { error_code: 'forbidden', message: 'Checkout session belongs to a different account.' },
          allowedOrigins
        );
      }

      if (checkoutSession.status && checkoutSession.status !== 'complete') {
        return jsonResponse(
          req,
          409,
          { error_code: 'checkout_incomplete', message: 'Checkout session has not completed.' },
          allowedOrigins
        );
      }

      const stripeSubId =
        typeof checkoutSession.subscription === 'string'
          ? checkoutSession.subscription
          : checkoutSession.subscription?.id;
      const stripeCustomerId =
        typeof checkoutSession.customer === 'string'
          ? checkoutSession.customer
          : checkoutSession.customer?.id ?? sub.stripe_customer_id ?? null;

      if (stripeSubId) {
        const stripeSub = await deps.retrieveSubscription(stripeSubId);
        if (!verifySubscriptionMatchesPrice(stripeSub, deps.getEnv('STRIPE_PRO_MONTHLY_PRICE_ID'))) {
          return jsonResponse(
            req,
            409,
            { error_code: 'ownership_conflict', message: 'Subscription price does not match Block12 Pro.' },
            allowedOrigins
          );
        }
        const mapped = mapStripeSubscription(stripeSub);
        const billingRootHash = await hmacSha256Hex(
          requireBillingHashSecret(deps.getEnv('BILLING_HASH_HMAC_SECRET')),
          stripeSub.id
        );
        await deps.upsertSubscription({
          userId: user.id,
          stripeCustomerId,
          stripeSubscriptionId: stripeSub.id,
          status: mapped.status,
          cancelAtPeriodEnd: Boolean(stripeSub.cancel_at_period_end),
          periodStart: mapped.periodStart,
          periodEnd: mapped.periodEnd,
          effectiveExpiresAt: mapped.effectiveExpiresAt,
          billingRootHash,
          syncedAt: new Date(nowMs()).toISOString(),
        });
        return jsonResponse(req, 200, { status: mapped.status, cached: false }, allowedOrigins);
      }
    }

    if (!sub.stripe_customer_id) {
      return jsonResponse(req, 200, { status: 'none', cached: false }, allowedOrigins);
    }

    const subs = (await deps.listCustomerSubscriptions(sub.stripe_customer_id)).filter((s) =>
      verifySubscriptionMatchesPrice(s, deps.getEnv('STRIPE_PRO_MONTHLY_PRICE_ID'))
    );
    const chosen =
      subs.find((s) => s.status === 'active' || s.status === 'trialing') ??
      subs.find((s) => s.status === 'past_due') ??
      subs[0];

    if (!chosen) {
      await deps.upsertSubscription({
        userId: user.id,
        stripeCustomerId: sub.stripe_customer_id,
        stripeSubscriptionId: sub.stripe_subscription_id ?? null,
        status: 'expired',
        cancelAtPeriodEnd: false,
        periodStart: sub.period_start ?? null,
        periodEnd: sub.period_end ?? null,
        effectiveExpiresAt: sub.effective_expires_at ?? null,
        billingRootHash: sub.billing_root_hash ?? null,
        syncedAt: new Date(nowMs()).toISOString(),
      });
      return jsonResponse(req, 200, { status: 'expired', cached: false }, allowedOrigins);
    }

    const mapped = mapStripeSubscription(chosen);
    const billingRootHash = await hmacSha256Hex(
      requireBillingHashSecret(deps.getEnv('BILLING_HASH_HMAC_SECRET')),
      chosen.id
    );
    await deps.upsertSubscription({
      userId: user.id,
      stripeCustomerId: sub.stripe_customer_id,
      stripeSubscriptionId: chosen.id,
      status: mapped.status,
      cancelAtPeriodEnd: Boolean(chosen.cancel_at_period_end),
      periodStart: mapped.periodStart,
      periodEnd: mapped.periodEnd,
      effectiveExpiresAt: mapped.effectiveExpiresAt,
      billingRootHash,
      syncedAt: new Date(nowMs()).toISOString(),
    });
    return jsonResponse(req, 200, { status: mapped.status, cached: false }, allowedOrigins);
  }

  return jsonResponse(
    req,
    400,
    { error_code: 'invalid_action', message: 'Action must be checkout, portal, or reconcile.' },
    allowedOrigins
  );
}

export async function createStripeCheckoutSessionWithClient(
  stripe: Pick<Stripe, 'checkout'>,
  params: Parameters<StripeBillingDeps['createCheckoutSession']>[0]
): Promise<{ id: string; url: string } | null> {
  const payload: Stripe.Checkout.SessionCreateParams = {
    mode: 'subscription',
    customer: params.customerId,
    client_reference_id: params.userId,
    line_items: [{ price: params.priceId, quantity: 1 }],
    metadata: {
      supabase_user_id: params.userId,
      ...(params.attemptId ? { checkout_attempt_id: params.attemptId } : {}),
      ...(params.replacesSubscriptionId ? { replaces_subscription_id: params.replacesSubscriptionId } : {}),
      ...(params.trialDays && params.trialDays > 0
        ? { checkout_offer_type: 'trial_14d_to_paid' }
        : params.replacesSubscriptionId || params.immediatePaid
          ? { checkout_offer_type: 'immediate_paid' }
          : {}),
      ...(params.offerId ? { offer_id: params.offerId } : {}),
      ...(params.termsVersion ? { terms_version: params.termsVersion } : {}),
    },
    subscription_data: {
      metadata: { supabase_user_id: params.userId },
      ...(params.trialDays !== undefined && params.trialDays > 0
        ? { trial_period_days: params.trialDays }
        : {}),
    },
    ...(params.automaticTax
      ? {
          automatic_tax: { enabled: true },
          customer_update: { address: 'auto' as const },
        }
      : {}),
    ...(params.paymentMethodCollection
      ? { payment_method_collection: params.paymentMethodCollection }
      : {}),
    ...(params.paymentMethodTypes
      ? { payment_method_types: params.paymentMethodTypes }
      : {}),
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
  };
  const requestOptions = params.idempotencyKey
    ? { idempotencyKey: params.idempotencyKey }
    : undefined;
  const session = await stripe.checkout.sessions.create(payload, requestOptions);
  if (!session?.id || !session?.url) {
    return null;
  }
  return { id: session.id, url: session.url };
}

export function createOrderedCheckoutAttemptRpcDeps(
  client: {
    rpc: (
      fn: string,
      args: Record<string, unknown>
    ) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;
  },
  opts: {
    checkTrialEligibility: OrderedCheckoutAttemptDeps['checkTrialEligibility'];
    verifySessionAttempt?: OrderedCheckoutAttemptDeps['verifySessionAttempt'];
  }
): OrderedCheckoutAttemptDeps {
  return {
    checkTrialEligibility: opts.checkTrialEligibility,
    verifySessionAttempt: opts.verifySessionAttempt,
    reserveAttempt: async (p) => {
      const { data, error } = await client.rpc('service_reserve_checkout_attempt', {
        p_uid: p.userId,
        p_idempotency_key: p.requestKey,
        p_offer_type: p.trialDays === 0 ? 'immediate_paid' : 'trial_14d_to_paid',
        p_stripe_price_id: p.priceId,
        p_currency: (p.currency ?? 'usd').toLowerCase(),
        p_recurring_amount_minor: p.recurringAmountMinor ?? 0,
        p_billing_interval: p.billingInterval ?? 'month',
        p_trial_days: p.trialDays,
        p_consent_accepted: p.consentChecked,
        p_consent_terms_version: p.termsVersion,
        p_stripe_customer_id: p.stripeCustomerId,
        p_replaces_attempt_id: p.replacesAttemptId ?? null,
      });
      if (error || !data || typeof data !== 'object') {
        return { status: 'conflict', outcome: 'rpc_error' };
      }
      const rec = data as Record<string, unknown>;
      const outcome = typeof rec.outcome === 'string' ? rec.outcome : '';
      const attempt = (rec.attempt ?? {}) as Record<string, unknown>;
      const attemptId = typeof attempt.id === 'string' ? attempt.id : '';
      const providerKey =
        typeof attempt.provider_idempotency_key === 'string'
          ? attempt.provider_idempotency_key
          : '';
      const stripeCustomerId =
        typeof attempt.stripe_customer_id === 'string' ? attempt.stripe_customer_id : null;
      if (outcome === 'reserved' && attemptId && providerKey) {
        return { status: 'reserved', attemptId, providerIdempotencyKey: providerKey, stripeCustomerId };
      }
      if (outcome === 'reused_by_idempotency' || outcome === 'reused_open_attempt') {
        if (rec.terminal === true) {
          return { status: 'reused_terminal', outcome, attemptId: attemptId || undefined };
        }
        const st = attempt.status;
        if (
          attemptId &&
          providerKey &&
          (st === 'reserved' ||
            st === 'provider_dispatching' ||
            st === 'provider_uncertain' ||
            st === 'session_created' ||
            st === 'locally_abandoned')
        ) {
          return {
            status: 'reused_open',
            attemptId,
            attemptStatus: st,
            providerIdempotencyKey: providerKey,
            stripeCustomerId,
            sessionId:
              typeof attempt.stripe_checkout_session_id === 'string'
                ? attempt.stripe_checkout_session_id
                : null,
          };
        }
      }
      return { status: 'conflict', outcome: outcome || 'unknown', attemptId: attemptId || undefined };
    },
    markDispatched: async (p) => {
      const { data, error } = await client.rpc('service_mark_checkout_dispatching', {
        p_uid: p.userId,
        p_attempt_id: p.attemptId,
        p_stripe_customer_id: p.stripeCustomerId,
      });
      if (error || !data || typeof data !== 'object') {
        return { ok: false, reason: 'rpc_error' };
      }
      const outcome = (data as { outcome?: unknown }).outcome;
      return outcome === 'dispatching'
        ? { ok: true }
        : { ok: false, reason: typeof outcome === 'string' ? outcome : 'invalid_transition' };
    },
    bindSession: async (p) => {
      const { data, error } = await client.rpc('service_bind_checkout_session', {
        p_uid: p.userId,
        p_attempt_id: p.attemptId,
        p_stripe_checkout_session_id: p.sessionId,
        p_stripe_customer_id: p.stripeCustomerId,
      });
      if (error || !data || typeof data !== 'object') {
        return { ok: false };
      }
      const outcome = (data as { outcome?: unknown }).outcome;
      if (outcome === 'already_completed') {
        return { ok: false, alreadyCompleted: true };
      }
      return { ok: outcome === 'bound' || outcome === 'already_bound' };
    },
    transitionAttempt: async (p) => {
      const { data, error } = await client.rpc('service_transition_checkout_attempt', {
        p_uid: p.userId,
        p_attempt_id: p.attemptId,
        p_expected_session_id: p.expectedSessionId ?? null,
        p_expected_status: p.expectedStatus ?? 'provider_dispatching',
        p_target_status: p.toStatus,
        p_stripe_customer_id: p.stripeCustomerId ?? null,
      });
      if (error || !data || typeof data !== 'object') {
        return { ok: false };
      }
      const outcome = (data as { outcome?: unknown }).outcome;
      return { ok: outcome === 'transitioned' || outcome === 'already_in_status' };
    },
    completeAttempt: async (p) => {
      const { data, error } = await client.rpc('service_complete_checkout_attempt', {
        p_uid: p.userId,
        p_stripe_checkout_session_id: p.sessionId,
        p_stripe_customer_id: p.stripeCustomerId,
        p_attempt_id: p.attemptId ?? null,
      });
      if (error || !data || typeof data !== 'object') {
        return { ok: false, outcome: 'rpc_error' };
      }
      const rec = data as Record<string, unknown>;
      const outcome = typeof rec.outcome === 'string' ? rec.outcome : '';
      const reconciliationRequired =
        rec.reconciliation_required === true ||
        rec.reconciliation_status === 'duplicate_completed';
      return {
        ok: outcome === 'completed' || outcome === 'already_completed',
        outcome,
        reconciliationRequired,
      };
    },
  };
}

/**
 * Sec180: Strict fail-closed parsing of the live ordered-checkout offer from env.
 * Returns undefined when anything is missing or malformed; the handler then fails
 * closed with 503 checkout_not_configured instead of ever falling back to legacy.
 * Approved Option A contract literals are fixed here: 14-day trial, card up front.
 */
export function resolveLiveCheckoutOffer(
  getEnv: (name: string) => string | undefined
): (Required<CheckoutOfferPolicy> & { stripePriceId: string }) | undefined {
  const offerId = (getEnv('BLOCK12_CHECKOUT_OFFER_ID') ?? '').trim();
  const termsVersion = (getEnv('BLOCK12_CHECKOUT_TERMS_VERSION') ?? '').trim();
  const stripePriceId = (getEnv('STRIPE_PRO_MONTHLY_PRICE_ID') ?? '').trim();
  if (!offerId || !termsVersion || !stripePriceId) return undefined;
  const currency = (getEnv('BLOCK12_CHECKOUT_CURRENCY') ?? '').trim().toLowerCase();
  if (!/^[a-z]{3}$/.test(currency)) return undefined;
  const amountRaw = (getEnv('BLOCK12_CHECKOUT_RECURRING_AMOUNT_MINOR') ?? '').trim();
  if (!/^\d+$/.test(amountRaw)) return undefined;
  const recurringAmountMinor = Number(amountRaw);
  if (!Number.isSafeInteger(recurringAmountMinor) || recurringAmountMinor <= 0) return undefined;
  const billingInterval = (getEnv('BLOCK12_CHECKOUT_BILLING_INTERVAL') ?? '').trim();
  if (billingInterval !== 'month' && billingInterval !== 'year') return undefined;
  return {
    offerId,
    trialDays: 14,
    requiresCardUpfront: true,
    termsVersion,
    currency,
    recurringAmountMinor,
    billingInterval,
    stripePriceId,
  };
}

/**
 * Sec180: Trusted server-side trial eligibility for live mode. A lookup miss means
 * eligible unless comp/reconciliation flags disqualify it. A persisted ordered row
 * disqualifies the account on ANY real subscription/comp/dispute evidence, with one
 * deliberate exception (Sec181): a pure customer-only `checkout_bootstrap` row — found,
 * status `expired`, `stripe_subscription_id`/`billing_root_hash`/`period_start`/
 * `period_end`/`effective_expires_at`/`current_subscription_bound_at` all null,
 * `(last_event_created ?? 0) === 0`, not comped, not flagged for reconciliation — keeps
 * the account eligible so a retry after a transient `provider_uncertain` 503 is not
 * permanently locked out with 409 `trial_not_eligible`. Database errors propagate to
 * the handler, which fails closed with 503 eligibility_unavailable. Client
 * body.trialEligible is never consulted.
 */
export function createLiveTrialEligibilityCheck(
  getOrderedSubscription: OrderedSubscriptionRpcDeps['getOrderedSubscription'],
  options?: {
    checkTrialRedemption?: (params: {
      offerId: string;
      emailHash: string | null;
      cardFingerprintHashes: string[];
    }) => Promise<boolean>;
    listCustomerCardFingerprints?: (stripeCustomerId: string) => Promise<string[]>;
    getBillingHashSecret?: () => string | undefined;
  }
): OrderedCheckoutAttemptDeps['checkTrialEligibility'] {
  return async ({ userId, userEmail, stripeCustomerId, offerId }) => {
    const state = await getOrderedSubscription(userId);
    if (state.is_comped || state.needs_reconciliation) return false;
    if (state.found) {
      if (
        (state.stripe_subscription_id ?? null) !== null ||
        (state.billing_root_hash ?? null) !== null ||
        (state.period_start ?? null) !== null ||
        (state.period_end ?? null) !== null ||
        (state.effective_expires_at ?? null) !== null ||
        (state.current_subscription_bound_at ?? null) !== null
      ) {
        return false;
      }
      if ((state.last_event_created ?? 0) > 0) return false;
      if ((state.status ?? '') !== 'expired') return false;
    }
    if (options?.checkTrialRedemption) {
      const secret = requireBillingHashSecret(options.getBillingHashSecret?.());
      const normalizedEmail = userEmail?.trim().toLowerCase() ?? '';
      const emailHash = normalizedEmail
        ? await hmacSha256Hex(secret, `trial_email:${normalizedEmail}`)
        : null;
      const effectiveCustomerId = stripeCustomerId ?? state.stripe_customer_id ?? null;
      const cardFingerprintHashes: string[] = [];
      if (effectiveCustomerId && options.listCustomerCardFingerprints) {
        const rawFps = await options.listCustomerCardFingerprints(effectiveCustomerId);
        const seen = new Set<string>();
        for (const fp of rawFps) {
          const clean = typeof fp === 'string' ? fp.trim() : '';
          if (!clean || seen.has(clean)) continue;
          seen.add(clean);
          cardFingerprintHashes.push(await hmacSha256Hex(secret, `trial_card:${clean}`));
        }
      }
      if (emailHash || cardFingerprintHashes.length > 0) {
        const alreadyRedeemed = await options.checkTrialRedemption({
          offerId,
          emailHash,
          cardFingerprintHashes,
        });
        if (alreadyRedeemed) return false;
      }
    }
    return true;
  };
}

export function createLiveStripeBillingDeps(): StripeBillingDeps {
  const client = createServiceClient();
  const getEnv = (name: string) => Deno.env.get(name);
  const stripeSecret = getEnv('STRIPE_SECRET_KEY')?.trim() ?? '';
  const stripeBase = getEnv('STRIPE_API_BASE_URL')?.trim();
  const stripe = createStripeClient(stripeSecret, stripeBase);

  // Sec180: Ordered checkout cutover switch. Any BLOCK12_CHECKOUT_* env var arms the
  // ordered-mode deps; a complete, valid configuration activates ordered checkout while
  // a partial or invalid one fails closed (503 checkout_not_configured) and never falls
  // through to legacy. With no checkout env at all, deployed legacy defaults are untouched.
  const orderedArmed = orderedBillingEnabled(getEnv);
  const orderedReconcile = orderedArmed ? createOrderedSubscriptionRpcDeps(client) : undefined;

  return {
    getEnv,
    verifyJwt: (authHeader) => verifyUserJwt(client.auth, authHeader),
    ...createSubscriptionRpcDeps(client),
    orderedReconcile,
    checkoutOffer: resolveLiveCheckoutOffer(getEnv),
    getQuotaUsage: orderedReconcile
      ? async ({ userId, billingRootHash, periodStart, quotaLimit }) => {
          const { data, error } = await client.rpc('service_get_pro_quota_usage', {
            p_uid: userId,
            p_billing_root_hash: billingRootHash,
            p_period_start: periodStart,
            p_quota_limit: quotaLimit,
          });
          if (error || !data || typeof data !== 'object') {
            throw new Error(`Quota usage lookup failed: ${error?.message ?? 'invalid payload'}`);
          }
          const rec = data as Record<string, unknown>;
          const committedPlans = typeof rec.committed_plans === 'number' ? rec.committed_plans : -1;
          const reservedPlans = typeof rec.reserved_plans === 'number' ? rec.reserved_plans : -1;
          const usedPlans = typeof rec.used_plans === 'number' ? rec.used_plans : -1;
          const remainingPlans = typeof rec.remaining_plans === 'number' ? rec.remaining_plans : -1;
          if (
            !Number.isSafeInteger(committedPlans) || committedPlans < 0 ||
            !Number.isSafeInteger(reservedPlans) || reservedPlans < 0 ||
            !Number.isSafeInteger(usedPlans) || usedPlans < 0 ||
            !Number.isSafeInteger(remainingPlans) || remainingPlans < 0
          ) {
            throw new Error('Quota usage lookup returned invalid counters');
          }
          return { committedPlans, reservedPlans, usedPlans, remainingPlans };
        }
      : undefined,
    checkoutAttempts: orderedReconcile
      ? createOrderedCheckoutAttemptRpcDeps(client, {
          checkTrialEligibility: createLiveTrialEligibilityCheck(
            orderedReconcile.getOrderedSubscription,
            {
              getBillingHashSecret: () => getEnv('BILLING_HASH_HMAC_SECRET'),
              listCustomerCardFingerprints: async (customerId) => {
                const pms = await stripe.paymentMethods.list({
                  customer: customerId,
                  type: 'card',
                  limit: 10,
                });
                return pms.data
                  .map((pm) => pm.card?.fingerprint ?? '')
                  .filter((fp) => fp.length > 0);
              },
              checkTrialRedemption: async ({ offerId, emailHash, cardFingerprintHashes }) => {
                const { data, error } = await client.rpc('service_check_trial_redemption', {
                  p_offer_id: offerId,
                  p_email_hash: emailHash,
                  p_card_fingerprint_hashes: cardFingerprintHashes.length > 0 ? cardFingerprintHashes : null,
                });
                if (error) {
                  throw new Error(`Trial redemption check failed: ${error.message ?? 'unknown error'}`);
                }
                return data === true;
              },
            }
          ),
        })
      : undefined,
    checkRateLimit: createRateLimitChecker(client),
    createStripeCustomer: async (email, userId, idempotencyKey) => {
      const customer = await stripe.customers.create({
        email,
        metadata: { supabase_user_id: userId },
      }, idempotencyKey ? { idempotencyKey } : undefined);
      return customer.id;
    },
    createCheckoutSession: (params) => createStripeCheckoutSessionWithClient(stripe, params),
    createPortalSession: async (customerId, returnUrl) => {
      const portal = await stripe.billingPortal.sessions.create({
        customer: customerId,
        return_url: returnUrl,
      });
      return portal.url;
    },
    retrieveCheckoutSession: (sessionId) => stripe.checkout.sessions.retrieve(sessionId),
    retrieveSubscription: (subId) => stripe.subscriptions.retrieve(subId),
    listCustomerSubscriptions: async (customerId) => {
      const subscriptions: Stripe.Subscription[] = [];
      for await (const sub of stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 })) {
        subscriptions.push(sub);
      }
      return subscriptions;
    },
  };
}
