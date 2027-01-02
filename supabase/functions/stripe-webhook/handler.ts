import { createOrderedCheckoutAttemptRpcDeps, createLiveTrialEligibilityCheck } from '../stripe-billing/handler.ts';
import type Stripe from 'stripe';
import {
  orderedBillingEnabled,
  classifyPaymentFailure,
  computeGraceDeadline,
  resolveRefundAttribution,
  verifySettledChargeRefunds,
} from '../_shared/billingPolicy.ts';
import {
  createOrderedSubscriptionRpcDeps,
  createServiceClient,
  createStripeClient,
  hmacSha256Hex,
  jsonResponse,
  mapStripeSubscription,
  readLimitedText,
  requireBillingHashSecret,
  verifySubscriptionMatchesPrice,
  type RpcClient,
} from '../_shared/runtime.ts';

const INVOICE_GRACE_SECONDS = 3 * 24 * 60 * 60;
const MAX_WEBHOOK_REQUEST_BYTES = 524_288;
const MIN_VALID_UNIX_SECONDS = 946_684_800;
const MAX_VALID_UNIX_SECONDS = 4_102_444_800;

function isValidUnixSeconds(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MIN_VALID_UNIX_SECONDS &&
    value <= MAX_VALID_UNIX_SECONDS
  );
}

export function isActualTrialEnrollment(
  session: Stripe.Checkout.Session,
  sub: Stripe.Subscription
): boolean {
  if (
    session.metadata?.replaces_subscription_id?.trim() ||
    session.metadata?.checkout_offer_type === 'immediate_paid'
  ) {
    return false;
  }
  if (sub.status === 'trialing') {
    return true;
  }
  if (
    typeof sub.trial_start === 'number' &&
    typeof sub.trial_end === 'number' &&
    Number.isSafeInteger(sub.trial_start) &&
    Number.isSafeInteger(sub.trial_end) &&
    sub.trial_start > 0 &&
    sub.trial_end > sub.trial_start
  ) {
    return true;
  }
  return false;
}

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
  }) => Promise<{
    applied: boolean;
    reason?: string;
    status?: string;
    needs_reconciliation?: boolean;
    state_revision?: number;
    current_subscription_id?: string | null;
  }>;
  orderedWebhookMode?: boolean;
  recordCheckout?: (input: CheckoutEvent) => Promise<void>;
  listRefunds?: (chargeId: string) => Promise<{ data: Stripe.Refund[]; has_more: boolean }>;
  retrieveInvoice?: (invoiceId: string) => Promise<{
    id: string;
    subscription: string | null;
    customer: string | null;
  }>;
  getAccountBillingSnapshot?: (userId: string) => Promise<{
    stripeCustomerId: string | null;
    currentSubscriptionId: string | null;
    supersededSubscriptionIds: string[];
  }>;
  paymentFailurePolicy?: {
    policyGraceSeconds: number | null;
    resolveFirstFailureUnixSeconds: (
      invoiceId: string,
      context?: { userId?: string | null; subscriptionId?: string | null; eventCreated?: number }
    ) => Promise<number | null>;
    hasPriorPaidInvoice: (subscriptionId: string) => Promise<boolean>;
    clearPaymentFailure?: (params: {
      userId: string;
      subscriptionId: string;
      invoiceId: string;
      eventCreated?: number;
    }) => Promise<void>;
  };
  recordTrialRedemption?: (params: {
    userId: string;
    offerId: string;
    customerEmail?: string | null;
    cardFingerprint?: string | null;
    stripeCustomerId: string | null;
    stripeSubscriptionId: string | null;
  }) => Promise<void>;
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

  const bodyRead = await readLimitedText(req, MAX_WEBHOOK_REQUEST_BYTES);
  if (!bodyRead.ok) {
    return jsonResponse(req, 413, { error_code: 'payload_too_large', message: 'Webhook payload exceeds size limit.' });
  }
  const rawBody = bodyRead.text;
  let event: Stripe.Event;
  try {
    event = await deps.constructEvent(rawBody, signature, webhookSecret);
  } catch {
    return jsonResponse(req, 400, { error_code: 'invalid_signature', message: 'Invalid Stripe webhook signature.' });
  }

  let userId: string | null = null;
  let customerId: string | null = null;
  let subscriptionId: string | null = null;
  let status: 'active' | 'in_grace_period' | 'expired' | null = null;
  let cancelAtPeriodEnd = false;
  let periodStart: string | null = null;
  let periodEnd: string | null = null;
  let effectiveExpiresAt: string | null = null;

  const expectedPriceId = deps.getEnv('STRIPE_PRO_MONTHLY_PRICE_ID')?.trim() || undefined;

  if (event.type === 'checkout.session.completed' || (deps.orderedWebhookMode && event.type === 'checkout.session.expired')) {
    const session = event.data.object as Stripe.Checkout.Session;
    subscriptionId =
      typeof session.subscription === 'string'
        ? session.subscription
        : session.subscription?.id ?? null;
    customerId =
      typeof session.customer === 'string' ? session.customer : session.customer?.id ?? null;
    const refUid = session.client_reference_id?.trim() || null;
    const metaUid = session.metadata?.supabase_user_id?.trim() || null;
    const ownerConflict = Boolean(deps.orderedWebhookMode && refUid && metaUid && refUid !== metaUid);
    userId = ownerConflict ? null : refUid || metaUid || null;

    let sub: Stripe.Subscription | null = null;
    if (event.type === 'checkout.session.completed' && subscriptionId) {
      sub = await deps.retrieveSubscription(subscriptionId);
      const subMetaUid = sub.metadata?.supabase_user_id?.trim() || null;
      const subOwnerConflict = Boolean(
        deps.orderedWebhookMode && userId && subMetaUid && subMetaUid !== userId
      );
      const priceMatches = verifySubscriptionMatchesPrice(sub, expectedPriceId);
      if (sub.status === 'incomplete' || ownerConflict || subOwnerConflict || !priceMatches) {
        status = null;
      } else {
        const mapped = mapStripeSubscription(sub);
        status = mapped.status;
        periodStart = mapped.periodStart;
        periodEnd = mapped.periodEnd;
        effectiveExpiresAt = mapped.effectiveExpiresAt;
        cancelAtPeriodEnd = Boolean(sub.cancel_at_period_end);
        userId = userId || subMetaUid || null;
      }
    }
    if (deps.orderedWebhookMode && deps.recordCheckout) {
      try {
        if (!userId || !customerId || session.status !== (event.type === 'checkout.session.completed' ? 'complete' : 'expired')) {
          throw Error('Incomplete checkout event');
        }
        await deps.recordCheckout({session, userId, customerId, subscription: sub, created: event.created});
      } catch {
        return jsonResponse(req, 500, {error_code:'checkout_deferred', message:'Checkout processing must be retried.'});
      }
    }
    if (
      event.type === 'checkout.session.completed' &&
      deps.recordTrialRedemption &&
      userId &&
      sub &&
      status !== null &&
      isActualTrialEnrollment(session, sub)
    ) {
      const offerId =
        session.metadata?.offer_id?.trim() ||
        deps.getEnv('BLOCK12_CHECKOUT_OFFER_ID')?.trim() ||
        'default';
      const customerEmail = session.customer_details?.email ?? session.customer_email ?? null;
      try {
        await deps.recordTrialRedemption({
          userId,
          offerId,
          customerEmail,
          stripeCustomerId: customerId,
          stripeSubscriptionId: subscriptionId,
        });
      } catch {
        return jsonResponse(req, 500, {
          error_code: 'trial_redemption_failed',
          message: 'Unable to record trial redemption; retry webhook.',
        });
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
    if (!verifySubscriptionMatchesPrice(sub, expectedPriceId)) {
      status = null;
    } else if (deps.orderedWebhookMode && sub.status === 'past_due' && event.type !== 'customer.subscription.deleted') {
      // Only the invoice failure policy can establish grace.
      status = null;
    } else if (event.type === 'customer.subscription.deleted') {
      status = 'expired';
      periodStart = sub.current_period_start
        ? new Date(sub.current_period_start * 1000).toISOString()
        : null;
      periodEnd = sub.current_period_end
        ? new Date(sub.current_period_end * 1000).toISOString()
        : null;
      effectiveExpiresAt = periodEnd;
    } else {
      const mapped = mapStripeSubscription(sub);
      status = mapped.status;
      periodStart = mapped.periodStart;
      periodEnd = mapped.periodEnd;
      effectiveExpiresAt = mapped.effectiveExpiresAt;
      cancelAtPeriodEnd = Boolean(sub.cancel_at_period_end);
    }
  } else if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
    if (!isValidUnixSeconds(event.created)) {
      return jsonResponse(req, 200, {
        received: true,
        applied: false,
        reason: 'invalid_event_timestamp',
      });
    }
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
      const mapped = mapStripeSubscription(sub);
      periodStart = mapped.periodStart;
      periodEnd = mapped.periodEnd;
      if (!verifySubscriptionMatchesPrice(sub, expectedPriceId)) {
        status = null;
        effectiveExpiresAt = null;
      } else if (event.type === 'invoice.paid') {
        if (sub.status === 'active') {
          status = mapped.status;
          effectiveExpiresAt = mapped.effectiveExpiresAt;
        } else {
          status = null;
          effectiveExpiresAt = null;
        }
      } else if (deps.orderedWebhookMode && deps.paymentFailurePolicy) {
        if (sub.status === 'trialing') {
          status = null;
          effectiveExpiresAt = null;
        } else {
          const priorPaid = await deps.paymentFailurePolicy.hasPriorPaidInvoice(subscriptionId);
          const failureKind = classifyPaymentFailure({
            billingReason:
              typeof invoice.billing_reason === 'string' ? invoice.billing_reason : null,
            hasPriorPaidInvoice: priorPaid,
          });
          if (sub.status === 'past_due' && isValidUnixSeconds(invoice.next_payment_attempt)) {
            const invoiceId = typeof invoice.id === 'string' ? invoice.id.trim() : '';
            if (!invoiceId) {
              status = null;
              effectiveExpiresAt = null;
            } else {
              const resolvedUidForFailure =
                userId ?? (await deps.resolveUserByStripe(customerId, subscriptionId));
              let firstFailureSec: number | null;
              try {
                firstFailureSec = await deps.paymentFailurePolicy.resolveFirstFailureUnixSeconds(
                  invoiceId,
                  {
                    userId: resolvedUidForFailure,
                    subscriptionId,
                    eventCreated: event.created,
                  }
                );
              } catch {
                return jsonResponse(req, 500, {
                  error_code: 'payment_failure_tracking_failed',
                  message: 'Unable to record payment failure state; retry webhook.',
                });
              }
              const grace = computeGraceDeadline({
                firstFailureUnixSeconds: firstFailureSec,
                policyGraceSeconds: deps.paymentFailurePolicy.policyGraceSeconds,
              });
              if (grace.ok && failureKind === 'renewal_failure') {
                status = 'in_grace_period';
                effectiveExpiresAt = grace.deadlineIso;
              } else {
                status = null;
                effectiveExpiresAt = null;
              }
            }
          } else if (
            (sub.status === 'past_due' ||
              sub.status === 'unpaid' ||
              sub.status === 'incomplete_expired') &&
            invoice.next_payment_attempt === null
          ) {
            status = 'expired';
            effectiveExpiresAt = periodEnd;
          } else {
            status = null;
            effectiveExpiresAt = null;
          }
        }
      } else {
        if (sub.status === 'past_due') {
          if (invoice.next_payment_attempt === null) {
            status = 'expired';
            effectiveExpiresAt = periodEnd;
          } else if (
            invoice.billing_reason === 'subscription_create'
          ) {
            status = null;
            effectiveExpiresAt = null;
          } else if (
            isValidUnixSeconds(invoice.next_payment_attempt) &&
            isValidUnixSeconds(event.created)
          ) {
            status = 'in_grace_period';
            effectiveExpiresAt = new Date(
              (event.created + INVOICE_GRACE_SECONDS) * 1000
            ).toISOString();
          } else {
            status = null;
            effectiveExpiresAt = null;
          }
        } else if (
          (sub.status === 'unpaid' || sub.status === 'incomplete_expired') &&
          invoice.next_payment_attempt === null
        ) {
          status = 'expired';
          effectiveExpiresAt = periodEnd;
        } else {
          status = null;
          effectiveExpiresAt = null;
        }
      }
    }
  } else if (event.type === 'charge.refunded') {
    const charge = event.data.object as Stripe.Charge;
    customerId =
      typeof charge.customer === 'string' ? charge.customer : charge.customer?.id ?? null;
    if (deps.orderedWebhookMode) {
      if (!deps.retrieveInvoice || !deps.getAccountBillingSnapshot) {
        status = null;
        effectiveExpiresAt = null;
      } else {
        const invoiceId =
          typeof charge.invoice === 'string'
            ? charge.invoice
            : charge.invoice && typeof charge.invoice === 'object'
              ? charge.invoice.id ?? null
              : null;
        if (!invoiceId) {
          status = null;
          effectiveExpiresAt = null;
        } else {
          let inv: { id: string; subscription: string | null; customer: string | null };
          try {
            inv = await deps.retrieveInvoice(invoiceId);
          } catch {
            return jsonResponse(req, 500, {
              error_code: 'invoice_lookup_failed',
              message: 'Temporary invoice lookup failure; retry webhook.',
            });
          }
          const invIdValid = typeof inv.id === 'string' && inv.id.trim() === invoiceId.trim();
          const invCustValid =
            typeof inv.customer === 'string' &&
            inv.customer.trim().length > 0 &&
            typeof customerId === 'string' &&
            customerId.trim().length > 0 &&
            inv.customer.trim() === customerId.trim();
          let refunds = charge.refunds as { data?: unknown; has_more?: unknown } | null | undefined;
          if (deps.listRefunds && (!charge.refunds?.data?.length || charge.refunds.has_more)) {
            try {
              refunds = await deps.listRefunds(charge.id);
            } catch {
              return jsonResponse(req, 500, {
                error_code: 'refund_lookup_failed',
                message: 'Temporary refund lookup failure; retry webhook.',
              });
            }
          }
          const refundCheck = verifySettledChargeRefunds({
            chargeId: typeof charge.id === 'string' ? charge.id : null,
            chargeAmountCents: charge.amount,
            amountRefundedCents: charge.amount_refunded,
            refunds,
          });
          if (!refundCheck.ok && refundCheck.retryable) {
            return jsonResponse(req, 500, {
              error_code: 'refund_list_incomplete',
              message: 'Incomplete refund list; retry webhook.',
            });
          }
          const resolvedUid =
            userId ?? (await deps.resolveUserByStripe(customerId, inv.subscription));
          if (!resolvedUid || !invIdValid || !invCustValid || !refundCheck.ok) {
            status = null;
            effectiveExpiresAt = null;
          } else {
            const acct = await deps.getAccountBillingSnapshot(resolvedUid);
            const attr = resolveRefundAttribution({
              refundId: refundCheck.refundId,
              chargeId: typeof charge.id === 'string' ? charge.id : null,
              invoiceId: inv.id,
              invoiceSubscriptionId: inv.subscription,
              refundCustomerId: inv.customer,
              resolvedAccountUserId: resolvedUid,
              accountCustomerId: acct.stripeCustomerId,
              currentSubscriptionId: acct.currentSubscriptionId,
              supersededSubscriptionIds: acct.supersededSubscriptionIds,
              amountRefundedCents: refundCheck.settledAmountCents,
              chargeAmountCents: charge.amount ?? 0,
            });
            if (attr.ok && attr.isFullRefund && refundCheck.isFullRefund) {
              userId = attr.userId;
              subscriptionId = attr.subscriptionId;
              status = 'expired';
              effectiveExpiresAt = isValidUnixSeconds(event.created)
                ? new Date(event.created * 1000).toISOString()
                : null;
            } else {
              status = null;
              effectiveExpiresAt = null;
            }
          }
        }
      }
    } else if (charge.amount > 0 && charge.amount_refunded >= charge.amount) {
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
    ? await hmacSha256Hex(
        requireBillingHashSecret(deps.getEnv('BILLING_HASH_HMAC_SECRET')),
        subscriptionId
      )
    : null;

  let result: {
    applied: boolean;
    reason?: string;
    status?: string;
    needs_reconciliation?: boolean;
    state_revision?: number;
    current_subscription_id?: string | null;
  };
  try {
    result = await deps.applyWebhook({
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
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('subscription_ownership_deleted_account:')) {
      return jsonResponse(req, 200, {
        received: true,
        applied: false,
        reason: 'deleted_account',
      });
    }
    if (!deps.orderedWebhookMode) throw err;
    const isOwnership =
      msg.includes('subscription_ownership_customer_conflict:') ||
      msg.includes('subscription_ownership_subscription_conflict:') ||
      msg.includes('subscription_ownership_ambiguous_');
    return jsonResponse(
      req,
      isOwnership ? 409 : 500,
      {
        error_code: isOwnership ? 'ownership_conflict' : 'webhook_processing_failed',
        message: 'Unable to apply webhook event.',
      }
    );
  }

  if (
    event.type === 'invoice.paid' &&
    result.applied === true &&
    status === 'active' &&
    userId &&
    subscriptionId &&
    deps.paymentFailurePolicy?.clearPaymentFailure
  ) {
    const paidInvoice = event.data.object as Stripe.Invoice;
    const paidInvoiceId = typeof paidInvoice.id === 'string' ? paidInvoice.id.trim() : '';
    if (paidInvoiceId) {
      try {
        await deps.paymentFailurePolicy.clearPaymentFailure({
          userId,
          subscriptionId,
          invoiceId: paidInvoiceId,
          eventCreated: event.created,
        });
      } catch {
        if (deps.orderedWebhookMode) {
          return jsonResponse(req, 500, {
            error_code: 'payment_failure_clear_failed',
            message: 'Unable to clear payment failure state; retry webhook.',
          });
        }
      }
    }
  }

  if (deps.orderedWebhookMode) {
    const SAFE_ORDERED_REASONS = new Set([
      'duplicate_event',
      'stale_event',
      'historical_subscription_ignored',
      'same_second_noop',
      'same_second_reconciliation_required',
      'ignored',
    ]);
    if (!result || typeof result !== 'object' || typeof result.applied !== 'boolean') {
      return jsonResponse(req, 500, {
        error_code: 'invalid_webhook_response',
        message: 'Webhook handler received malformed database response.',
      });
    }
    if (result.applied === false && (!result.reason || !SAFE_ORDERED_REASONS.has(result.reason))) {
      return jsonResponse(req, 500, {
        error_code: 'unrecognized_webhook_outcome',
        message: 'Webhook outcome could not be verified.',
      });
    }
    if (result.reason === 'same_second_reconciliation_required') {
      return jsonResponse(req, 200, {
        received: true,
        applied: false,
        reason: 'same_second_reconciliation_required',
        needs_reconciliation: true,
      });
    }
    return jsonResponse(req, 200, { received: true, ...result });
  }

  return jsonResponse(req, 200, { received: true, ...result });
}

export function createStripeWebhookRpcDeps(
  client: RpcClient
): Pick<StripeWebhookDeps, 'resolveUserByStripe' | 'applyWebhook'> {
  return {
    resolveUserByStripe: async (customerId, subscriptionId) => {
      const { data, error } = await client.rpc('service_resolve_user_by_stripe', {
        p_stripe_customer_id: customerId,
        p_stripe_subscription_id: subscriptionId,
      });
      if (error) {
        throw new Error(
          `service_resolve_user_by_stripe failed: ${error.message ?? 'unknown error'}`
        );
      }
      return typeof data === 'string' ? data : null;
    },
    applyWebhook: async (params) => {
      const { data, error } = await client.rpc('service_apply_stripe_webhook', {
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
      if (error) {
        throw new Error(
          `service_apply_stripe_webhook failed: ${error.message ?? 'unknown error'}`
        );
      }
      if (data === null || data === undefined) {
        throw new Error('service_apply_stripe_webhook returned no result');
      }
      return data as { applied: boolean; reason?: string; status?: string };
    },
  };
}

type CheckoutEvent = {
  session: Stripe.Checkout.Session;
  userId: string;
  customerId: string;
  subscription: Stripe.Subscription | null;
  created: number;
};

function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === 'string' ? value : value?.id ?? null;
}

export function createOrderedWebhookAdapters(
  client: RpcClient,
  stripe: Stripe,
  getEnv: (name: string) => string | undefined,
): Partial<StripeWebhookDeps> {
  const ordered = createOrderedSubscriptionRpcDeps(client);
  const ledger = createOrderedCheckoutAttemptRpcDeps(client, {
    checkTrialEligibility: createLiveTrialEligibilityCheck(ordered.getOrderedSubscription),
  });
  const grace = getEnv('BLOCK12_RENEWAL_GRACE_SECONDS')?.trim() ?? '';
  const policyGraceSeconds = /^\d+$/.test(grace) && Number.isSafeInteger(Number(grace)) ? Number(grace) : null;
  return {
    orderedWebhookMode: true,
    retrieveInvoice: async id => {
      const invoice = await stripe.invoices.retrieve(id);
      return { id: invoice.id!, customer: stripeId(invoice.customer), subscription: stripeId(invoice.subscription) };
    },
    getAccountBillingSnapshot: async uid => {
      const { data, error } = await client.rpc('service_get_account_billing_snapshot', { p_uid: uid });
      if (!error && data && typeof data === 'object') {
        const rec = data as {
          stripe_customer_id?: unknown;
          current_subscription_id?: unknown;
          superseded_subscription_ids?: unknown;
        };
        return {
          stripeCustomerId: typeof rec.stripe_customer_id === 'string' ? rec.stripe_customer_id : null,
          currentSubscriptionId:
            typeof rec.current_subscription_id === 'string' ? rec.current_subscription_id : null,
          supersededSubscriptionIds: Array.isArray(rec.superseded_subscription_ids)
            ? rec.superseded_subscription_ids.filter((v): v is string => typeof v === 'string')
            : [],
        };
      }
      const state = await ordered.getOrderedSubscription(uid);
      return { stripeCustomerId: state.stripe_customer_id ?? null,
        currentSubscriptionId: state.stripe_subscription_id ?? null, supersededSubscriptionIds: [] };
    },
    listRefunds: async charge => {
      const data: Stripe.Refund[] = [];
      for await (const item of stripe.refunds.list({ charge, limit: 100 })) data.push(item);
      return { data, has_more: false };
    },
    paymentFailurePolicy: {
      policyGraceSeconds,
      hasPriorPaidInvoice: async subscription => {
        for await (const inv of stripe.invoices.list({ subscription, status: 'paid', limit: 100 })) {
          if (inv.amount_paid > 0) return true;
        }
        return false;
      },
      clearPaymentFailure: async ({ userId, subscriptionId, invoiceId, eventCreated }) => {
        const { error } = await client.rpc('service_clear_payment_failure', {
          p_uid: userId,
          p_stripe_subscription_id: subscriptionId,
          p_invoice_id: invoiceId,
          p_event_created: isValidUnixSeconds(eventCreated) ? eventCreated : null,
        });
        if (error) {
          throw new Error(`service_clear_payment_failure failed: ${error.message ?? 'unknown error'}`);
        }
      },
      resolveFirstFailureUnixSeconds: async (invoiceId, context) => {
        if (!invoiceId || policyGraceSeconds === null) return null;
        const subscriptionId = context?.subscriptionId?.trim() ?? '';
        if (!context?.userId || !subscriptionId || !isValidUnixSeconds(context.eventCreated)) {
          return null;
        }
        const { data, error } = await client.rpc('service_record_or_get_first_payment_failure', {
          p_uid: context.userId,
          p_stripe_subscription_id: subscriptionId,
          p_invoice_id: invoiceId,
          p_event_created: context.eventCreated,
          p_policy_grace_seconds: policyGraceSeconds,
        });
        if (error) {
          throw new Error(
            `service_record_or_get_first_payment_failure failed: ${error.message ?? 'unknown error'}`
          );
        }
        if (isValidUnixSeconds(data)) {
          return data;
        }
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          const rec = data as { applicable?: unknown; first_failed_at?: unknown };
          if (rec.applicable === false) {
            return null;
          }
          if (rec.applicable === true && isValidUnixSeconds(rec.first_failed_at)) {
            return rec.first_failed_at;
          }
        }
        throw new Error('service_record_or_get_first_payment_failure returned an invalid payload');
      },
    },
    recordTrialRedemption: async ({
      userId,
      offerId,
      customerEmail,
      cardFingerprint,
      stripeCustomerId,
      stripeSubscriptionId,
    }) => {
      const secret = requireBillingHashSecret(getEnv('BILLING_HASH_HMAC_SECRET'));
      const emailHash = customerEmail?.trim()
        ? await hmacSha256Hex(secret, `trial_email:${customerEmail.trim().toLowerCase()}`)
        : null;
      const cardFps: string[] = [];
      if (cardFingerprint?.trim()) {
        cardFps.push(cardFingerprint.trim());
      } else if (stripeCustomerId) {
        const pms = await stripe.paymentMethods.list({
          customer: stripeCustomerId,
          type: 'card',
          limit: 10,
        });
        for (const pm of pms.data) {
          const fp = pm.card?.fingerprint?.trim();
          if (fp) cardFps.push(fp);
        }
      }
      const uniqueCardHashes: string[] = [];
      const seenFp = new Set<string>();
      for (const fp of cardFps) {
        if (seenFp.has(fp)) continue;
        seenFp.add(fp);
        uniqueCardHashes.push(await hmacSha256Hex(secret, `trial_card:${fp}`));
      }
      if (!emailHash && uniqueCardHashes.length === 0) {
        throw new Error('Trial redemption requires at least one email or card fingerprint identity');
      }
      const { error } = await client.rpc('service_record_trial_redemption', {
        p_uid: userId,
        p_offer_id: offerId,
        p_email_hash: emailHash,
        p_card_fingerprint_hashes: uniqueCardHashes.length > 0 ? uniqueCardHashes : null,
        p_stripe_customer_id: stripeCustomerId,
        p_stripe_subscription_id: stripeSubscriptionId,
      });
      if (error) {
        throw new Error(`service_record_trial_redemption failed: ${error.message ?? 'unknown error'}`);
      }
    },
    recordCheckout: async ({session, customerId, userId, subscription, created}) => {
      const attemptId = session.metadata?.checkout_attempt_id;
      if (!attemptId || session.mode !== 'subscription' || session.client_reference_id !== userId ||
          session.metadata?.supabase_user_id !== userId || !session.id) throw Error('Checkout mismatch');
      if (session.status === 'expired') {
        const { data, error } = await client.rpc('service_get_open_checkout_attempt', { p_uid: userId });
        const row = data as { found?: boolean; attempt?: Record<string, unknown> };
        if (error || !row || typeof row.found !== 'boolean') throw Error('Checkout lookup failed');
        if (!row.found || (row.attempt && row.attempt.id !== attemptId)) return;
        const attempt = row.attempt;
        if (!attempt || attempt.stripe_customer_id !== customerId) throw Error('Checkout mismatch');
        if (!attempt.stripe_checkout_session_id &&
            (attempt.status === 'provider_dispatching' || attempt.status === 'provider_uncertain')) {
          const bound = await ledger.bindSession({userId, attemptId, stripeCustomerId: customerId,
            sessionId: session.id, checkoutUrl: ''});
          if (!bound.ok) throw Error('Expired checkout could not bind');
        } else if (attempt.stripe_checkout_session_id !== session.id) throw Error('Session mismatch');
        const transition = await ledger.transitionAttempt!({userId,attemptId, stripeCustomerId: customerId,
          expectedStatus: attempt.status === 'locally_abandoned' ? 'locally_abandoned' : 'session_created',
          expectedSessionId: session.id, toStatus: 'provider_expired'});
        if (!transition.ok) throw Error('Expiry deferred');
        return;
      }
      if (session.status !== 'complete' || !subscription ||
          stripeId(subscription.customer) !== customerId || subscription.id !== stripeId(session.subscription) ||
          subscription.metadata?.supabase_user_id !== userId) throw Error('Subscription mismatch');
      const state = await ordered.getOrderedSubscription(userId);
      if (state.stripe_customer_id !== customerId) throw Error('Customer mismatch');
      const completion = await ledger.completeAttempt!({userId, attemptId, sessionId:session.id, stripeCustomerId:customerId});
      if (!completion.ok || completion.reconciliationRequired) throw Error('Completion requires review');
      const previous = state.stripe_subscription_id;
      if (!previous || previous === subscription.id || session.metadata?.replaces_subscription_id !== previous) return;
      const mapped = mapStripeSubscription(subscription);
      if (mapped.status !== 'active' || !mapped.periodStart || !mapped.periodEnd ||
          Date.parse(mapped.periodStart) > Date.now() || Date.parse(mapped.periodEnd) <= Date.now()) {
        throw Error('Waiting for replacement payment');
      }
      await ordered.reconcileSubscription({
        userId, stripeCustomerId: customerId, stripeSubscriptionId: subscription.id, status: 'active',
        cancelAtPeriodEnd: subscription.cancel_at_period_end, periodStart: mapped.periodStart,
        periodEnd: mapped.periodEnd, effectiveExpiresAt: mapped.periodEnd,
        billingRootHash: await hmacSha256Hex(requireBillingHashSecret(getEnv('BILLING_HASH_HMAC_SECRET')), subscription.id),
        expectedRevision: state.state_revision, providerEventCreated: created,
        allowSubscriptionReplacement: true, source: 'checkout_session_reconcile', syncedAt: new Date().toISOString(),
      });
    },
  };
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
    ...createStripeWebhookRpcDeps(client),
    ...(orderedBillingEnabled(name => Deno.env.get(name))
      ? createOrderedWebhookAdapters(client, stripe, name => Deno.env.get(name)) : {}),
  };
}
