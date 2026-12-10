import type Stripe from 'stripe';
import {
  createServiceClient,
  createStripeClient,
  hmacSha256Hex,
  jsonResponse,
} from '../_shared/runtime.ts';

export interface StripeWebhookDeps {
  getEnv: (name: string) => string | undefined;
  constructEvent: (rawBody: string, signature: string, secret: string) => Promise<Stripe.Event>;
  retrieveSubscription: (subId: string) => Promise<Stripe.Subscription>;
  resolveUserByStripe: (customerId: string | null, subscriptionId: string | null) => Promise<string | null>;
  applyWebhook: (params: {
    eventId: string;
    eventType: string;
    eventCreated: number;
    userId: string | null;
    stripeCustomerId: string | null;
    stripeSubscriptionId: string | null;
    status: 'active' | 'in_grace_period' | 'expired' | null;
    cancelAtPeriodEnd: boolean;
    periodStart: string | null;
    periodEnd: string | null;
    effectiveExpiresAt: string | null;
    billingRootHash: string | null;
  }) => Promise<{ applied: boolean; reason?: string; status?: string }>;
}

function mapStripeStatus(sub: Stripe.Subscription): {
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

export async function handleStripeWebhookRequest(
  req: Request,
  deps: StripeWebhookDeps
): Promise<Response> {
  if (req.method !== 'POST') {
    return jsonResponse(req, 405, { error_code: 'method_not_allowed', message: 'Method not allowed.' });
  }

  const webhookSecret = deps.getEnv('STRIPE_WEBHOOK_SECRET')?.trim();
  const signature = req.headers.get('stripe-signature')?.trim();
  if (!webhookSecret || !signature) {
    return jsonResponse(req, 400, { error_code: 'invalid_signature', message: 'Missing Stripe signature.' });
  }

  const rawBody = await req.text();
  let event: Stripe.Event;
  try {
    event = await deps.constructEvent(rawBody, signature, webhookSecret);
  } catch {
    return jsonResponse(req, 400, { error_code: 'invalid_signature', message: 'Invalid Stripe webhook signature.' });
  }

  const hmacSecret = deps.getEnv('BILLING_HASH_HMAC_SECRET') || 'dev-hmac-secret';
  let userId: string | null = null;
  let customerId: string | null = null;
  let subscriptionId: string | null = null;
  let status: 'active' | 'in_grace_period' | 'expired' | null = null;
  let cancelAtPeriodEnd = false;
  let periodStart: string | null = null;
  let periodEnd: string | null = null;
  let effectiveExpiresAt: string | null = null;

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object as Stripe.Checkout.Session;
    subscriptionId =
      typeof session.subscription === 'string'
        ? session.subscription
        : session.subscription?.id ?? null;
    customerId =
      typeof session.customer === 'string' ? session.customer : session.customer?.id ?? null;
    userId = session.client_reference_id || session.metadata?.supabase_user_id || null;

    if (subscriptionId) {
      const sub = await deps.retrieveSubscription(subscriptionId);
      if (sub.status === 'incomplete') {
        status = null;
      } else {
        const mapped = mapStripeStatus(sub);
        status = mapped.status;
        periodStart = mapped.periodStart;
        periodEnd = mapped.periodEnd;
        effectiveExpiresAt = mapped.effectiveExpiresAt;
        cancelAtPeriodEnd = Boolean(sub.cancel_at_period_end);
        userId = userId || sub.metadata?.supabase_user_id || null;
      }
    }
  } else if (
    event.type === 'customer.subscription.created' ||
    event.type === 'customer.subscription.updated' ||
    event.type === 'customer.subscription.deleted'
  ) {
    const sub = event.data.object as Stripe.Subscription;
    subscriptionId = sub.id;
    customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer?.id ?? null;
    userId = sub.metadata?.supabase_user_id || null;
    if (event.type === 'customer.subscription.deleted') {
      status = 'expired';
      periodStart = sub.current_period_start
        ? new Date(sub.current_period_start * 1000).toISOString()
        : null;
      periodEnd = sub.current_period_end
        ? new Date(sub.current_period_end * 1000).toISOString()
        : null;
      effectiveExpiresAt = periodEnd;
    } else {
      const mapped = mapStripeStatus(sub);
      status = mapped.status;
      periodStart = mapped.periodStart;
      periodEnd = mapped.periodEnd;
      effectiveExpiresAt = mapped.effectiveExpiresAt;
      cancelAtPeriodEnd = Boolean(sub.cancel_at_period_end);
    }
  } else if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
    const invoice = event.data.object as Stripe.Invoice;
    subscriptionId =
      typeof invoice.subscription === 'string'
        ? invoice.subscription
        : invoice.subscription?.id ?? null;
    customerId =
      typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id ?? null;

    if (subscriptionId) {
      const sub = await deps.retrieveSubscription(subscriptionId);
      userId = sub.metadata?.supabase_user_id || null;
      cancelAtPeriodEnd = Boolean(sub.cancel_at_period_end);
      const mapped = mapStripeStatus(sub);
      periodStart = mapped.periodStart;
      periodEnd = mapped.periodEnd;
      if (event.type === 'invoice.paid') {
        status = mapped.status === 'expired' ? 'active' : mapped.status;
        effectiveExpiresAt = mapped.effectiveExpiresAt;
      } else {
        if (invoice.next_payment_attempt !== null) {
          status = 'in_grace_period';
          effectiveExpiresAt = new Date(
            Date.now() + 3 * 24 * 60 * 60 * 1000
          ).toISOString();
        } else {
          status = 'expired';
          effectiveExpiresAt = periodEnd;
        }
      }
    }
  } else if (event.type === 'charge.refunded') {
    const charge = event.data.object as Stripe.Charge;
    customerId =
      typeof charge.customer === 'string' ? charge.customer : charge.customer?.id ?? null;
    if (charge.amount > 0 && charge.amount_refunded >= charge.amount) {
      status = 'expired';
      effectiveExpiresAt = new Date().toISOString();
    } else {
      status = null;
    }
  }

  if (!userId && (customerId || subscriptionId)) {
    userId = await deps.resolveUserByStripe(customerId, subscriptionId);
  }

  const billingRootHash = subscriptionId
    ? await hmacSha256Hex(hmacSecret, subscriptionId)
    : null;

  const result = await deps.applyWebhook({
    eventId: event.id,
    eventType: event.type,
    eventCreated: event.created,
    userId,
    stripeCustomerId: customerId,
    stripeSubscriptionId: subscriptionId,
    status,
    cancelAtPeriodEnd,
    periodStart,
    periodEnd,
    effectiveExpiresAt,
    billingRootHash,
  });

  return jsonResponse(req, 200, { received: true, ...result });
}

export function createLiveStripeWebhookDeps(): StripeWebhookDeps {
  const client = createServiceClient();
  const stripeSecret = Deno.env.get('STRIPE_SECRET_KEY')?.trim() ?? '';
  const stripeBase = Deno.env.get('STRIPE_API_BASE_URL')?.trim();
  const stripe = createStripeClient(stripeSecret, stripeBase);

  return {
    getEnv: (name) => Deno.env.get(name),
    constructEvent: (rawBody, signature, secret) =>
      stripe.webhooks.constructEventAsync(rawBody, signature, secret),
    retrieveSubscription: (subId) => stripe.subscriptions.retrieve(subId),
    resolveUserByStripe: async (customerId, subscriptionId) => {
      const { data } = await client.rpc('service_resolve_user_by_stripe', {
        p_stripe_customer_id: customerId,
        p_stripe_subscription_id: subscriptionId,
      });
      return typeof data === 'string' ? data : null;
    },
    applyWebhook: async (params) => {
      const { data } = await client.rpc('service_apply_stripe_webhook', {
        p_event_id: params.eventId,
        p_event_type: params.eventType,
        p_event_created: params.eventCreated,
        p_uid: params.userId,
        p_stripe_customer_id: params.stripeCustomerId,
        p_stripe_subscription_id: params.stripeSubscriptionId,
        p_status: params.status,
        p_cancel_at_period_end: params.cancelAtPeriodEnd,
        p_period_start: params.periodStart,
        p_period_end: params.periodEnd,
        p_effective_expires_at: params.effectiveExpiresAt,
        p_billing_root_hash: params.billingRootHash,
      });
      return (data as { applied: boolean; reason?: string; status?: string }) ?? { applied: false };
    },
  };
}
