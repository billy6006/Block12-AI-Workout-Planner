export type RefundResolution =
  | {
      ok: true;
      action: 'apply_refund_review';
      refundId: string;
      chargeId: string;
      invoiceId: string;
      subscriptionId: string;
      userId: string;
      isFullRefund: boolean;
    }
  | {
      ok: false;
      reason:
        | 'missing_refund_identity'
        | 'ambiguous_attribution'
        | 'historical_subscription_ignored'
        | 'cross_account_blocked';
    };

export interface RefundAttributionInput {
  refundId: string | null;
  chargeId: string | null;
  invoiceId: string | null;
  invoiceSubscriptionId: string | null;
  refundCustomerId: string | null;
  resolvedAccountUserId: string | null;
  accountCustomerId: string | null;
  currentSubscriptionId: string | null;
  supersededSubscriptionIds: readonly string[];
  amountRefundedCents: number;
  chargeAmountCents: number;
}

export function resolveRefundAttribution(input: RefundAttributionInput): RefundResolution {
  const refundId = input.refundId?.trim() ?? '';
  const chargeId = input.chargeId?.trim() ?? '';
  const invoiceId = input.invoiceId?.trim() ?? '';
  const invoiceSubId = input.invoiceSubscriptionId?.trim() ?? '';
  const currentSubId = input.currentSubscriptionId?.trim() ?? '';
  const accountCustId = input.accountCustomerId?.trim() ?? '';
  const refundCustId = input.refundCustomerId?.trim() ?? '';
  if (!refundId || !chargeId) {
    return { ok: false, reason: 'missing_refund_identity' };
  }
  if (!invoiceId || !invoiceSubId || !input.resolvedAccountUserId || !currentSubId) {
    return { ok: false, reason: 'ambiguous_attribution' };
  }
  if (!accountCustId || !refundCustId || accountCustId !== refundCustId) {
    return { ok: false, reason: 'cross_account_blocked' };
  }
  if (input.supersededSubscriptionIds.includes(invoiceSubId)) {
    return { ok: false, reason: 'historical_subscription_ignored' };
  }
  if (currentSubId !== invoiceSubId) {
    return { ok: false, reason: 'ambiguous_attribution' };
  }
  const isFullRefund =
    Number.isSafeInteger(input.chargeAmountCents) &&
    input.chargeAmountCents > 0 &&
    Number.isSafeInteger(input.amountRefundedCents) &&
    input.amountRefundedCents >= input.chargeAmountCents;

  return {
    ok: true,
    action: 'apply_refund_review',
    refundId,
    chargeId,
    invoiceId,
    subscriptionId: invoiceSubId,
    userId: input.resolvedAccountUserId,
    isFullRefund,
  };
}

export type PaymentFailureKind = 'first_payment_failure' | 'renewal_failure' | 'unknown';

export function classifyPaymentFailure(params: {
  billingReason: string | null;
  hasPriorPaidInvoice: boolean;
}): PaymentFailureKind {
  if (params.hasPriorPaidInvoice === true) {
    return 'renewal_failure';
  }
  if (
    params.billingReason === 'subscription_create' ||
    params.billingReason === 'subscription_cycle'
  ) {
    return 'first_payment_failure';
  }
  return 'unknown';
}

export function computeGraceDeadline(params: {
  firstFailureUnixSeconds: number | null;
  policyGraceSeconds: number | null;
}): { ok: true; deadlineIso: string } | { ok: false; reason: 'missing_first_failure' | 'policy_not_configured' | 'invalid_timestamp' } {
  if (params.policyGraceSeconds === null || !Number.isSafeInteger(params.policyGraceSeconds) || params.policyGraceSeconds < 0) {
    return { ok: false, reason: 'policy_not_configured' };
  }
  if (params.firstFailureUnixSeconds === null) {
    return { ok: false, reason: 'missing_first_failure' };
  }
  if (
    !Number.isSafeInteger(params.firstFailureUnixSeconds) ||
    params.firstFailureUnixSeconds <= 0
  ) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  const deadlineSec = params.firstFailureUnixSeconds + params.policyGraceSeconds;
  if (!Number.isSafeInteger(deadlineSec) || deadlineSec * 1000 > 8_640_000_000_000_000) {
    return { ok: false, reason: 'invalid_timestamp' };
  }
  return { ok: true, deadlineIso: new Date(deadlineSec * 1000).toISOString() };
}

export type SubscriptionPhase =
  | 'registered_no_sub'
  | 'checkout_pending'
  | 'trial_active'
  | 'trial_canceled_pending_expiry'
  | 'paid_active'
  | 'paid_canceled_pending_expiry'
  | 'payment_failed'
  | 'expired'
  | 'disputed_or_unknown'
  | 'comped_active';

export interface SubscriptionPhaseInput {
  found: boolean;
  isComped: boolean;
  providerStatus: string | null;
  cancelAtPeriodEnd: boolean;
  needsReconciliation: boolean;
  effectiveExpiresAtMs: number | null;
  nowMs: number;
  hasPendingCheckout: boolean;
  verifiedFresh: boolean;
}

export function resolveSubscriptionPhase(input: SubscriptionPhaseInput): {
  phase: SubscriptionPhase;
  grantsPaidAccess: boolean;
} {
  if (input.isComped && input.verifiedFresh) {
    const validExp =
      input.effectiveExpiresAtMs !== null &&
      Number.isFinite(input.effectiveExpiresAtMs) &&
      input.effectiveExpiresAtMs > input.nowMs;
    if (validExp) return { phase: 'comped_active', grantsPaidAccess: true };
  }
  if (input.needsReconciliation || !input.verifiedFresh) {
    return { phase: 'disputed_or_unknown', grantsPaidAccess: false };
  }
  if (!input.found) {
    return input.hasPendingCheckout
      ? { phase: 'checkout_pending', grantsPaidAccess: false }
      : { phase: 'registered_no_sub', grantsPaidAccess: false };
  }
  const unexpired =
    input.effectiveExpiresAtMs !== null &&
    Number.isFinite(input.effectiveExpiresAtMs) &&
    input.effectiveExpiresAtMs > input.nowMs;

  if (input.providerStatus === 'incomplete') {
    return { phase: 'checkout_pending', grantsPaidAccess: false };
  }
  if (input.providerStatus === 'trialing') {
    if (!unexpired) return { phase: 'expired', grantsPaidAccess: false };
    return {
      phase: input.cancelAtPeriodEnd ? 'trial_canceled_pending_expiry' : 'trial_active',
      grantsPaidAccess: true,
    };
  }
  if (input.providerStatus === 'active') {
    if (!unexpired) return { phase: 'expired', grantsPaidAccess: false };
    return {
      phase: input.cancelAtPeriodEnd ? 'paid_canceled_pending_expiry' : 'paid_active',
      grantsPaidAccess: true,
    };
  }
  if (input.providerStatus === 'past_due') {
    return { phase: 'payment_failed', grantsPaidAccess: false };
  }
  if (input.providerStatus === 'canceled' || input.providerStatus === 'incomplete_expired' || input.providerStatus === 'unpaid') {
    return { phase: 'expired', grantsPaidAccess: false };
  }
  return { phase: 'disputed_or_unknown', grantsPaidAccess: false };
}

export interface SettledChargeRefundsResult {
  ok: true;
  refundId: string;
  refundIds: string[];
  settledAmountCents: number;
  isFullRefund: boolean;
}

export type VerifySettledChargeRefundsOutcome =
  | SettledChargeRefundsResult
  | {
      ok: false;
      retryable: boolean;
      reason:
        | 'missing_refund_identity'
        | 'charge_mismatch'
        | 'invalid_refund_entry'
        | 'incomplete_refund_list';
    };

export function verifySettledChargeRefunds(input: {
  chargeId: string | null | undefined;
  chargeAmountCents: number | null | undefined;
  amountRefundedCents: number | null | undefined;
  refunds: { data?: unknown; has_more?: unknown } | null | undefined;
}): VerifySettledChargeRefundsOutcome {
  const chargeId = typeof input.chargeId === 'string' ? input.chargeId.trim() : '';
  const chargeAmount = input.chargeAmountCents;
  const amountRefunded = input.amountRefundedCents;
  if (
    !chargeId ||
    typeof chargeAmount !== 'number' ||
    !Number.isSafeInteger(chargeAmount) ||
    chargeAmount <= 0 ||
    typeof amountRefunded !== 'number' ||
    !Number.isSafeInteger(amountRefunded) ||
    amountRefunded < 0
  ) {
    return { ok: false, retryable: false, reason: 'invalid_refund_entry' };
  }
  const items = Array.isArray(input.refunds?.data) ? input.refunds.data : null;
  if (!items || items.length === 0) {
    return { ok: false, retryable: false, reason: 'missing_refund_identity' };
  }
  const seenIds = new Set<string>();
  const settledIds: string[] = [];
  let settledAmountCents = 0;

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') {
      return { ok: false, retryable: false, reason: 'invalid_refund_entry' };
    }
    const item = raw as {
      id?: unknown;
      charge?: unknown;
      amount?: unknown;
      status?: unknown;
    };
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const refCharge =
      typeof item.charge === 'string'
        ? item.charge.trim()
        : item.charge &&
            typeof item.charge === 'object' &&
            typeof (item.charge as { id?: unknown }).id === 'string'
          ? (item.charge as { id: string }).id.trim()
          : '';
    if (!id) {
      return { ok: false, retryable: false, reason: 'missing_refund_identity' };
    }
    if (!refCharge || refCharge !== chargeId) {
      return { ok: false, retryable: false, reason: 'charge_mismatch' };
    }
    if (
      typeof item.amount !== 'number' ||
      !Number.isSafeInteger(item.amount) ||
      item.amount <= 0
    ) {
      return { ok: false, retryable: false, reason: 'invalid_refund_entry' };
    }
    if (typeof item.status !== 'string' || item.status.trim().length === 0) {
      return { ok: false, retryable: false, reason: 'invalid_refund_entry' };
    }
    if (seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);
    if (item.status === 'succeeded') {
      settledAmountCents += item.amount;
      settledIds.push(id);
    }
  }

  const hasMore = input.refunds?.has_more === true;
  if (hasMore && settledAmountCents < chargeAmount) {
    return { ok: false, retryable: true, reason: 'incomplete_refund_list' };
  }
  if (settledIds.length === 0) {
    return { ok: false, retryable: false, reason: 'missing_refund_identity' };
  }
  const isFullRefund =
    settledAmountCents >= chargeAmount && amountRefunded >= chargeAmount;
  return {
    ok: true,
    refundId: settledIds[0],
    refundIds: settledIds,
    settledAmountCents,
    isFullRefund,
  };
}

export interface CheckoutOfferPolicy {
  offerId: string;
  trialDays: 14;
  requiresCardUpfront: true;
  termsVersion: string;
  currency?: string;
  recurringAmountMinor?: number;
  billingInterval?: 'month' | 'year';
}

export interface CheckoutAttemptRequest {
  userId: string;
  requestKey: string;
  consentChecked: boolean;
  termsVersion: string;
  trialEligible: boolean;
  offerId: string;
  currency?: string;
  recurringAmountMinor?: number;
  billingInterval?: 'month' | 'year';
}

export type CheckoutAttemptDecision =
  | {
      ok: true;
      mode: 'trial_checkout';
      offerId: string;
      trialDays: 14;
      paymentMethodCollection: 'always';
      termsVersion: string;
    }
  | {
      ok: false;
      reason:
        | 'consent_required'
        | 'terms_version_mismatch'
        | 'invalid_offer'
        | 'trial_not_eligible'
        | 'missing_request_key';
    };

export function validateCheckoutAttemptRequest(
  req: CheckoutAttemptRequest,
  serverOffer: CheckoutOfferPolicy
): CheckoutAttemptDecision {
  if (!req.requestKey || req.requestKey.trim().length < 8) {
    return { ok: false, reason: 'missing_request_key' };
  }
  if (req.consentChecked !== true) {
    return { ok: false, reason: 'consent_required' };
  }
  if (req.termsVersion !== serverOffer.termsVersion) {
    return { ok: false, reason: 'terms_version_mismatch' };
  }
  if (req.offerId !== serverOffer.offerId) {
    return { ok: false, reason: 'invalid_offer' };
  }
  if (
    serverOffer.currency !== undefined &&
    (!/^[a-z]{3}$/.test(serverOffer.currency) ||
      (req.currency !== undefined && req.currency.toLowerCase() !== serverOffer.currency))
  ) {
    return { ok: false, reason: 'invalid_offer' };
  }
  if (
    serverOffer.recurringAmountMinor !== undefined &&
    (!Number.isSafeInteger(serverOffer.recurringAmountMinor) ||
      serverOffer.recurringAmountMinor <= 0 ||
      (req.recurringAmountMinor !== undefined &&
        req.recurringAmountMinor !== serverOffer.recurringAmountMinor))
  ) {
    return { ok: false, reason: 'invalid_offer' };
  }
  if (
    serverOffer.billingInterval !== undefined &&
    (req.billingInterval !== undefined &&
      req.billingInterval !== serverOffer.billingInterval)
  ) {
    return { ok: false, reason: 'invalid_offer' };
  }
  if (req.trialEligible !== true) {
    return { ok: false, reason: 'trial_not_eligible' };
  }
  return {
    ok: true,
    mode: 'trial_checkout',
    offerId: serverOffer.offerId,
    trialDays: serverOffer.trialDays,
    paymentMethodCollection: 'always',
    termsVersion: serverOffer.termsVersion,
  };
}

export function orderedBillingEnabled(getEnv: (name: string) => string | undefined): boolean {
  return [
    'BLOCK12_CHECKOUT_OFFER_ID',
    'BLOCK12_CHECKOUT_TERMS_VERSION',
    'BLOCK12_CHECKOUT_CURRENCY',
    'BLOCK12_CHECKOUT_RECURRING_AMOUNT_MINOR',
    'BLOCK12_CHECKOUT_BILLING_INTERVAL',
    'BLOCK12_TRIAL_AI_ALLOWANCE',
    'BLOCK12_PAID_AI_ALLOWANCE',
    'BLOCK12_OFFLINE_VALIDITY_MS',
    'BLOCK12_RENEWAL_GRACE_SECONDS',
    'BLOCK12_STRIPE_AUTOMATIC_TAX',
    'BLOCK12_ALLOW_IMMEDIATE_PAID_NO_TRIAL',
  ].some(key => Boolean(getEnv(key)?.trim()));
}
