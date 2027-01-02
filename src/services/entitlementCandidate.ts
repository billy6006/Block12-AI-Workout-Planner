export const TRIAL_DURATION_DAYS = 14 as const;
export const CANDIDATE_ENFORCEMENT_ENABLED_BY_DEFAULT = false as const;

const ALLOWED_STRIPE_REDIRECT_HOSTS = new Set([
  'checkout.stripe.com',
  'billing.stripe.com',
]);

const TEST_ONLY_STRIPE_REDIRECT_HOSTS = new Set([
  'checkout.stripe.test',
  'billing.stripe.test',
]);

function isTestRuntime(): boolean {
  try {
    return (
      typeof import.meta !== 'undefined' &&
      (import.meta as { env?: { MODE?: string } }).env?.MODE === 'test'
    );
  } catch {
    return false;
  }
}

export function isSafeStripeRedirectUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('//')) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const hostAllowed =
    ALLOWED_STRIPE_REDIRECT_HOSTS.has(host) ||
    (isTestRuntime() && TEST_ONLY_STRIPE_REDIRECT_HOSTS.has(host));
  return (
    parsed.protocol === 'https:' &&
    parsed.username === '' &&
    parsed.password === '' &&
    hostAllowed
  );
}

export type CandidateSubscriptionPhase =
  | 'unauthenticated'
  | 'no_subscription'
  | 'checkout_pending'
  | 'trialing'
  | 'active_paid'
  | 'in_grace_period'
  | 'past_due_blocked'
  | 'canceled_with_access'
  | 'expired'
  | 'comped';

export interface CandidateOfferPolicy {
  readonly offerId: string;
  readonly termsVersion: string;
  readonly billingInterval: 'month' | 'year';
  readonly unitAmountCents: number;
  readonly currency: string;
  readonly trialAiAllowance: number;
  readonly paidAiAllowance: number;
  readonly offlineMaxValidityMs: number;
}

export interface CandidateConsentInput {
  readonly acceptedRecurringBilling: boolean;
  readonly termsVersion: string;
  readonly offerId: string;
  readonly paymentMethodCollected: boolean;
}

export interface CandidateEntitlementSnapshot {
  readonly userId: string;
  readonly phase: CandidateSubscriptionPhase;
  readonly verifiedAtMs: number;
  readonly maxObservedClockMs: number;
  readonly accessExpiresAtMs: number | null;
  readonly aiPlansRemaining: number;
  readonly existingCustomerBeforeRollout: boolean;
  readonly explicitOptInRecorded: boolean;
}

export interface CandidateAccessDecision {
  readonly allowed: boolean;
  readonly reason:
    | 'candidate_disabled'
    | 'entitled'
    | 'auth_required'
    | 'trial_or_subscription_required'
    | 'consent_required'
    | 'payment_method_required'
    | 'existing_customer_requires_consent'
    | 'offline_window_expired'
    | 'clock_rollback_detected'
    | 'access_expired';
  readonly canReadHistoricalPlans: boolean;
  readonly canGenerateAi: boolean;
  readonly canSyncCloud: boolean;
  readonly autoEnrollPermitted: false;
}

export function validateCandidateTrialCheckout(
  offer: CandidateOfferPolicy,
  consent: CandidateConsentInput,
  options: { existingCustomerBeforeRollout: boolean }
): { ok: true; trialDays: 14; paymentMethodCollection: 'always' } | { ok: false; reason: CandidateAccessDecision['reason'] } {
  if (offer.termsVersion.trim().length === 0 || offer.offerId.trim().length === 0) {
    return { ok: false, reason: 'consent_required' };
  }
  if (!consent.acceptedRecurringBilling) {
    return { ok: false, reason: options.existingCustomerBeforeRollout
      ? 'existing_customer_requires_consent' : 'consent_required' };
  }
  if (consent.termsVersion !== offer.termsVersion || consent.offerId !== offer.offerId) {
    return { ok: false, reason: 'consent_required' };
  }
  if (!consent.paymentMethodCollected) {
    return { ok: false, reason: 'payment_method_required' };
  }
  return {
    ok: true,
    trialDays: TRIAL_DURATION_DAYS,
    paymentMethodCollection: 'always',
  };
}

export function isEntitledPhase(phase: CandidateSubscriptionPhase): boolean {
  return phase === 'trialing' || phase === 'active_paid' || phase === 'in_grace_period' || phase === 'comped';
}

const VALID_CANDIDATE_PHASES = new Set<CandidateSubscriptionPhase>([
  'unauthenticated',
  'no_subscription',
  'checkout_pending',
  'trialing',
  'active_paid',
  'in_grace_period',
  'past_due_blocked',
  'canceled_with_access',
  'expired',
  'comped',
]);

export function evaluateCandidateAccess(
  snapshot: CandidateEntitlementSnapshot,
  offer: CandidateOfferPolicy,
  nowMs: number,
  options?: { enforcementEnabled?: boolean; isOffline?: boolean; expectedUserId?: string }
): CandidateAccessDecision {
  const enforcementEnabled = options?.enforcementEnabled ?? CANDIDATE_ENFORCEMENT_ENABLED_BY_DEFAULT;
  if (!enforcementEnabled) {
    return {
      allowed: true,
      reason: 'candidate_disabled',
      canReadHistoricalPlans: true,
      canGenerateAi: isEntitledPhase(snapshot.phase),
      canSyncCloud: isEntitledPhase(snapshot.phase),
      autoEnrollPermitted: false,
    };
  }

  if (
    snapshot.phase === 'unauthenticated' ||
    !snapshot.userId.trim() ||
    (options?.expectedUserId !== undefined && snapshot.userId !== options.expectedUserId)
  ) {
    return {
      allowed: false,
      reason: 'auth_required',
      canReadHistoricalPlans: false,
      canGenerateAi: false,
      canSyncCloud: false,
      autoEnrollPermitted: false,
    };
  }

  if (!VALID_CANDIDATE_PHASES.has(snapshot.phase)) {
    return {
      allowed: false,
      reason: 'trial_or_subscription_required',
      canReadHistoricalPlans: true,
      canGenerateAi: false,
      canSyncCloud: false,
      autoEnrollPermitted: false,
    };
  }

  if (snapshot.existingCustomerBeforeRollout && !snapshot.explicitOptInRecorded && snapshot.phase === 'no_subscription') {
    return {
      allowed: false,
      reason: 'existing_customer_requires_consent',
      canReadHistoricalPlans: true,
      canGenerateAi: false,
      canSyncCloud: false,
      autoEnrollPermitted: false,
    };
  }

  if (snapshot.phase === 'no_subscription' || snapshot.phase === 'checkout_pending' || snapshot.phase === 'past_due_blocked') {
    return {
      allowed: false,
      reason: 'trial_or_subscription_required',
      canReadHistoricalPlans: true,
      canGenerateAi: false,
      canSyncCloud: false,
      autoEnrollPermitted: false,
    };
  }

  if (snapshot.phase === 'expired') {
    return {
      allowed: false,
      reason: 'access_expired',
      canReadHistoricalPlans: true,
      canGenerateAi: false,
      canSyncCloud: false,
      autoEnrollPermitted: false,
    };
  }

  if (
    !Number.isFinite(nowMs) ||
    !Number.isFinite(snapshot.verifiedAtMs) ||
    !Number.isFinite(snapshot.maxObservedClockMs) ||
    nowMs < snapshot.maxObservedClockMs
  ) {
    return {
      allowed: false,
      reason: 'clock_rollback_detected',
      canReadHistoricalPlans: true,
      canGenerateAi: false,
      canSyncCloud: false,
      autoEnrollPermitted: false,
    };
  }

  if (
    snapshot.accessExpiresAtMs === null ||
    !Number.isFinite(snapshot.accessExpiresAtMs) ||
    nowMs >= snapshot.accessExpiresAtMs
  ) {
    return {
      allowed: false,
      reason: 'access_expired',
      canReadHistoricalPlans: true,
      canGenerateAi: false,
      canSyncCloud: false,
      autoEnrollPermitted: false,
    };
  }

  if (options?.isOffline) {
    if (
      snapshot.verifiedAtMs > nowMs ||
      !Number.isFinite(offer.offlineMaxValidityMs) ||
      offer.offlineMaxValidityMs <= 0 ||
      nowMs - snapshot.verifiedAtMs > offer.offlineMaxValidityMs
    ) {
      return {
        allowed: false,
        reason: 'offline_window_expired',
        canReadHistoricalPlans: true,
        canGenerateAi: false,
        canSyncCloud: false,
        autoEnrollPermitted: false,
      };
    }
    return {
      allowed: true,
      reason: 'entitled',
      canReadHistoricalPlans: true,
      canGenerateAi: false,
      canSyncCloud: false,
      autoEnrollPermitted: false,
    };
  }

  return {
    allowed: true,
    reason: 'entitled',
    canReadHistoricalPlans: true,
    canGenerateAi: Number.isSafeInteger(snapshot.aiPlansRemaining) && snapshot.aiPlansRemaining > 0,
    canSyncCloud: true,
    autoEnrollPermitted: false,
  };
}
