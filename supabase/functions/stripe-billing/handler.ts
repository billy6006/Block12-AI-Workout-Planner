import type { User } from '@supabase/supabase-js';
import type Stripe from 'stripe';
import {
  createServiceClient,
  createStripeClient,
  handleOptions,
  hmacSha256Hex,
  jsonResponse,
  resolveAllowedOrigin,
  verifyUserJwt,
} from '../_shared/runtime.ts';
import type { SubscriptionRow } from '../generate-plan/handler.ts';

const COOLDOWN_MS = 60_000;

export interface StripeBillingDeps {
  getEnv: (name: string) => string | undefined;
  verifyJwt: (authHeader: string | null) => Promise<{ ok: true; user: User } | { ok: false }>;
  getSubscription: (userId: string) => Promise<SubscriptionRow>;
  upsertSubscription: (params: {
    userId: string;
    stripeCustomerId: string | null;
    stripeSubscriptionId: string | null;
    status: 'active' | 'in_grace_period' | 'expired';
    cancelAtPeriodEnd: boolean;
    periodStart: string | null;
    periodEnd: string | null;
    effectiveExpiresAt: string | null;
    billingRootHash: string | null;
    syncedAt: string | null;
  }) => Promise<void>;
  createStripeCustomer: (email: string | undefined, userId: string) => Promise<string>;
  createCheckoutSession: (params: {
    customerId: string;
    userId: string;
    priceId: string;
    successUrl: string;
    cancelUrl: string;
  }) => Promise<string | null>;
  createPortalSession: (customerId: string, returnUrl: string) => Promise<string>;
  retrieveCheckoutSession: (sessionId: string) => Promise<Stripe.Checkout.Session>;
  retrieveSubscription: (subId: string) => Promise<Stripe.Subscription>;
  listCustomerSubscriptions: (customerId: string) => Promise<Stripe.Subscription[]>;
  nowMs?: () => number;
}

function mapStripeSubscription(sub: Stripe.Subscription): {
  status: 'active' | 'in_grace_period' | 'expired';
  periodStart: string | null;
  periodEnd: string | null;
  effectiveExpiresAt: string | null;
} {
  const periodStart = sub.current_period_start
    ? new Date(sub.current_period_start * 1000).toISOString()
    : null;
  const periodEnd = sub.current_period_end
    ? new Date(sub.current_period_end * 1000).toISOString()
    : null;
  if (sub.status === 'active' || sub.status === 'trialing') {
    return { status: 'active', periodStart, periodEnd, effectiveExpiresAt: periodEnd };
  }
  if (sub.status === 'past_due') {
    const graceMs = sub.current_period_end
      ? sub.current_period_end * 1000 + 3 * 24 * 60 * 60 * 1000
      : Date.now() + 3 * 24 * 60 * 60 * 1000;
    return {
      status: 'in_grace_period',
      periodStart,
      periodEnd,
      effectiveExpiresAt: new Date(graceMs).toISOString(),
    };
  }
  return { status: 'expired', periodStart, periodEnd, effectiveExpiresAt: periodEnd };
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

  let body: { action?: unknown; sessionId?: unknown };
  try {
    body = (await req.json()) as { action?: unknown; sessionId?: unknown };
  } catch {
    return jsonResponse(
      req,
      400,
      { error_code: 'invalid_json', message: 'Request body must be valid JSON.' },
      allowedOrigins
    );
  }

  const action = typeof body.action === 'string' ? body.action : '';
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  const sub = await deps.getSubscription(user.id);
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
      sub.stripe_customer_id || (await deps.createStripeCustomer(user.email, user.id));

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

    const checkoutUrl = await deps.createCheckoutSession({
      customerId,
      userId: user.id,
      priceId,
      successUrl: `${origin}/pro/success?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${origin}/pro`,
    });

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

    const hmacSecret = deps.getEnv('BILLING_HASH_HMAC_SECRET') || 'dev-hmac-secret';

    if (sessionId) {
      const checkoutSession = await deps.retrieveCheckoutSession(sessionId);
      const ownerMatches =
        checkoutSession.client_reference_id === user.id ||
        checkoutSession.metadata?.supabase_user_id === user.id;

      if (!ownerMatches) {
        return jsonResponse(
          req,
          403,
          { error_code: 'forbidden', message: 'Checkout session belongs to a different account.' },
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
        const mapped = mapStripeSubscription(stripeSub);
        const billingRootHash = await hmacSha256Hex(hmacSecret, stripeSub.id);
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

    const subs = await deps.listCustomerSubscriptions(sub.stripe_customer_id);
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
    const billingRootHash = await hmacSha256Hex(hmacSecret, chosen.id);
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

export function createLiveStripeBillingDeps(): StripeBillingDeps {
  const client = createServiceClient();
  const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY')?.trim() ?? '';
  const stripeBase = Deno.env.get('STRIPE_API_BASE_URL')?.trim();
  const stripe = createStripeClient(stripeSecret, stripeBase);

  return {
    getEnv: (name) => Deno.env.get(name),
    verifyJwt: (authHeader) => verifyUserJwt(client.auth, authHeader),
    getSubscription: async (userId) => {
      const { data, error } = await client.rpc('service_get_subscription', { p_uid: userId });
      if (error || !data) return { found: false, is_comped: false };
      return data as SubscriptionRow;
    },
    upsertSubscription: async (params) => {
      await client.rpc('service_upsert_subscription', {
        p_uid: params.userId,
        p_stripe_customer_id: params.stripeCustomerId,
        p_stripe_subscription_id: params.stripeSubscriptionId,
        p_status: params.status,
        p_cancel_at_period_end: params.cancelAtPeriodEnd,
        p_period_start: params.periodStart,
        p_period_end: params.periodEnd,
        p_effective_expires_at: params.effectiveExpiresAt,
        p_billing_root_hash: params.billingRootHash,
        p_last_event_created: null,
        p_synced_at: params.syncedAt,
      });
    },
    createStripeCustomer: async (email, userId) => {
      const customer = await stripe.customers.create({
        email,
        metadata: { supabase_user_id: userId },
      });
      return customer.id;
    },
    createCheckoutSession: async (params) => {
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        customer: params.customerId,
        client_reference_id: params.userId,
        line_items: [{ price: params.priceId, quantity: 1 }],
        metadata: { supabase_user_id: params.userId },
        subscription_data: { metadata: { supabase_user_id: params.userId } },
        success_url: params.successUrl,
        cancel_url: params.cancelUrl,
      });
      return session.url;
    },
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
      const res = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 3 });
      return res.data;
    },
  };
}
