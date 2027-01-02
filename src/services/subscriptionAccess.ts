import type { CandidateEntitlementConfig } from '../state/appStore.tsx';
import type { ProQuotaStatus } from './authService.ts';
import {
  clearPersistedOfflineEntitlement,
  isValidOfferPolicy,
  savePersistedOfflineEntitlement,
  type PersistedOfflineEntitlement,
} from './entitlementCache.ts';
import {
  isSafeStripeRedirectUrl,
  isEntitledPhase,
  type CandidateOfferPolicy,
  type CandidateSubscriptionPhase,
} from './entitlementCandidate.ts';
import { callSubscriptionBilling } from './stripeClient.ts';

type Usage = Pick<ProQuotaStatus, 'remaining_plans' | 'used_plans'> | number | null;

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function creditsLeft(
  allowance: number,
  data?: Record<string, unknown>,
  quota?: Usage
): number {
  const serverUsed = data?.aiPlansUsed;
  const serverRemaining = data?.aiPlansRemaining;
  if (isNonNegSafeInt(serverUsed)) {
    const fromUsed = Math.max(0, allowance - serverUsed);
    return isNonNegSafeInt(serverRemaining)
      ? Math.min(fromUsed, serverRemaining, allowance)
      : fromUsed;
  }
  if (isNonNegSafeInt(serverRemaining)) {
    return Math.min(allowance, serverRemaining);
  }
  if (quota === undefined || quota === null) return 0;
  if (typeof quota === 'number') {
    return isNonNegSafeInt(quota) ? Math.min(allowance, quota) : 0;
  }
  const { used_plans: used, remaining_plans: remaining } = quota;
  if (used !== undefined) {
    return isNonNegSafeInt(used) ? Math.max(0, allowance - used) : 0;
  }
  return isNonNegSafeInt(remaining) ? Math.min(allowance, remaining) : 0;
}

const unavailableOffer: CandidateOfferPolicy = {
  offerId: '', termsVersion: '', currency: '', unitAmountCents: 0, billingInterval: 'month',
  offlineMaxValidityMs: 0, trialAiAllowance: 0, paidAiAllowance: 0,
};

export function subscriptionConfig(
  userId: string,
  current: () => boolean,
  refresh: (reconcile: boolean) => Promise<boolean>,
  data?: Record<string, unknown>,
  quota?: Usage,
  persisted?: PersistedOfflineEntitlement | null
): CandidateEntitlementConfig {
  const now = Date.now();
  const phase = data?.phase as CandidateSubscriptionPhase;
  const kind = data?.checkoutKind;
  const expiry = data?.accessExpiresAtMs;
  const entitled = isEntitledPhase(phase);
  const verified = userId.trim().length > 0 && data?.userId === userId && typeof data.hasCustomer === 'boolean' &&
    isValidOfferPolicy(data.offer) && (entitled
      ? kind === null && typeof expiry === 'number' && Number.isSafeInteger(expiry) && expiry > now
      : expiry === null && ((phase === 'expired' && (kind === 'reactivate' || kind === null)) ||
        (phase === 'no_subscription' && kind === 'trial') || (phase === 'past_due_blocked' && kind === null)));
  const usePersisted = !verified && Boolean(persisted && persisted.userId === userId);
  const offer = verified
    ? (data!.offer as CandidateOfferPolicy)
    : usePersisted
      ? persisted!.offer
      : unavailableOffer;
  const checkoutKind = verified && (kind === 'trial' || kind === 'reactivate') ? kind : null;
  const allowance = phase === 'trialing' ? offer.trialAiAllowance : offer.paidAiAllowance;
  const aiPlansRemaining = verified && entitled
    ? creditsLeft(allowance, data, quota)
    : usePersisted
      ? persisted!.aiPlansRemaining
      : 0;

  if (verified && entitled && typeof expiry === 'number') {
    savePersistedOfflineEntitlement({
      userId,
      phase,
      verifiedAtMs: now,
      maxObservedClockMs: now,
      accessExpiresAtMs: expiry,
      aiPlansRemaining,
      hasCustomer: Boolean(data!.hasCustomer),
      offer,
    });
  } else if (verified && !entitled) {
    clearPersistedOfflineEntitlement(userId);
  }

  const request = async (body: Record<string, unknown>) => {
    if (!current()) throw new Error('Account changed.');
    const response = await callSubscriptionBilling(userId, body);
    if (!current()) throw new Error('Account changed.');
    return response;
  };
  const hasCustomer = verified ? Boolean(data!.hasCustomer) : usePersisted ? persisted!.hasCustomer : false;
  return {
    enabled: true, checkoutKind, offer, nowMs: Date.now,
    isOffline: usePersisted ? () => true : undefined,
    snapshot: {
      userId,
      phase: verified ? phase : usePersisted ? persisted!.phase : 'no_subscription',
      verifiedAtMs: verified ? now : usePersisted ? persisted!.verifiedAtMs : now,
      maxObservedClockMs: verified ? now : usePersisted ? persisted!.maxObservedClockMs : now,
      accessExpiresAtMs: verified && typeof expiry === 'number'
        ? expiry
        : usePersisted
          ? persisted!.accessExpiresAtMs
          : null,
      aiPlansRemaining,
      existingCustomerBeforeRollout: false, explicitOptInRecorded: false,
    },
    onStartCheckout: async params => {
      if (!checkoutKind) return { ok: false };
      const result = await request({ ...params, ...(checkoutKind === 'reactivate'
        ? { action: 'reactivate', immediateChargeConsent: true } : { action: 'checkout' }) });
      return typeof result.url === 'string' && isSafeStripeRedirectUrl(result.url)
        ? { ok: true, checkoutUrl: result.url }
        : { ok: false, error: 'Invalid checkout redirect URL.' };
    },
    onReconcile: async () => { await refresh(true); },
    onVerifyCheckoutAccess: () => refresh(false),
    onReconcileCheckoutSession: async sessionId => {
      const result = await request({ action: 'reconcile', sessionId });
      if (result.status !== 'active' && result.status !== 'in_grace_period') return { ok: false };
      return { ok: current() };
    },
    onOpenPortal: hasCustomer ? async () => {
      const { url } = await request({ action: 'portal' });
      if (typeof url !== 'string' || !isSafeStripeRedirectUrl(url)) {
        throw new Error('Billing portal unavailable.');
      }
      window.location.assign(url);
    } : undefined,
  };
}
