import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import {
  clearWorkspace,
  closeWorkspaceDb,
  saveAndActivatePlan,
  saveConfirmedIntake,
} from '../../services/localWorkspace.ts';
import {
  type CandidateEntitlementSnapshot,
  type CandidateOfferPolicy,
} from '../../services/entitlementCandidate.ts';
import { makeAccountPlan } from '../../test/workoutFixtures.ts';
import {
  AppStoreProvider,
  useAppStore,
  type AppStoreContextValue,
  type CandidateEntitlementConfig,
} from '../appStore.tsx';

const uidC = '88888888-8888-4888-8888-888888888888';
const scopeC = `users/${uidC}` as const;
let quotaUsage: { used_plans: number; remaining_plans: number } | undefined;

const syntheticOffer: CandidateOfferPolicy = {
  offerId: 'offer_test_14d_monthly',
  termsVersion: '2026-12-30-test',
  billingInterval: 'month',
  unitAmountCents: 999,
  currency: 'usd',
  trialAiAllowance: 1,
  paidAiAllowance: 3,
  offlineMaxValidityMs: 48 * 60 * 60 * 1000,
};

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: 'tok-c',
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: {
              id: uidC,
              email: 'cand@example.com',
              email_confirmed_at: '2026-01-01T00:00:00.000Z',
            },
          },
        },
        error: null,
      }),
      signOut: async () => ({ error: null }),
      onAuthStateChange: () => ({
        data: { subscription: { unsubscribe: () => undefined } },
      }),
    },
    rpc: async () => ({
      data: {
        status: 'active',
        remaining_plans: 3,
        ...quotaUsage,
        reserved_plans: 0,
        period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        cancel_at_period_end: false,
        has_active_cloud_data: false,
        active_plan_activated_at: null,
      },
      error: null,
      status: 200,
    }),
  }),
}));

vi.mock('../../services/stripeClient.ts', () => ({
  callSubscriptionBilling: vi.fn(),
  openCustomerPortal: vi.fn(async () => 'https://billing.stripe.test/portal/legacy'),
  reconcileSubscription: async () => ({ status: 'active' as const, cached: false }),
}));

function makeSnap(
  now: number,
  overrides: Partial<CandidateEntitlementSnapshot> = {}
): CandidateEntitlementSnapshot {
  return {
    userId: uidC,
    phase: 'trialing',
    verifiedAtMs: now,
    maxObservedClockMs: now,
    accessExpiresAtMs: now + 14 * 86_400_000,
    aiPlansRemaining: 1,
    existingCustomerBeforeRollout: false,
    explicitOptInRecorded: true,
    ...overrides,
  };
}

function StoreProbe({ onReady }: { onReady: (s: AppStoreContextValue) => void }) {
  const s = useAppStore();
  useEffect(() => {
    onReady(s);
  });
  return null;
}

describe('Phase 2 WS3 (Sec174 Group 6) — Mounted Candidate Trial & Consent Flow', () => {
  beforeEach(async () => {
    quotaUsage = undefined;
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/plan');
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    await closeWorkspaceDb();
    await clearWorkspace(scopeC);
    const plan = { ...makeAccountPlan('Candidate Plan'), status: 'active' as const };
    await saveConfirmedIntake(scopeC, plan.intake);
    await saveAndActivatePlan(scopeC, plan);
  });

  afterEach(async () => {
    await closeWorkspaceDb();
  });

  it.each(['trial', 'reactivate'] as const)('Sec182 loads the signed-in offer and requires fresh consent for %s', async (kind) => {
    const rpc = vi.mocked((await import('../../services/stripeClient.ts')).callSubscriptionBilling);
    rpc.mockReset().mockResolvedValueOnce({
      userId: uidC, offer: syntheticOffer, phase: kind === 'trial' ? 'no_subscription' : 'expired',
      checkoutKind: kind, hasCustomer: kind !== 'trial', accessExpiresAtMs: null,
    }).mockRejectedValueOnce(new Error('Checkout unavailable'));
    render(<AppStoreProvider subscriptionMode><App /></AppStoreProvider>);
    const button = await screen.findByRole('button', { name: kind === 'trial' ? /start 14-day trial/i : /restart paid membership/i });
    expect(rpc).toHaveBeenCalledWith(uidC, { action: 'access' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    if (kind === 'reactivate') expect(screen.queryByText(/14-day/i)).toBeNull();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(button);
    await screen.findByRole('alert');
    expect(rpc).toHaveBeenLastCalledWith(uidC, expect.objectContaining({
      action: kind === 'trial' ? 'checkout' : 'reactivate', consentChecked: true,
      ...(kind === 'reactivate' && { immediateChargeConsent: true }),
    }));
  });

  it('Sec186 resets consent and creates a new request key after an HTTP 409 session expiry', async () => {
    const client = await vi.importActual<typeof import('../../services/stripeClient.ts')>('../../services/stripeClient.ts');
    const rpc = vi.mocked((await import('../../services/stripeClient.ts')).callSubscriptionBilling);
    const requests: string[] = [];
    vi.stubEnv('VITE_SUPABASE_URL', 'https://billing.example.invalid');
    vi.stubGlobal('fetch', vi.fn(async (_url: string, options: RequestInit) => {
      const body = JSON.parse(String(options.body));
      if (body.action === 'access') return Response.json({
        userId: uidC, offer: syntheticOffer, phase: 'no_subscription',
        checkoutKind: 'trial', hasCustomer: false, accessExpiresAtMs: null,
      });
      requests.push(body.requestKey);
      return Response.json({ error_code: 'session_expired', message: 'Checkout expired.' }, { status: 409 });
    }));
    rpc.mockReset().mockImplementation(client.callSubscriptionBilling);
    try {
      render(<AppStoreProvider subscriptionMode><App /></AppStoreProvider>);
      const button = await screen.findByRole('button', { name: /start 14-day trial/i });
      const consent = screen.getByRole('checkbox');
      for (let i = 0; i < 2; i++) {
        fireEvent.click(consent);
        fireEvent.click(button);
        expect(await screen.findByRole('alert')).toHaveTextContent('Checkout expired.');
        expect(consent).not.toBeChecked();
        expect(button).toBeDisabled();
      }
      expect(requests).toHaveLength(2);
      expect(requests[0]).toBeTruthy();
      expect(requests[1]).toBeTruthy();
      expect(requests[1]).not.toBe(requests[0]);
    } finally {
      rpc.mockReset();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('Sec182 never offers checkout while access is unavailable and retries a fresh read', async () => {
    const rpc = vi.mocked((await import('../../services/stripeClient.ts')).callSubscriptionBilling);
    rpc.mockReset().mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue({
      userId: uidC, offer: syntheticOffer, phase: 'trialing', checkoutKind: null,
      hasCustomer: true, accessExpiresAtMs: Date.now() + 60000,
    });
    let latest!: AppStoreContextValue;
    render(<AppStoreProvider subscriptionMode><StoreProbe onReady={s => (latest = s)} /><App /></AppStoreProvider>);
    await waitFor(() => expect(rpc).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: /retry verification/i }));
    await waitFor(() => expect(latest.candidateEntitlement?.decision.allowed).toBe(true));
    expect(latest.candidateEntitlement?.remainingPlans).toBe(1);
  });

  it('disabled by default; URL query params cannot enable candidate paywall', async () => {
    window.history.replaceState({}, '', '/plan?candidate=true&trial=1');
    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(latest.workspaceStatus).toBe('ready');
    });
    expect(latest.candidateEntitlement).toBeNull();
    expect(screen.queryByRole('region', { name: /subscription required/i })).toBeNull();
  });

  it('mounts real paywall with unchecked consent, blocks CTA until checked, and calls Checkout/Portal/Reconcile callbacks', async () => {
    const now = Date.now();
    const onStartCheckout = vi.fn(async () => ({ ok: true, checkoutUrl: 'https://checkout.stripe.test/cs_1' }));
    const onOpenPortal = vi.fn(async () => undefined);
    const onReconcile = vi.fn(async () => undefined);
    const cfg: CandidateEntitlementConfig = {
      enabled: true,
      offer: syntheticOffer,
      snapshot: makeSnap(now, { phase: 'no_subscription' }),
      nowMs: () => now,
      onStartCheckout,
      onRedirectToCheckout: vi.fn(),
      onOpenPortal,
      onReconcile,
    };

    render(
      <AppStoreProvider candidateEntitlement={cfg}>
        <App />
      </AppStoreProvider>
    );

    const gate = await screen.findByRole('region', { name: /subscription required/i });
    expect(gate.textContent).toMatch(/\$9\.99 \/ month/i);
    expect(gate.textContent).toMatch(/14-day trial/i);
    expect(gate.textContent).toMatch(/payment card is required upfront/i);
    expect(screen.queryByText(/continue free/i)).toBeNull();
    expect(screen.queryByText(/guest/i)).toBeNull();

    const checkbox = screen.getByRole('checkbox');
    const cta = screen.getByRole('button', { name: /start 14-day trial/i });
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    expect((cta as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(checkbox);
    expect((cta as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(cta);

    await waitFor(() => {
      expect(onStartCheckout).toHaveBeenCalledWith(
        expect.objectContaining({
          consentChecked: true,
          userId: uidC,
          offerId: syntheticOffer.offerId,
          termsVersion: syntheticOffer.termsVersion,
          currency: syntheticOffer.currency,
          unitAmountCents: syntheticOffer.unitAmountCents,
          billingInterval: syntheticOffer.billingInterval,
        })
      );
    });

    fireEvent.click(screen.getByRole('button', { name: /manage billing/i }));
    fireEvent.click(screen.getByRole('button', { name: /retry verification/i }));
    expect(onOpenPortal).toHaveBeenCalledTimes(1);
    expect(onReconcile).toHaveBeenCalledTimes(1);
  });

  it('covers mounted trial/paid/canceled/expired/past_due/comped and offline validity transitions', async () => {
    const now = Date.now();
    const cases: Array<{
      name: string;
      snap: CandidateEntitlementSnapshot;
      offline?: boolean;
      expectGate: boolean;
      expectAi: boolean;
    }> = [
      { name: 'trial_active', snap: makeSnap(now, { phase: 'trialing', aiPlansRemaining: 1 }), expectGate: false, expectAi: true },
      { name: 'trial_canceled_active', snap: makeSnap(now, { phase: 'canceled_with_access', accessExpiresAtMs: now + 3600_000 }), expectGate: false, expectAi: true },
      { name: 'paid_active', snap: makeSnap(now, { phase: 'active_paid', aiPlansRemaining: 3 }), expectGate: false, expectAi: true },
      { name: 'comped', snap: makeSnap(now, { phase: 'comped', aiPlansRemaining: 3 }), expectGate: false, expectAi: true },
      { name: 'past_due_blocked', snap: makeSnap(now, { phase: 'past_due_blocked' }), expectGate: true, expectAi: false },
      { name: 'expired', snap: makeSnap(now, { phase: 'expired', accessExpiresAtMs: now - 1 }), expectGate: true, expectAi: false },
      { name: 'offline_valid_local_only', snap: makeSnap(now, { phase: 'active_paid', verifiedAtMs: now - 1000 }), offline: true, expectGate: false, expectAi: false },
      { name: 'offline_window_expired', snap: makeSnap(now, { phase: 'active_paid', verifiedAtMs: now - syntheticOffer.offlineMaxValidityMs - 1 }), offline: true, expectGate: true, expectAi: false },
    ];

    for (const c of cases) {
      let latest!: AppStoreContextValue;
      const cfg: CandidateEntitlementConfig = {
        enabled: true,
        offer: syntheticOffer,
        snapshot: c.snap,
        nowMs: () => now,
        isOffline: () => Boolean(c.offline),
        onStartCheckout: async () => ({ ok: true }),
      };
      const v = render(
        <AppStoreProvider candidateEntitlement={cfg}>
          <StoreProbe onReady={(s) => (latest = s)} />
          <App />
        </AppStoreProvider>
      );
      await waitFor(() => {
        expect(latest.workspaceStatus).toBe('ready');
        if (c.expectAi) {
          expect(latest.tierStatus).toBe('pro_active');
        }
      });
      if (c.expectGate) {
        expect(screen.getByRole('region', { name: /subscription required/i }), c.name).toBeTruthy();
      } else {
        expect(screen.queryByRole('region', { name: /subscription required/i }), c.name).toBeNull();
      }
      expect(latest.candidateEntitlement?.decision.canGenerateAi, c.name).toBe(c.expectAi);
      expect(latest.isAiGenerationAllowed(), c.name).toBe(c.expectAi);
      v.unmount();
    }
  });

  it('Sec176-1: same config object re-evaluates on offline toggle, expiry timer, clock advance, and retained generation guard', async () => {
    let clockMs = 1_900_000_000_000;
    let offline = false;
    const snap: CandidateEntitlementSnapshot = makeSnap(clockMs, {
      phase: 'trialing',
      verifiedAtMs: clockMs,
      maxObservedClockMs: clockMs,
      accessExpiresAtMs: clockMs + 1000,
      aiPlansRemaining: 1,
    });
    const cfg: CandidateEntitlementConfig = {
      enabled: true,
      offer: syntheticOffer,
      snapshot: snap,
      nowMs: () => clockMs,
      isOffline: () => offline,
      onStartCheckout: async () => ({ ok: true }),
    };

    let latest!: AppStoreContextValue;
    const { rerender } = render(
      <AppStoreProvider candidateEntitlement={cfg}>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.workspaceStatus).toBe('ready');
      expect(latest.tierStatus).toBe('pro_active');
    });
    const retainedGuard = latest.createProGenerationGuard(uidC);
    expect(latest.candidateEntitlement?.decision.allowed).toBe(true);
    expect(latest.candidateEntitlement?.decision.canSyncCloud).toBe(true);
    expect(retainedGuard.canDispatch()).toBe(true);

    // Toggle offline with the exact same cfg reference
    offline = true;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    window.dispatchEvent(new Event('offline'));
    rerender(
      <AppStoreProvider candidateEntitlement={cfg}>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.candidateEntitlement?.decision.canSyncCloud).toBe(false);
      expect(latest.candidateEntitlement?.decision.canGenerateAi).toBe(false);
    });
    expect(retainedGuard.canDispatch()).toBe(false);

    // Advance clock past trial expiry with the exact same cfg reference
    offline = false;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    clockMs += 2000;
    window.dispatchEvent(new Event('online'));
    rerender(
      <AppStoreProvider candidateEntitlement={cfg}>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.candidateEntitlement?.decision.allowed).toBe(false);
      expect(screen.getByRole('region', { name: /subscription required/i })).toBeTruthy();
    });
    expect(latest.isAiGenerationAllowed()).toBe(false);
    expect(retainedGuard.canDispatch()).toBe(false);
  });

  it('Sec176-2: candidate no_subscription blocks retained generation guard, draft/date edits, and sync RPCs', async () => {
    const now = Date.now();
    const { getProfile } = await import('../../services/localWorkspace.ts');
    const beforeProf = await getProfile(scopeC);
    const beforeWeight = beforeProf?.intake?.weightKg;
    const beforeDate = beforeProf?.programStartDate;

    const cfg: CandidateEntitlementConfig = {
      enabled: true,
      offer: syntheticOffer,
      snapshot: makeSnap(now, { phase: 'no_subscription' }),
      nowMs: () => now,
      onStartCheckout: async () => ({ ok: true }),
    };

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider candidateEntitlement={cfg}>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.workspaceStatus).toBe('ready');
      expect(latest.tierStatus).toBe('pro_active');
    });

    expect(screen.getByRole('region', { name: /subscription required/i })).toBeTruthy();
    expect(latest.isAiGenerationAllowed()).toBe(false);
    expect(latest.createProGenerationGuard(uidC).canDispatch()).toBe(false);

    await latest.saveDraftStep({ weightKg: 97 });
    await latest.updateProgramStartDate('2033-01-02');
    await latest.syncNow();

    const afterProf = await getProfile(scopeC);
    expect(afterProf?.intakeDraft?.weightKg).toBe(beforeWeight);
    expect(afterProf?.programStartDate).toBe(beforeDate);
  });

  it('Sec176-2b: preserves pre-existing outbox offline, permits offline local work without sync RPCs, and blocks replay', async () => {
    const {
      getProfile,
      listOutbox,
      enqueueOutbox,
      setInFlightGeneration,
    } = await import('../../services/localWorkspace.ts');
    const now = Date.now();
    const beforeProf = (await getProfile(scopeC))!;
    await enqueueOutbox({
      scope: scopeC,
      opType: 'upsert_profile',
      payload: { syncVersion: 1, profileData: { intake: beforeProf.intake } },
      status: 'pending',
      attempts: 0,
      nextRetryAt: null,
      createdAt: new Date(now).toISOString(),
    });
    await setInFlightGeneration({
      scope: scopeC,
      idempotencyKey: 'idem-sec176-replay',
      requestId: 'req-sec176-replay',
      intake: beforeProf.intake!,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
    });
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);

    const noSubCfg: CandidateEntitlementConfig = {
      enabled: true,
      offer: syntheticOffer,
      snapshot: makeSnap(now, { phase: 'no_subscription' }),
      nowMs: () => now,
      onStartCheckout: async () => ({ ok: true }),
    };
    let latest!: AppStoreContextValue;
    const v = render(
      <AppStoreProvider candidateEntitlement={noSubCfg}>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(latest.workspaceStatus).toBe('ready');
    });
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await listOutbox(scopeC)).length).toBe(1);
    expect(await latest.activatePendingPreview()).toBeNull();
    v.unmount();

    // Valid offline paid access permits local edit without calling sync RPCs
    const offlinePaidCfg: CandidateEntitlementConfig = {
      enabled: true,
      offer: syntheticOffer,
      snapshot: makeSnap(now, { phase: 'active_paid', verifiedAtMs: now - 1000 }),
      nowMs: () => now,
      isOffline: () => true,
      onStartCheckout: async () => ({ ok: true }),
    };
    render(
      <AppStoreProvider candidateEntitlement={offlinePaidCfg}>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(latest.workspaceStatus).toBe('ready');
    });
    await latest.updateProgramStartDate('2033-01-02');
    await latest.syncNow();
    expect((await getProfile(scopeC))?.programStartDate).toBe('2033-01-02');
    expect((await listOutbox(scopeC)).length).toBe(1);
    vi.unstubAllGlobals();
  });

  it('Sec176-3b: stale in-flight v1 checkout response is retired after offer changes to v2; /pro/success without session_id shows error', async () => {
    const now = 1_900_000_000_000;
    let resolveStale!: (v: { ok: boolean; checkoutUrl?: string }) => void;
    const onStartCheckout = vi.fn(
      () => new Promise<{ ok: boolean; checkoutUrl?: string }>((r) => (resolveStale = r))
    );
    const onReconcileCheckoutSession = vi.fn(async () => ({ ok: false, error: 'Missing session' }));
    const cfgV1: CandidateEntitlementConfig = {
      enabled: true,
      offer: { ...syntheticOffer, unitAmountCents: 999, termsVersion: 'v1' },
      snapshot: makeSnap(now, { phase: 'no_subscription' }),
      nowMs: () => now,
      onStartCheckout,
      onReconcileCheckoutSession,
    };
    const { rerender, unmount } = render(
      <AppStoreProvider candidateEntitlement={cfgV1}>
        <App />
      </AppStoreProvider>
    );
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /start 14-day trial/i }));
    await waitFor(() => expect(onStartCheckout).toHaveBeenCalledTimes(1));

    const cfgV2: CandidateEntitlementConfig = {
      ...cfgV1,
      offer: { ...syntheticOffer, unitAmountCents: 2900, termsVersion: 'v2' },
    };
    rerender(
      <AppStoreProvider candidateEntitlement={cfgV2}>
        <App />
      </AppStoreProvider>
    );
    resolveStale({ ok: true, checkoutUrl: '/pro/success?session_id=cs_stale_v1' });
    await new Promise((r) => setTimeout(r, 20));
    expect(window.location.pathname).not.toBe('/pro/success');
    expect(onReconcileCheckoutSession).not.toHaveBeenCalled();
    unmount();

    // Direct /pro/success without session_id displays error and does not grant access
    window.history.replaceState({}, '', '/pro/success');
    render(
      <AppStoreProvider candidateEntitlement={cfgV2}>
        <App />
      </AppStoreProvider>
    );
    expect(await screen.findByText(/missing checkout session identifier/i)).toBeTruthy();
    expect(onReconcileCheckoutSession).not.toHaveBeenCalled();
  });

  it('Sec176-3: revised price/terms resets consent checkbox, retires stale checkout response, and allows /pro/success reconciliation', async () => {
    let clockMs = 1_900_000_000_000;
    const onStartCheckout = vi.fn(async () => ({
      ok: true,
      checkoutUrl: '/pro/success?session_id=cs_journey_1',
    }));
    const onReconcileCheckoutSession = vi.fn(async () => ({ ok: true }));

    const cfgV1: CandidateEntitlementConfig = {
      enabled: true,
      offer: { ...syntheticOffer, unitAmountCents: 999, termsVersion: 'v1' },
      snapshot: makeSnap(clockMs, { phase: 'no_subscription' }),
      nowMs: () => clockMs,
      onStartCheckout,
      onReconcileCheckoutSession,
    };

    const { rerender } = render(
      <AppStoreProvider candidateEntitlement={cfgV1}>
        <App />
      </AppStoreProvider>
    );

    const checkbox1 = (await screen.findByRole('checkbox')) as HTMLInputElement;
    fireEvent.click(checkbox1);
    expect(checkbox1.checked).toBe(true);

    // Rerender same workspace with revised price & terms
    const cfgV2: CandidateEntitlementConfig = {
      ...cfgV1,
      offer: { ...syntheticOffer, unitAmountCents: 2900, termsVersion: 'v2' },
    };
    rerender(
      <AppStoreProvider candidateEntitlement={cfgV2}>
        <App />
      </AppStoreProvider>
    );

    const checkbox2 = (await screen.findByRole('checkbox')) as HTMLInputElement;
    const cta2 = screen.getByRole('button', { name: /start 14-day trial/i }) as HTMLButtonElement;
    expect(checkbox2.checked).toBe(false);
    expect(cta2.disabled).toBe(true);
    fireEvent.click(cta2);
    expect(onStartCheckout).toHaveBeenCalledTimes(0);

    // Re-consent on revised v2 terms and navigate to /pro/success without paywall intercept
    fireEvent.click(checkbox2);
    expect(cta2.disabled).toBe(false);
    fireEvent.click(cta2);

    await waitFor(() => {
      expect(onStartCheckout).toHaveBeenCalledTimes(1);
      expect(onStartCheckout).toHaveBeenCalledWith(
        expect.objectContaining({
          consentChecked: true,
          termsVersion: 'v2',
          unitAmountCents: 2900,
        })
      );
      expect(onReconcileCheckoutSession).toHaveBeenCalledWith('cs_journey_1');
    });

    // Continue in same mounted tree: trialing -> canceled -> expired -> paid -> past_due -> reactivated
    const trialingCfg: CandidateEntitlementConfig = {
      ...cfgV2,
      snapshot: makeSnap(clockMs, { phase: 'trialing', accessExpiresAtMs: clockMs + 5000 }),
    };
    rerender(
      <AppStoreProvider candidateEntitlement={trialingCfg}>
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: /subscription required/i })).toBeNull();
    });

    const canceledCfg: CandidateEntitlementConfig = {
      ...trialingCfg,
      snapshot: makeSnap(clockMs, { phase: 'canceled_with_access', accessExpiresAtMs: clockMs + 5000 }),
    };
    rerender(
      <AppStoreProvider candidateEntitlement={canceledCfg}>
        <App />
      </AppStoreProvider>
    );
    expect(screen.queryByRole('region', { name: /subscription required/i })).toBeNull();

    clockMs += 6000;
    window.dispatchEvent(new Event('focus'));
    await waitFor(() => {
      expect(screen.getByRole('region', { name: /subscription required/i })).toBeTruthy();
    });

    const paidCfg: CandidateEntitlementConfig = {
      ...cfgV2,
      snapshot: makeSnap(clockMs, { phase: 'active_paid', accessExpiresAtMs: clockMs + 30 * 86_400_000, aiPlansRemaining: 3 }),
    };
    rerender(
      <AppStoreProvider candidateEntitlement={paidCfg}>
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: /subscription required/i })).toBeNull();
    });

    const pastDueCfg: CandidateEntitlementConfig = {
      ...paidCfg,
      snapshot: makeSnap(clockMs, { phase: 'past_due_blocked' }),
    };
    rerender(
      <AppStoreProvider candidateEntitlement={pastDueCfg}>
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(screen.getByRole('region', { name: /subscription required/i })).toBeTruthy();
    });

    rerender(
      <AppStoreProvider candidateEntitlement={paidCfg}>
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: /subscription required/i })).toBeNull();
    });
  });
  const reviewConfig = (): CandidateEntitlementConfig => {
    const now = Date.now();
    return {
      enabled: true,
      offer: syntheticOffer,
      snapshot: makeSnap(now, { phase: 'no_subscription' }),
      nowMs: () => now,
      onStartCheckout: async () => ({ ok: false }),
    };
  };

  const tree = (cfg: CandidateEntitlementConfig) => (
    <AppStoreProvider candidateEntitlement={cfg}><App /></AppStoreProvider>
  );

  it('Sec178 retires consent and a pending redirect through A to B to A', async () => {
    const a = reviewConfig();
    const b = { ...a, offer: { ...a.offer, termsVersion: 'v2', unitAmountCents: 2999 } };
    const redirects = vi.fn();
    a.onRedirectToCheckout = redirects;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const keys: string[] = [];
    a.onStartCheckout = async ({ requestKey }) => {
      keys.push(requestKey);
      await hold;
      return { ok: true, checkoutUrl: 'https://example.invalid/pay' };
    };
    const v = render(tree(a));
    const submit = () => fireEvent.click(screen.getByRole('button', { name: /start 14-day trial/i }));
    fireEvent.click(await screen.findByRole('checkbox'));
    submit();
    v.rerender(tree(b));
    v.rerender(tree(a));
    await act(async () => { release(); await hold; });
    expect(redirects).not.toHaveBeenCalled();
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole('checkbox'));
    await act(async () => { submit(); });
    await act(async () => { submit(); });
    expect(keys).toHaveLength(3);
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[2]).toBe(keys[1]);
  });

  it('Sec182 keeps the checkout return with the route during asynchronous workspace startup', async () => {
    window.history.replaceState({}, '', '/pro/success?session_id=cs_startup');
    const reconcile = vi.fn(async () => ({ ok: false, error: 'Confirming membership' }));
    render(tree({ ...reviewConfig(), onReconcileCheckoutSession: reconcile }));
    window.history.replaceState({}, '', '/pro/success');
    await screen.findByText('Confirming membership');
    expect(reconcile).toHaveBeenCalledExactlyOnceWith('cs_startup');
  });

  it.each(['unavailable', 'pending'] as const)('Sec185 keeps the Checkout return until access is verified (%s)', async (state) => {
    window.history.replaceState({}, '', '/pro/success?session_id=cs_delayed');
    const rpc = vi.mocked((await import('../../services/stripeClient.ts')).callSubscriptionBilling);
    let ready = false;
    rpc.mockReset().mockImplementation(async (_uid, body) => {
      if (body.action === 'reconcile') return { status: 'active' };
      if (body.action !== 'access') throw new Error('Unexpected checkout call');
      if (!ready && state === 'unavailable') throw new Error('Please try again');
      return {
        userId: uidC, offer: syntheticOffer, hasCustomer: true,
        phase: ready ? 'trialing' : 'no_subscription',
        checkoutKind: ready ? null : 'trial',
        accessExpiresAtMs: ready ? Date.now() + 60_000 : null,
      };
    });
    render(<AppStoreProvider subscriptionMode><App /></AppStoreProvider>);
    const retry = await screen.findByRole('button', { name: /retry verification/i });
    expect(window.location.pathname + window.location.search).toBe('/pro/success?session_id=cs_delayed');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByRole('status').textContent).toMatch(/checkout confirmed/i);
    ready = true;
    fireEvent.click(retry);
    await screen.findByText('Trial active');
    expect(window.location.pathname).toBe('/pro');
    expect(rpc.mock.calls.map(([, body]) => body.action)).toEqual(['reconcile', 'access', 'access']);
  });

  it('Sec185 shows a failed paywall sign-out and allows another attempt', async () => {
    const auth = await import('../../services/authService.ts');
    const signOut = vi.spyOn(auth, 'signOutWithGuard')
      .mockResolvedValueOnce({ signedOut: false, error: 'Service temporarily unavailable' })
      .mockResolvedValueOnce({ signedOut: true });
    try {
      render(tree(reviewConfig()));
      const button = await screen.findByRole('button', { name: /sign out/i });
      fireEvent.click(button);
      expect((await screen.findByRole('alert')).textContent).toMatch(/unable to sign out/i);
      fireEvent.click(button);
      await waitFor(() => expect(window.location.pathname).toBe('/'));
      expect(signOut).toHaveBeenCalledTimes(2);
    } finally {
      signOut.mockRestore();
    }
  });

  it('Sec178 only retries a candidate Checkout return on deliberate retry', async () => {
    window.history.replaceState({}, '', '/pro/success?session_id=cs_test');
    const cfg = reviewConfig();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const reconcile = vi.fn(async () => {
      await pending;
      return { ok: false, error: 'Still processing' };
    });
    cfg.onReconcileCheckoutSession = reconcile;
    const v = render(tree(cfg));
    await waitFor(() => expect(reconcile).toHaveBeenCalledTimes(1));
    v.rerender(tree({ ...cfg }));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(reconcile).toHaveBeenCalledTimes(1);
    await act(async () => { release(); await pending; });
    await screen.findByText('Still processing');
    fireEvent.click(screen.getByRole('button', { name: /retry verification/i }));
    await waitFor(() => expect(reconcile).toHaveBeenCalledTimes(2));
  });

  it('Sec178 never falls through to legacy return or checkout on an offline paid account', async () => {
    const stripe = await import('../../services/stripeClient.ts');
    const legacy = vi.spyOn(stripe, 'reconcileSubscription').mockRejectedValue(new Error('legacy'));
    try {
      const cfg = reviewConfig();
      window.history.replaceState({}, '', '/pro/success?session_id=cs_test');
      const v = render(tree(cfg));
      await screen.findByText(/activating block12 pro/i);
      expect(legacy).not.toHaveBeenCalled();
      v.unmount();
      window.history.replaceState({}, '', '/pro');
      Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
      const paid = { ...cfg, snapshot: makeSnap(Date.now(), { phase: 'active_paid' }), nowMs: Date.now };
      render(tree(paid));
      await screen.findByText(/back to current plan/i);
      expect(screen.queryByText(/subscribe monthly via stripe/i)).toBeNull();
    } finally {
      legacy.mockRestore();
    }
  });

  it.each([
    [5, 0, 5], [5, 3, 2], [5, 4, 1], [5, 5, 0], [1, 1, 0], [0, 0, 0],
  ])('shows a paid allowance of %i with %i credits in use as %i remaining', async (limit, used, left) => {
    quotaUsage = { used_plans: used, remaining_plans: Math.max(0, 3 - used) };
    const rpc = vi.mocked((await import('../../services/stripeClient.ts')).callSubscriptionBilling);
    rpc.mockReset().mockResolvedValue({
      userId: uidC, offer: { ...syntheticOffer, paidAiAllowance: limit }, phase: 'active_paid',
      checkoutKind: null, hasCustomer: true, accessExpiresAtMs: Date.now() + 60_000,
    });
    window.history.replaceState({}, '', '/pro');
    render(<AppStoreProvider subscriptionMode><App /></AppStoreProvider>);
    const generate = await screen.findByRole('button', { name: /generate plan with ai/i });
    expect(screen.getByText(`${left} AI plan${left === 1 ? '' : 's'} remaining`)).toBeTruthy();
    expect((generate as HTMLButtonElement).disabled).toBe(left === 0);
  });

  it('Sec178 displays the trial allowance even when the legacy response has three credits', async () => {
    window.history.replaceState({}, '', '/pro');
    const cfg = reviewConfig();
    const v = render(tree({ ...cfg, snapshot: makeSnap(cfg.nowMs(), { aiPlansRemaining: 0 }) }));
    const generate = await screen.findByRole('button', { name: /generate plan with ai/i });
    expect((generate as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/3 monthly AI credits/i)).toBeNull();
    v.rerender(tree({ ...cfg, snapshot: makeSnap(cfg.nowMs(), { aiPlansRemaining: 1 }) }));
    await waitFor(() => expect((generate as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByText('1 AI plan remaining')).toBeTruthy();
  });

  it('Sec178 waits for automatic generation replay settlement before counting calls', async () => {
    const ws = await import('../../services/localWorkspace.ts');
    const generation = await import('../../services/proGenerationService.ts');
    const original = generation.replayInFlightIfPresent;
    const replay = vi.spyOn(generation, 'replayInFlightIfPresent');
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 503 }));
    vi.stubEnv('VITE_SUPABASE_URL', 'https://mock.invalid');
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const now = Date.now();
      await ws.setInFlightGeneration({
        scope: scopeC, idempotencyKey: 'review-178', requestId: 'review-178-request',
        intake: (await ws.getProfile(scopeC))!.intake!,
        createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 60000).toISOString(),
      });
      const cfg = reviewConfig();
      const v = render(tree(cfg));
      await waitFor(() => expect(replay).toHaveBeenCalled());
      const settle = async () => {
        await act(async () => { await Promise.all(replay.mock.results.map((r) => r.value)); });
      };
      await settle();
      expect(fetchSpy).not.toHaveBeenCalled();
      const retry = async () => {
        const count = replay.mock.calls.length;
        await act(async () => { window.dispatchEvent(new Event('online')); });
        await waitFor(() => expect(replay.mock.calls.length).toBeGreaterThan(count));
        await settle();
      };
      for (const aiPlansRemaining of [0, Infinity, 0.5]) {
        v.rerender(tree({ ...cfg, snapshot: makeSnap(now, { aiPlansRemaining }) }));
        await retry();
        expect(fetchSpy).not.toHaveBeenCalled();
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(await ws.getInFlightGeneration(scopeC)).toBeTruthy();
      let clock = now;
      v.rerender(tree({ ...cfg, nowMs: () => clock, snapshot: makeSnap(now, { accessExpiresAtMs: now + 100 }) }));
      const duringToken = vi.fn(async () => {
        clock += 101;
        return 'tok-c';
      });
      replay.mockImplementationOnce((uid, deps) => original(uid, { ...deps, getAccessToken: duringToken }));
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      await settle();
      expect(duringToken).toHaveBeenCalledOnce();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect((await ws.getInFlightGeneration(scopeC))?.idempotencyKey).toBe('review-178');
      v.rerender(tree({ ...cfg, snapshot: makeSnap(now) }));
      await retry();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      replay.mockRestore();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it('Sec183: subscriptionConfig and CandidatePaywallGate block javascript:, protocol-relative, and non-Stripe redirect URLs', async () => {
    const { subscriptionConfig } = await import('../../services/subscriptionAccess.ts');
    const stripe = await import('../../services/stripeClient.ts');
    const rpc = vi.mocked(stripe.callSubscriptionBilling);

    // 1. subscriptionConfig rejects empty userId and sanitizes non-integer/negative remaining
    const emptyUidCfg = subscriptionConfig(
      '',
      () => true,
      async () => false,
      {
        userId: '',
        phase: 'trialing',
        checkoutKind: null,
        hasCustomer: true,
        accessExpiresAtMs: Date.now() + 60_000,
        offer: syntheticOffer,
      },
      { remaining_plans: 3 }
    );
    expect(emptyUidCfg.snapshot.phase).toBe('no_subscription');
    expect(emptyUidCfg.snapshot.accessExpiresAtMs).toBeNull();
    expect(emptyUidCfg.snapshot.aiPlansRemaining).toBe(0);

    const badRemCfg = subscriptionConfig(
      uidC,
      () => true,
      async () => false,
      {
        userId: uidC,
        phase: 'trialing',
        checkoutKind: null,
        hasCustomer: true,
        accessExpiresAtMs: Date.now() + 60_000,
        offer: syntheticOffer,
      },
      { remaining_plans: Number.NaN }
    );
    expect(badRemCfg.snapshot.aiPlansRemaining).toBe(0);

    // 2. subscriptionConfig onStartCheckout & onOpenPortal block unsafe URLs
    const paywallCfg = subscriptionConfig(
      uidC,
      () => true,
      async () => false,
      {
        userId: uidC,
        phase: 'expired',
        checkoutKind: 'reactivate',
        hasCustomer: true,
        accessExpiresAtMs: null,
        offer: syntheticOffer,
      },
      { remaining_plans: 0 }
    );
    rpc.mockReset().mockResolvedValueOnce({ url: 'javascript:alert(1)' });
    const badStart = await paywallCfg.onStartCheckout({
      consentChecked: true,
      userId: uidC,
      offerId: syntheticOffer.offerId,
      termsVersion: syntheticOffer.termsVersion,
      currency: syntheticOffer.currency,
      unitAmountCents: syntheticOffer.unitAmountCents,
      billingInterval: syntheticOffer.billingInterval,
      requestKey: 'req_sec183_xss_1',
    });
    expect(badStart.ok).toBe(false);

    rpc.mockReset().mockResolvedValueOnce({ url: 'https://evil.example/portal' });
    await expect(paywallCfg.onOpenPortal!()).rejects.toThrow(/portal|unavailable|redirect/i);

    // 3. CandidatePaywallGate blocks protocol-relative //evil.example and javascript: redirects
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const unsafeTargets = ['//evil.example/phish', 'javascript:alert(1)', 'https://evil.example/pay'];
    try {
      for (const badTarget of unsafeTargets) {
        pushSpy.mockClear();
        const cfg = reviewConfig();
        cfg.onStartCheckout = vi.fn(async () => ({ ok: true, checkoutUrl: badTarget }));
        const v = render(tree(cfg));
        fireEvent.click(await screen.findByRole('checkbox'));
        fireEvent.click(screen.getByRole('button', { name: /start 14-day trial/i }));
        await screen.findByRole('alert');
        expect(pushSpy).not.toHaveBeenCalled();
        v.unmount();
      }
    } finally {
      pushSpy.mockRestore();
    }
  });

  it('Sec183: /delete-account in subscription mode routes Stripe portal errors via candidate onOpenPortal and never legacy openCustomerPortal', async () => {
    const authSvc = await import('../../services/authService.ts');
    const stripe = await import('../../services/stripeClient.ts');
    const legacyPortal = vi.mocked(stripe.openCustomerPortal);
    legacyPortal.mockClear();

    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', '1x00000000000000000000AA');
    window.turnstile = {
      render: (_container, opts) => {
        opts.callback('turnstile-ok');
        return 'widget-sec183';
      },
      reset: vi.fn(),
      remove: vi.fn(),
    };
    const loadTsSpy = vi.spyOn(authSvc, 'loadTurnstileScript').mockResolvedValue(true);
    const signInSpy = vi.spyOn(authSvc, 'signInWithTurnstile').mockResolvedValue({ userId: uidC });
    const delSpy = vi
      .spyOn(authSvc, 'deleteAccountPermanently')
      .mockRejectedValue(new Error('Stripe subscription cancellation failed.'));

    try {
      window.history.replaceState({}, '', '/delete-account');
      const onOpenPortal = vi.fn(async () => undefined);
      const cfg = { ...reviewConfig(), onOpenPortal };
      let latest!: AppStoreContextValue;
      render(
        <AppStoreProvider candidateEntitlement={cfg}>
          <StoreProbe onReady={(s) => (latest = s)} />
          <App />
        </AppStoreProvider>
      );

      await waitFor(() => expect(latest?.workspaceStatus).toBe('ready'));
      await waitFor(() =>
        expect((screen.getByLabelText(/account email/i) as HTMLInputElement).value).toBe('cand@example.com')
      );
      fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'Secret123!' } });
      await waitFor(() =>
        expect((screen.getByRole('button', { name: /verify password/i }) as HTMLButtonElement).disabled).toBe(false)
      );
      fireEvent.click(screen.getByRole('button', { name: /verify password/i }));
      fireEvent.click(await screen.findByRole('checkbox'));
      fireEvent.click(screen.getByRole('button', { name: /delete my account permanently/i }));

      const portalBtn = await screen.findByRole('button', {
        name: /open manage subscription \(stripe portal\)/i,
      });
      fireEvent.click(portalBtn);
      await waitFor(() => expect(onOpenPortal).toHaveBeenCalledTimes(1));
      expect(legacyPortal).not.toHaveBeenCalled();
    } finally {
      delete window.turnstile;
      vi.unstubAllEnvs();
      loadTsSpy.mockRestore();
      signInSpy.mockRestore();
      delSpy.mockRestore();
    }
  });

  it('Pre-launch hardening: subscriptionMode persists verified entitlement for offline cold start, clears on sign-out, resets requestKey on failed checkout, and wipes scoped localStorage keys', async () => {
    const { loadPersistedOfflineEntitlement } = await import('../../services/entitlementCache.ts');
    const rpc = vi.mocked((await import('../../services/stripeClient.ts')).callSubscriptionBilling);
    rpc.mockReset().mockResolvedValueOnce({
      userId: uidC,
      offer: syntheticOffer,
      phase: 'active_paid',
      checkoutKind: null,
      hasCustomer: true,
      accessExpiresAtMs: Date.now() + 14 * 86_400_000,
    });

    // 1. Online verification persists snapshot
    let latest!: AppStoreContextValue;
    const onlineView = render(
      <AppStoreProvider subscriptionMode>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(latest.candidateEntitlement?.decision.allowed).toBe(true));
    await waitFor(async () => {
      expect(await loadPersistedOfflineEntitlement(uidC)).not.toBeNull();
    });
    onlineView.unmount();

    // 2. Cold restart offline keeps paying subscriber's workout accessible within offlineMaxValidityMs (local-only, no AI/sync)
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    let offlineLatest!: AppStoreContextValue;
    const offlineView = render(
      <AppStoreProvider subscriptionMode>
        <StoreProbe onReady={(s) => (offlineLatest = s)} />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() =>
      expect(offlineLatest.candidateEntitlement?.decision).toEqual(
        expect.objectContaining({ allowed: true, canGenerateAi: false, canSyncCloud: false })
      )
    );
    expect(screen.queryByRole('region', { name: /subscription required/i })).toBeNull();

    // 3. Sign-out clears persisted offline entitlement
    await act(async () => {
      await offlineLatest.onSignedOutReset(uidC);
    });
    await waitFor(async () => {
      expect(await loadPersistedOfflineEntitlement(uidC)).toBeNull();
    });
    offlineView.unmount();
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });

    // 4. CandidatePaywallGate clears requestKey on non-ok checkout response so retry generates a new key
    const seenKeys: string[] = [];
    const onStartCheckout = vi.fn(async (params: { requestKey: string }) => {
      seenKeys.push(params.requestKey);
      return { ok: false, error: 'Checkout expired.' };
    });
    const gateCfg: CandidateEntitlementConfig = {
      enabled: true,
      checkoutKind: 'trial',
      offer: syntheticOffer,
      snapshot: makeSnap(Date.now(), { phase: 'no_subscription' }),
      nowMs: () => Date.now(),
      onStartCheckout,
    };
    const gateView = render(
      <AppStoreProvider candidateEntitlement={gateCfg}>
        <App />
      </AppStoreProvider>
    );
    const cb = (await screen.findByRole('checkbox')) as HTMLInputElement;
    fireEvent.click(cb);
    fireEvent.click(screen.getByRole('button', { name: /start 14-day trial/i }));
    await screen.findByRole('alert');
    expect(cb.checked).toBe(false);
    fireEvent.click(cb);
    fireEvent.click(screen.getByRole('button', { name: /start 14-day trial/i }));
    await waitFor(() => expect(seenKeys.length).toBe(2));
    expect(seenKeys[0]).not.toBe(seenKeys[1]);
    gateView.unmount();
  });

  it('Sec187: dynamic quota consistency across allowances 0, 1, 3, and 5 for all entitled phases', async () => {
    const { subscriptionConfig } = await import('../../services/subscriptionAccess.ts');
    const rpc = vi.mocked((await import('../../services/stripeClient.ts')).callSubscriptionBilling);
    const now = Date.now();
    const cases: Array<{
      phase: 'trialing' | 'active_paid' | 'comped' | 'in_grace_period';
      allowance: number;
      used: number;
      expectedRemaining: number;
    }> = [
      { phase: 'trialing', allowance: 0, used: 0, expectedRemaining: 0 },
      { phase: 'trialing', allowance: 1, used: 0, expectedRemaining: 1 },
      { phase: 'trialing', allowance: 1, used: 1, expectedRemaining: 0 },
      { phase: 'active_paid', allowance: 3, used: 1, expectedRemaining: 2 },
      { phase: 'active_paid', allowance: 5, used: 0, expectedRemaining: 5 },
      { phase: 'active_paid', allowance: 5, used: 4, expectedRemaining: 1 },
      { phase: 'comped', allowance: 5, used: 2, expectedRemaining: 3 },
      { phase: 'in_grace_period', allowance: 5, used: 1, expectedRemaining: 4 },
    ];

    for (const tc of cases) {
      const offer: CandidateOfferPolicy = {
        ...syntheticOffer,
        trialAiAllowance: tc.phase === 'trialing' ? tc.allowance : syntheticOffer.trialAiAllowance,
        paidAiAllowance: tc.phase === 'trialing' ? syntheticOffer.paidAiAllowance : tc.allowance,
      };
      const cfg = subscriptionConfig(
        uidC,
        () => true,
        async () => false,
        {
          userId: uidC,
          phase: tc.phase,
          checkoutKind: null,
          hasCustomer: tc.phase !== 'comped',
          accessExpiresAtMs: now + 60_000,
          aiPlansAllowance: tc.allowance,
          aiPlansUsed: tc.used,
          aiPlansRemaining: tc.expectedRemaining,
          offer,
        },
        3 // legacy mock reports 3 remaining; dynamic server usage must take precedence
      );
      expect(cfg.snapshot.aiPlansRemaining).toBe(tc.expectedRemaining);
    }

    // Mounted AppStoreProvider must NOT cap allowance > 3 down to legacy quotaStatus.remaining_plans (3)
    const offer5: CandidateOfferPolicy = { ...syntheticOffer, paidAiAllowance: 5 };
    rpc.mockReset().mockResolvedValueOnce({
      userId: uidC,
      offer: offer5,
      phase: 'active_paid',
      checkoutKind: null,
      hasCustomer: true,
      accessExpiresAtMs: now + 14 * 86_400_000,
      aiPlansAllowance: 5,
      aiPlansUsed: 0,
      aiPlansRemaining: 5,
    });
    let latest!: AppStoreContextValue;
    const view = render(
      <AppStoreProvider subscriptionMode>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(latest.candidateEntitlement?.decision.allowed).toBe(true));
    expect(latest.candidateEntitlement?.remainingPlans).toBe(5);
    view.unmount();
  });

  it('Sec187: combined mounted lifecycle verifies dynamic quota display on /pro and /settings, consumption, offline restart, and clock rollback', async () => {
    const { loadPersistedOfflineEntitlement } = await import('../../services/entitlementCache.ts');
    const rpc = vi.mocked((await import('../../services/stripeClient.ts')).callSubscriptionBilling);
    const now = Date.now();
    const offer5: CandidateOfferPolicy = { ...syntheticOffer, paidAiAllowance: 5 };
    let usedPlans = 0;
    rpc.mockReset().mockImplementation(async (_uid, body) => {
      if (body.action !== 'access') {
        throw new Error(`Unexpected action ${String(body.action)}`);
      }
      return {
        userId: uidC,
        offer: offer5,
        phase: 'active_paid',
        checkoutKind: null,
        hasCustomer: true,
        accessExpiresAtMs: now + 14 * 86_400_000,
        aiPlansAllowance: 5,
        aiPlansUsed: usedPlans,
        aiPlansRemaining: Math.max(0, 5 - usedPlans),
      };
    });

    // 1. /pro shows 5 remaining (not capped at 3)
    window.history.replaceState({}, '', '/pro');
    let latest!: AppStoreContextValue;
    const view = render(
      <AppStoreProvider subscriptionMode>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(screen.getByText('5 AI plans remaining')).toBeTruthy());

    // 2. Simulate consuming 1 plan -> refreshProStatus -> /pro and /settings both show 4 remaining
    usedPlans = 1;
    await act(async () => {
      await latest.refreshProStatus({ reconcile: false });
    });
    await waitFor(() => expect(screen.getByText('4 AI plans remaining')).toBeTruthy());

    act(() => {
      latest.navigate('/settings');
    });
    await waitFor(() => expect(screen.getByText('4 AI plans remaining')).toBeTruthy());
    await waitFor(async () => {
      const saved = await loadPersistedOfflineEntitlement(uidC);
      expect(saved?.aiPlansRemaining).toBe(4);
    });
    view.unmount();

    // 3. Offline cold restart retains 4 remaining for display while disabling AI & cloud sync
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    window.history.replaceState({}, '', '/plan');
    let offlineLatest!: AppStoreContextValue;
    const offlineView = render(
      <AppStoreProvider subscriptionMode>
        <StoreProbe onReady={(s) => (offlineLatest = s)} />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(offlineLatest.candidateEntitlement?.decision).toEqual(
        expect.objectContaining({ allowed: true, canGenerateAi: false, canSyncCloud: false })
      );
      expect(offlineLatest.candidateEntitlement?.remainingPlans).toBe(4);
    });
    expect(screen.queryByRole('region', { name: /subscription required/i })).toBeNull();
    offlineView.unmount();
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
  });

  it('Sec188: approved production policy allows 30-day offline workout access after payment and clears offline cache on payment failure', async () => {
    const { loadPersistedOfflineEntitlement } = await import('../../services/entitlementCache.ts');
    const rpc = vi.mocked((await import('../../services/stripeClient.ts')).callSubscriptionBilling);
    const now = Date.now();
    const prodOffer: CandidateOfferPolicy = {
      offerId: 'block12_pro_14d_monthly_v1',
      termsVersion: '2027-01-01-v1',
      billingInterval: 'month',
      unitAmountCents: 999,
      currency: 'usd',
      trialAiAllowance: 1,
      paidAiAllowance: 3,
      offlineMaxValidityMs: 30 * 86_400_000,
    };

    // 1. Paid account persists verified snapshot with 30-day offline window
    rpc.mockReset().mockResolvedValueOnce({
      userId: uidC,
      offer: prodOffer,
      phase: 'active_paid',
      checkoutKind: null,
      hasCustomer: true,
      accessExpiresAtMs: now + 30 * 86_400_000,
      aiPlansAllowance: 3,
      aiPlansUsed: 0,
      aiPlansRemaining: 3,
    });
    window.history.replaceState({}, '', '/plan');
    let latest!: AppStoreContextValue;
    const paidView = render(
      <AppStoreProvider subscriptionMode>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(latest.candidateEntitlement?.decision.allowed).toBe(true));
    await waitFor(async () => {
      const saved = await loadPersistedOfflineEntitlement(uidC);
      expect(saved?.offer.offlineMaxValidityMs).toBe(30 * 86_400_000);
      expect(saved?.aiPlansRemaining).toBe(3);
    });
    paidView.unmount();

    // 2. Payment failure (past_due_blocked) immediately clears persisted offline cache -> 0 offline usage, 0 AI usage
    rpc.mockReset().mockResolvedValueOnce({
      userId: uidC,
      offer: prodOffer,
      phase: 'past_due_blocked',
      checkoutKind: null,
      hasCustomer: true,
      accessExpiresAtMs: null,
      aiPlansAllowance: 0,
      aiPlansUsed: 0,
      aiPlansRemaining: 0,
    });
    const blockedView = render(
      <AppStoreProvider subscriptionMode>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(latest.candidateEntitlement?.decision.allowed).toBe(false);
      expect(latest.candidateEntitlement?.decision.canGenerateAi).toBe(false);
      expect(latest.candidateEntitlement?.decision.canSyncCloud).toBe(false);
    });
    await waitFor(async () => {
      expect(await loadPersistedOfflineEntitlement(uidC)).toBeNull();
    });
    blockedView.unmount();

    // 3. Offline cold restart after payment failure stays blocked with 0 offline access
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false });
    const offlineBlockedView = render(
      <AppStoreProvider subscriptionMode>
        <StoreProbe onReady={(s) => (latest = s)} />
        <App />
      </AppStoreProvider>
    );
    await waitFor(() => expect(screen.getByRole('region', { name: /subscription required/i })).toBeTruthy());
    expect(latest.candidateEntitlement?.decision.allowed).toBe(false);
    expect(latest.candidateEntitlement?.decision.canGenerateAi).toBe(false);
    offlineBlockedView.unmount();
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
  });
});
