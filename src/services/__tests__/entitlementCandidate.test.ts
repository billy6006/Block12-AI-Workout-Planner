import { describe, expect, it } from 'vitest';
import {
  CANDIDATE_ENFORCEMENT_ENABLED_BY_DEFAULT,
  evaluateCandidateAccess,
  TRIAL_DURATION_DAYS,
  validateCandidateTrialCheckout,
  type CandidateEntitlementSnapshot,
  type CandidateOfferPolicy,
} from '../entitlementCandidate.ts';

const testOffer: CandidateOfferPolicy = {
  offerId: 'offer_test_monthly',
  termsVersion: '2026-12-30-v1',
  billingInterval: 'month',
  unitAmountCents: 999,
  currency: 'usd',
  trialAiAllowance: 1,
  paidAiAllowance: 3,
  offlineMaxValidityMs: 48 * 60 * 60 * 1000,
};

const baseSnap = (overrides: Partial<CandidateEntitlementSnapshot> = {}): CandidateEntitlementSnapshot => ({
  userId: 'user-1',
  phase: 'trialing',
  verifiedAtMs: 1_700_000_000_000,
  maxObservedClockMs: 1_700_000_000_000,
  accessExpiresAtMs: 1_700_000_000_000 + TRIAL_DURATION_DAYS * 86_400_000,
  aiPlansRemaining: 1,
  existingCustomerBeforeRollout: false,
  explicitOptInRecorded: true,
  ...overrides,
});

describe('Package H — Candidate Trial / Paywall Entitlement Readiness', () => {
  it('defaults to disabled so deployed behavior is unchanged', () => {
    expect(CANDIDATE_ENFORCEMENT_ENABLED_BY_DEFAULT).toBe(false);
    const res = evaluateCandidateAccess(baseSnap({ phase: 'no_subscription' }), testOffer, 1_700_000_000_000);
    expect(res.allowed).toBe(true);
    expect(res.reason).toBe('candidate_disabled');
    expect(res.autoEnrollPermitted).toBe(false);
  });

  it('requires unchecked-by-default explicit consent, matching offer/terms, and payment card for 14-day trial', () => {
    expect(
      validateCandidateTrialCheckout(
        testOffer,
        {
          acceptedRecurringBilling: false,
          termsVersion: testOffer.termsVersion,
          offerId: testOffer.offerId,
          paymentMethodCollected: true,
        },
        { existingCustomerBeforeRollout: false }
      )
    ).toEqual({ ok: false, reason: 'consent_required' });

    expect(
      validateCandidateTrialCheckout(
        testOffer,
        {
          acceptedRecurringBilling: true,
          termsVersion: 'stale-terms',
          offerId: testOffer.offerId,
          paymentMethodCollected: true,
        },
        { existingCustomerBeforeRollout: false }
      )
    ).toEqual({ ok: false, reason: 'consent_required' });

    expect(
      validateCandidateTrialCheckout(
        testOffer,
        {
          acceptedRecurringBilling: true,
          termsVersion: testOffer.termsVersion,
          offerId: testOffer.offerId,
          paymentMethodCollected: false,
        },
        { existingCustomerBeforeRollout: false }
      )
    ).toEqual({ ok: false, reason: 'payment_method_required' });

    expect(
      validateCandidateTrialCheckout(
        testOffer,
        {
          acceptedRecurringBilling: true,
          termsVersion: testOffer.termsVersion,
          offerId: testOffer.offerId,
          paymentMethodCollected: true,
        },
        { existingCustomerBeforeRollout: false }
      )
    ).toEqual({ ok: true, trialDays: 14, paymentMethodCollection: 'always' });
  });

  it('never auto-enrolls existing customers and preserves read access to historical plans', () => {
    const res = evaluateCandidateAccess(
      baseSnap({ phase: 'no_subscription', existingCustomerBeforeRollout: true, explicitOptInRecorded: false }),
      testOffer,
      1_700_000_000_000,
      { enforcementEnabled: true }
    );
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe('existing_customer_requires_consent');
    expect(res.canReadHistoricalPlans).toBe(true);
    expect(res.autoEnrollPermitted).toBe(false);
  });

  it('detects clock rollback and expired offline validity window', () => {
    const rollback = evaluateCandidateAccess(
      baseSnap({ maxObservedClockMs: 1_700_000_050_000 }),
      testOffer,
      1_700_000_010_000,
      { enforcementEnabled: true, isOffline: true }
    );
    expect(rollback.allowed).toBe(false);
    expect(rollback.reason).toBe('clock_rollback_detected');

    const staleOffline = evaluateCandidateAccess(
      baseSnap(),
      testOffer,
      1_700_000_000_000 + testOffer.offlineMaxValidityMs + 1,
      { enforcementEnabled: true, isOffline: true }
    );
    expect(staleOffline.allowed).toBe(false);
    expect(staleOffline.reason).toBe('offline_window_expired');
    expect(staleOffline.canReadHistoricalPlans).toBe(true);
  });

  it('allows entitled trialing/paid/grace/comped users and blocks expired/past_due users', () => {
    const entitled = evaluateCandidateAccess(baseSnap({ aiPlansRemaining: 0 }), testOffer, 1_700_000_000_000, {
      enforcementEnabled: true,
    });
    expect(entitled.allowed).toBe(true);
    expect(entitled.canGenerateAi).toBe(false);
    expect(entitled.canSyncCloud).toBe(true);

    const expired = evaluateCandidateAccess(baseSnap({ phase: 'expired' }), testOffer, 1_700_000_000_000, {
      enforcementEnabled: true,
    });
    expect(expired.allowed).toBe(false);
    expect(expired.reason).toBe('access_expired');
    expect(expired.canReadHistoricalPlans).toBe(true);

    const unauth = evaluateCandidateAccess(baseSnap({ phase: 'unauthenticated', userId: '' }), testOffer, 1_700_000_000_000, {
      enforcementEnabled: true,
    });
    expect(unauth.allowed).toBe(false);
    expect(unauth.reason).toBe('auth_required');
    expect(unauth.canReadHistoricalPlans).toBe(false);
  });

  it('rejects unknown phase, null/NaN expiry on entitled phases, and cross-account userId mismatch', () => {
    const now = 1_700_000_000_000;
    const unknownPhase = evaluateCandidateAccess(
      baseSnap({ phase: 'mystery_phase' as never }),
      testOffer,
      now,
      { enforcementEnabled: true }
    );
    expect(unknownPhase.allowed).toBe(false);
    expect(unknownPhase.canGenerateAi).toBe(false);
    expect(unknownPhase.canSyncCloud).toBe(false);

    const nullTrialExpiry = evaluateCandidateAccess(
      baseSnap({ phase: 'trialing', accessExpiresAtMs: null }),
      testOffer,
      now,
      { enforcementEnabled: true }
    );
    expect(nullTrialExpiry.allowed).toBe(false);
    expect(nullTrialExpiry.canGenerateAi).toBe(false);
    expect(nullTrialExpiry.canSyncCloud).toBe(false);

    const nanPaidExpiry = evaluateCandidateAccess(
      baseSnap({ phase: 'active_paid', accessExpiresAtMs: Number.NaN }),
      testOffer,
      now,
      { enforcementEnabled: true }
    );
    expect(nanPaidExpiry.allowed).toBe(false);
    expect(nanPaidExpiry.canGenerateAi).toBe(false);
    expect(nanPaidExpiry.canSyncCloud).toBe(false);

    const wrongAccount = evaluateCandidateAccess(
      baseSnap({ userId: 'user-a' }),
      testOffer,
      now,
      { enforcementEnabled: true, expectedUserId: 'user-b' }
    );
    expect(wrongAccount.allowed).toBe(false);
    expect(wrongAccount.canGenerateAi).toBe(false);
    expect(wrongAccount.canSyncCloud).toBe(false);
  });

  it('Sec171 Group 6: offline checks reject future verifiedAtMs, absent offlineMaxValidityMs, and block remote AI/sync', () => {
    const now = 1_700_000_000_000;
    const futureVerified = evaluateCandidateAccess(
      baseSnap({ verifiedAtMs: now + 60_000 }),
      testOffer,
      now,
      { enforcementEnabled: true, isOffline: true, expectedUserId: 'user-1' }
    );
    expect(futureVerified.allowed).toBe(false);
    expect(futureVerified.canGenerateAi).toBe(false);
    expect(futureVerified.canSyncCloud).toBe(false);

    const missingWindow = evaluateCandidateAccess(
      baseSnap(),
      { ...testOffer, offlineMaxValidityMs: 0 },
      now,
      { enforcementEnabled: true, isOffline: true, expectedUserId: 'user-1' }
    );
    expect(missingWindow.allowed).toBe(false);
    expect(missingWindow.canGenerateAi).toBe(false);
    expect(missingWindow.canSyncCloud).toBe(false);

    // Valid offline snapshot: allows local workout access but requires online reverification for AI & cloud sync
    const validOffline = evaluateCandidateAccess(
      baseSnap(),
      testOffer,
      now + 60_000,
      { enforcementEnabled: true, isOffline: true, expectedUserId: 'user-1' }
    );
    expect(validOffline.allowed).toBe(true);
    expect(validOffline.canReadHistoricalPlans).toBe(true);
    expect(validOffline.canGenerateAi).toBe(false);
    expect(validOffline.canSyncCloud).toBe(false);
  });
});
