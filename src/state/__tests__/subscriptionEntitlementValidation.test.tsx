import { act, render, waitFor } from '@testing-library/react';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import {
  clearWorkspace,
  closeWorkspaceDb,
  enqueueOutbox,
  getInFlightGeneration,
  getPendingPreview,
  getProfile,
  listOutbox,
  listPlans,
  listScopeExerciseLogs,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  saveProgramStartDate,
  setInFlightGeneration,
  type CloudPlanRow,
  type CloudProfileRow,
} from '../../services/localWorkspace.ts';
import { resolvePostSignInWorkspace } from '../../services/authService.ts';
import { enqueueProfileSync } from '../../services/syncOutbox.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';
import { makeAccountPlan, makeIntake } from '../../test/workoutFixtures.ts';

let mockSessionUser: { id: string; email: string } | null = null;
const mockRpc = vi.fn<
  (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message?: string; status?: number } | null; status?: number }>
>();
const mockFetchCloudSnapshot = vi.fn<
  (uid: string) => Promise<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>
>();
const mockReconcile = vi.fn<
  () => Promise<{ status: string; cached: boolean; is_comped?: boolean }>
>();
const mockSignOut = vi.fn(async () => {
  mockSessionUser = null;
  return { error: null };
});

let authStateListener:
  | ((event: string, session: { user: { id: string; email: string } } | null) => void)
  | null = null;

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: mockSessionUser
            ? { access_token: `tok-${mockSessionUser.id}`, user: mockSessionUser }
            : null,
        },
        error: null,
      }),
      signOut: () => mockSignOut(),
      onAuthStateChange: (
        cb: (event: string, session: { user: { id: string; email: string } } | null) => void
      ) => {
        authStateListener = cb;
        return {
          data: {
            subscription: {
              unsubscribe: () => {
                if (authStateListener === cb) authStateListener = null;
              },
            },
          },
        };
      },
    },
    rpc: (fn: string, args?: Record<string, unknown>) => mockRpc(fn, args),
  }),
}));

vi.mock('../../services/stripeClient.ts', () => ({
  reconcileSubscription: () => mockReconcile(),
}));

vi.mock('../../services/syncOutbox.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/syncOutbox.ts')>();
  return {
    ...actual,
    fetchCloudWorkspaceSnapshot: (uid: string) => mockFetchCloudSnapshot(uid),
  };
});

function validQuota(status: 'active' | 'in_grace_period' | 'expired' | 'none') {
  return {
    status,
    remaining_plans: status === 'active' || status === 'in_grace_period' ? 3 : 0,
    reserved_plans: 0,
    period_end:
      status === 'none'
        ? null
        : new Date(Date.now() + (status === 'expired' ? -5 : 30) * 86_400_000).toISOString(),
    cancel_at_period_end: false,
    has_active_cloud_data: status === 'active' || status === 'in_grace_period',
    active_plan_activated_at:
      status === 'active' || status === 'in_grace_period' ? new Date().toISOString() : null,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('B12-TRIAL-02B: Runtime subscription entitlement validation', () => {
  const uidA = 'u-ent-a';
  const scopeA = `users/${uidA}` as const;
  const uidB = 'u-ent-b';
  const scopeB = `users/${uidB}` as const;
  let storeRef: AppStoreContextValue | null = null;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  const nodeProc = (
    globalThis as unknown as {
      process: {
        on: (event: string, listener: (reason: unknown) => void) => void;
        off: (event: string, listener: (reason: unknown) => void) => void;
      };
    }
  ).process;

  const StoreSpy: React.FC = () => {
    const store = useAppStore();
    useEffect(() => {
      storeRef = store;
    });
    return null;
  };

  function renderSettings() {
    window.history.pushState({}, '', '/settings');
    return render(
      <AppStoreProvider>
        <StoreSpy />
        <App />
      </AppStoreProvider>
    );
  }

  function makeMatchingSnapshot(
    plan: ReturnType<typeof makeAccountPlan>,
    intake = makeIntake('imperial')
  ) {
    return {
      profile: {
        active_plan_id: plan.id,
        sync_version: 1,
        profile_data: { intake },
        updated_at: '2026-12-20T00:00:00.000Z',
      },
      plans: [
        {
          id: plan.id,
          origin: plan.origin,
          status: plan.status,
          sync_version: 1,
          schema_version: plan.schemaVersion,
          plan_data: plan as unknown as Record<string, unknown>,
          created_at: plan.createdAt,
          updated_at: plan.updatedAt,
        },
      ],
    };
  }

  function syncWriteCalls() {
    return mockRpc.mock.calls.filter(([fn]) => fn !== 'get_pro_quota_status');
  }

  async function seedAccount(scope: `users/${string}`, name: string) {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    const plan = makeAccountPlan(name, 'pro_ai');
    await saveAndActivatePlan(scope, plan);
    await saveExerciseLog({
      scope,
      planId: plan.id,
      weekNumber: 1,
      exerciseId: plan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '8', weightUnit: 'imperial' }],
      updatedAt: '2026-12-10T10:00:00.000Z',
    });
    return { plan, intake };
  }

  beforeEach(async () => {
    unhandled.length = 0;
    nodeProc.on('unhandledRejection', onUnhandled);
    storeRef = null;
    authStateListener = null;
    mockSessionUser = { id: uidA, email: 'ent-a@example.com' };
    mockRpc.mockReset();
    mockFetchCloudSnapshot.mockReset();
    mockReconcile.mockReset();
    mockSignOut.mockReset();
    mockReconcile.mockResolvedValue({ status: 'active', cached: false });
    mockSignOut.mockImplementation(async () => {
      mockSessionUser = null;
      return { error: null };
    });
    await clearWorkspace(scopeA);
    await clearWorkspace(scopeB);
  });

  afterEach(async () => {
    try {
      await new Promise((r) => setTimeout(r, 15));
      expect(unhandled).toHaveLength(0);
    } finally {
      nodeProc.off('unhandledRejection', onUnhandled);
      vi.restoreAllMocks();
    }
  });

  it.each([
    { status: 'active' as const, expectedTier: 'pro_active' as const, expectedBadge: 'backed_up' as const },
    {
      status: 'in_grace_period' as const,
      expectedTier: 'pro_active' as const,
      expectedBadge: 'backed_up' as const,
    },
    { status: 'expired' as const, expectedTier: 'pro_canceled' as const, expectedBadge: 'paused_pro_lapsed' as const },
    { status: 'none' as const, expectedTier: 'free' as const, expectedBadge: 'local_only' as const },
  ])('authorizes valid contract status $status (1, 2, 3, 4)', async ({ status, expectedTier, expectedBadge }) => {
    const { plan, intake } = await seedAccount(scopeA, `Valid-${status}`);
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: validQuota(status), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    renderSettings();
    await waitFor(() => expect(storeRef?.tierStatus).toBe(expectedTier));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe(expectedBadge));
  });

  it.each([
    { label: 'checkout_pending', payload: { ...validQuota('active'), status: 'checkout_pending' } },
    { label: 'fictional_unknown', payload: { ...validQuota('active'), status: 'fictional_unknown' } },
    { label: 'trialing', payload: { ...validQuota('active'), status: 'trialing' } },
    { label: 'past_due', payload: { ...validQuota('active'), status: 'past_due' } },
    { label: 'canceled', payload: { ...validQuota('active'), status: 'canceled' } },
    { label: 'unpaid', payload: { ...validQuota('active'), status: 'unpaid' } },
    { label: 'incomplete', payload: { ...validQuota('active'), status: 'incomplete' } },
    { label: 'incomplete_expired', payload: { ...validQuota('active'), status: 'incomplete_expired' } },
    { label: 'paused', payload: { ...validQuota('active'), status: 'paused' } },
    {
      label: 'missing status',
      payload: {
        remaining_plans: 3,
        reserved_plans: 0,
        period_end: null,
        cancel_at_period_end: false,
        has_active_cloud_data: true,
        active_plan_activated_at: null,
      },
    },
    { label: 'null status', payload: { ...validQuota('active'), status: null } },
    { label: 'null payload', payload: null },
    { label: 'undefined payload', payload: undefined },
    { label: 'array payload', payload: [] },
    {
      label: 'malformed remaining_plans',
      payload: { ...validQuota('active'), remaining_plans: '3' },
    },
    {
      label: 'malformed has_active_cloud_data',
      payload: { ...validQuota('active'), has_active_cloud_data: 'yes' },
    },
  ])(
    'rejects unsupported or malformed quota response ($label) and blocks cloud reads/writes/restore/sign-out sync (5-12, 16, 23)',
    async ({ payload }) => {
      const { plan, intake } = await seedAccount(scopeA, 'InvalidQuota');
      const profile = (await getProfile(scopeA))!;
      await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-27' });
      mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
      mockRpc.mockImplementation(async (fn) => {
        if (fn === 'get_pro_quota_status') {
          return { data: payload, error: null, status: 200 };
        }
        return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
      });

      renderSettings();
      await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
      await waitFor(() => expect(storeRef?.syncBadgeState).not.toBe('backed_up'));

      expect(storeRef?.tierStatus).not.toBe('pro_active');
      expect(mockFetchCloudSnapshot).not.toHaveBeenCalled();

      await act(async () => {
        await storeRef!.syncNow();
      });
      expect(syncWriteCalls()).toHaveLength(0);

      let restoreRes!: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
      await act(async () => {
        restoreRes = await storeRef!.restoreFromCloud();
      });
      expect(restoreRes.status).toBe('failed');
      expect(mockFetchCloudSnapshot).not.toHaveBeenCalled();

      let signOutRes!: { signedOut: boolean; pendingCount?: number };
      await act(async () => {
        signOutRes = await storeRef!.handleSignOut({ syncFirst: true });
      });
      expect(signOutRes.signedOut).toBe(false);
      expect(syncWriteCalls()).toHaveLength(0);

      await closeWorkspaceDb();
      expect(await listPlans(scopeA)).toHaveLength(1);
      expect(await listScopeExerciseLogs(scopeA)).toHaveLength(1);
      expect(await listOutbox(scopeA)).toHaveLength(1);
    }
  );

  it('suspends previously active account on checkout_pending/unknown, keeps expired blocked on unknown, and recovers on valid reverification (13, 14, 15, 24, 25, 26, 27, 29)', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'TransitionCheck');
    const profile = (await getProfile(scopeA))!;
    const deadLetterId = await enqueueOutbox({
      scope: scopeA,
      opType: 'upsert_profile',
      payload: { profileData: { intake }, activePlanId: plan.id },
      status: 'dead_letter',
      attempts: 5,
      nextRetryAt: null,
      lastErrorCode: 'http_400',
      createdAt: '2026-12-10T00:00:00.000Z',
    });
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: validQuota('active'), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    renderSettings();
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: { ...validQuota('active'), status: 'checkout_pending' }, error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    mockFetchCloudSnapshot.mockClear();
    await act(async () => {
      await storeRef!.refreshProStatus();
      await storeRef!.updateProgramStartDate('2026-12-28');
      await storeRef!.syncNow();
    });
    expect(storeRef?.tierStatus).not.toBe('pro_active');
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');
    expect(mockFetchCloudSnapshot).not.toHaveBeenCalled();
    expect(syncWriteCalls()).toHaveLength(0);

    await act(async () => {
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(syncWriteCalls()).toHaveLength(0);

    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: validQuota('expired'), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    expect(storeRef?.tierStatus).toBe('pro_canceled');

    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: { ...validQuota('active'), status: 'fictional_unknown' }, error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    await act(async () => {
      await storeRef!.refreshProStatus();
      await storeRef!.syncNow();
    });
    expect(storeRef?.tierStatus).not.toBe('pro_active');
    expect(syncWriteCalls()).toHaveLength(0);

    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    await saveProgramStartDate(scopeA, profile.programStartDate ?? '2026-12-28');
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: validQuota('active'), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    expect(storeRef?.tierStatus).toBe('pro_active');

    await closeWorkspaceDb();
    expect(await listPlans(scopeA)).toHaveLength(1);
    expect(await listScopeExerciseLogs(scopeA)).toHaveLength(1);
    expect((await listOutbox(scopeA)).some((r) => r.id === deadLetterId && r.status === 'dead_letter')).toBe(
      true
    );
  });

  it('rejects malformed response after reconciliation without falling back to initial valid quota (17)', async () => {
    let calls = 0;
    const res = await resolvePostSignInWorkspace(
      uidA,
      { reconcile: true },
      {
        getQuotaStatus: async () => {
          calls += 1;
          if (calls === 1) return validQuota('active');
          return { ...validQuota('active'), status: 'checkout_pending' } as unknown as ReturnType<
            typeof validQuota
          >;
        },
        reconcile: async () => ({ status: 'active', cached: false }),
        fetchCloudSnapshot: async () => {
          throw new Error('must not fetch snapshot');
        },
      }
    );
    expect(res.kind).toBe('unverified');
  });

  it('preserves conflict protection, ignores stale responses, and isolates A->B->A and sign-out races (18-22, 28, 30)', async () => {
    const { plan: planA, intake: intakeA } = await seedAccount(scopeA, 'RaceA');
    const diffPlan = makeAccountPlan('RaceDiff', 'pro_ai');
    const { plan: planB, intake: intakeB } = await seedAccount(scopeB, 'RaceB');
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      uid === uidB ? makeMatchingSnapshot(planB, intakeB) : makeMatchingSnapshot(diffPlan, intakeA)
    );
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: validQuota('active'), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    renderSettings();
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: { ...validQuota('active'), status: 'fictional_unknown' }, error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');
    expect(storeRef?.tierStatus).not.toBe('pro_active');

    const oldValidEntered = createDeferred<void>();
    const oldValidGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    let seq = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        seq += 1;
        if (seq === 1) {
          oldValidEntered.resolve();
          return oldValidGate.promise;
        }
        return { data: { ...validQuota('active'), status: 'fictional_unknown' }, error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    let oldRefresh!: Promise<unknown>;
    act(() => {
      oldRefresh = storeRef!.refreshProStatus();
    });
    await oldValidEntered.promise;
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    await act(async () => {
      oldValidGate.resolve({ data: validQuota('active'), error: null, status: 200 });
      await oldRefresh;
    });
    expect(storeRef?.tierStatus).not.toBe('pro_active');

    const oldBadEntered = createDeferred<void>();
    const oldBadGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    let seq2 = 0;
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      uid === uidB ? makeMatchingSnapshot(planB, intakeB) : makeMatchingSnapshot(planA, intakeA)
    );
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        seq2 += 1;
        if (seq2 === 1) {
          oldBadEntered.resolve();
          return oldBadGate.promise;
        }
        return { data: validQuota('active'), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    let oldBadRefresh!: Promise<unknown>;
    act(() => {
      oldBadRefresh = storeRef!.refreshProStatus();
    });
    await oldBadEntered.promise;
    await act(async () => {
      mockSessionUser = { id: uidB, email: 'ent-b@example.com' };
      authStateListener?.('SIGNED_IN', { user: mockSessionUser });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await act(async () => {
      oldBadGate.resolve({
        data: { ...validQuota('active'), status: 'fictional_unknown' },
        error: null,
        status: 200,
      });
      await oldBadRefresh;
    });
    expect(storeRef?.userId).toBe(uidB);
    expect(storeRef?.tierStatus).toBe('pro_active');

    await act(async () => {
      mockSessionUser = { id: uidA, email: 'ent-a@example.com' };
      authStateListener?.('SIGNED_IN', { user: mockSessionUser });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidA));

    await act(async () => {
      mockSessionUser = null;
      authStateListener?.('SIGNED_OUT', null);
    });
    await waitFor(() => expect(storeRef?.userId).toBeNull());
  });

  it('R1-01: blocks unverified startup/reconnect in-flight AI replay and resumes once after valid verification', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Replay-Plan');
    await setInFlightGeneration({
      scope: scopeA,
      idempotencyKey: 'idem-startup-r1',
      requestId: 'req-startup-r1',
      intake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    const sentKeys: Array<string | null> = [];
    const origFetch = globalThis.fetch;
    const origSupabaseUrl = import.meta.env.VITE_SUPABASE_URL;
    vi.stubEnv('VITE_SUPABASE_URL', 'https://test.supabase.co');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-test');
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      sentKeys.push(headers['Idempotency-Key'] ?? null);
      if (sentKeys.length === 1) {
        return new Response(
          JSON.stringify({
            blueprint: {
              programName: 'Resumed AI',
              phases: [
                {
                  startWeek: 1,
                  endWeek: 2,
                  phaseName: 'Base',
                  sessions: [1, 2, 3].map((d) => ({
                    dayNumber: d,
                    focusLabel: `Day ${d}`,
                    exercises: [
                      {
                        name: 'Back Squat',
                        sets: 3,
                        repRange: '8-10',
                        restSeconds: 120,
                        progressionNote: 'Add 5 lbs.',
                      },
                      {
                        name: 'Bench Press',
                        sets: 3,
                        repRange: '8-10',
                        restSeconds: 120,
                        progressionNote: 'Add 5 lbs.',
                      },
                    ],
                  })),
                },
                {
                  startWeek: 3,
                  endWeek: 4,
                  phaseName: 'Peak',
                  sessions: [1, 2, 3].map((d) => ({
                    dayNumber: d,
                    focusLabel: `Day ${d}`,
                    exercises: [
                      {
                        name: 'Back Squat',
                        sets: 4,
                        repRange: '5-7',
                        restSeconds: 150,
                        progressionNote: 'Add 5 lbs.',
                      },
                      {
                        name: 'Bench Press',
                        sets: 4,
                        repRange: '5-7',
                        restSeconds: 150,
                        progressionNote: 'Add 5 lbs.',
                      },
                    ],
                  })),
                },
              ],
            },
            request_id: 'req-startup-r1',
            schema_version: 1,
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ error_code: 'temp' }), { status: 503 });
    });
    globalThis.fetch = fetchSpy as typeof fetch;

    try {
      const initialQuota = createDeferred<{ data: unknown; error: null }>();
      mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
      mockRpc.mockImplementationOnce(async () => initialQuota.promise);

      renderSettings();
      await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
      await new Promise((r) => setTimeout(r, 25));
      expect(fetchSpy).toHaveBeenCalledTimes(0);

      await act(async () => {
        initialQuota.resolve({ data: { ...validQuota('none'), status: 'checkout_pending' }, error: null });
      });
      await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_unpaid'));
      expect(fetchSpy).toHaveBeenCalledTimes(0);

      await act(async () => {
        window.dispatchEvent(new Event('online'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(fetchSpy).toHaveBeenCalledTimes(0);

      await closeWorkspaceDb();
      const preserved = await getInFlightGeneration(scopeA);
      expect(preserved?.idempotencyKey).toBe('idem-startup-r1');

      mockRpc.mockImplementation(async (fn) => {
        if (fn === 'get_pro_quota_status') {
          return { data: validQuota('active'), error: null };
        }
        return { data: { status: 'ok', sync_version: 1 }, error: null };
      });
      await act(async () => {
        await storeRef?.refreshProStatus();
      });

      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      expect(sentKeys).toEqual(['idem-startup-r1']);
      await waitFor(async () => {
        expect(await getInFlightGeneration(scopeA)).toBeUndefined();
      });
    } finally {
      globalThis.fetch = origFetch;
      vi.stubEnv('VITE_SUPABASE_URL', origSupabaseUrl ?? '');
      vi.unstubAllEnvs();
    }
  });

  it('R1-02: retires active restores and confirmation tokens on settled entitlement invalidation', async () => {
    const { plan: localPlan, intake } = await seedAccount(scopeA, 'Local-Keep');
    const cloudPlan = makeAccountPlan('Cloud-Overwrite', 'pro_ai');
    const cloudSnap = makeMatchingSnapshot(cloudPlan, intake);

    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: validQuota('active'), error: null };
      }
      return { data: { status: 'ok', sync_version: 1 }, error: null };
    });
    mockFetchCloudSnapshot.mockResolvedValue(cloudSnap);

    renderSettings();
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    const heldDirectSnap = createDeferred<ReturnType<typeof makeMatchingSnapshot>>();
    mockFetchCloudSnapshot.mockImplementationOnce(() => heldDirectSnap.promise);
    let directRestorePromise!: ReturnType<AppStoreContextValue['restoreFromCloud']>;
    act(() => {
      directRestorePromise = storeRef!.restoreFromCloud();
    });

    await waitFor(() => expect(mockFetchCloudSnapshot).toHaveBeenCalledTimes(2));
    mockRpc.mockImplementationOnce(async () => ({
      data: { ...validQuota('none'), status: 'checkout_pending' },
      error: null,
    }));
    await act(async () => {
      await storeRef?.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_unpaid'));

    await act(async () => {
      heldDirectSnap.resolve(cloudSnap);
    });
    const directResult = await directRestorePromise;
    expect(directResult.status).not.toBe('restored');

    await closeWorkspaceDb();
    const afterDirect = await listPlans(scopeA);
    expect(afterDirect.some((p) => p.id === localPlan.id && p.status === 'active')).toBe(true);
    expect(afterDirect.some((p) => p.id === cloudPlan.id)).toBe(false);

    mockRpc.mockImplementation(async () => ({ data: validQuota('active'), error: null }));
    mockFetchCloudSnapshot.mockResolvedValue(cloudSnap);
    await act(async () => {
      await storeRef?.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    let firstToken: string | undefined;
    await act(async () => {
      const prompt = await storeRef!.restoreFromCloud();
      expect(prompt.status).toBe('needs_confirmation');
      if (prompt.status === 'needs_confirmation') {
        firstToken = prompt.confirmationToken;
      }
    });
    expect(firstToken).toBeTruthy();

    mockRpc.mockImplementationOnce(async () => ({
      data: { ...validQuota('none'), status: 'checkout_pending' },
      error: null,
    }));
    await act(async () => {
      await storeRef?.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_unpaid'));

    mockRpc.mockImplementation(async () => ({ data: validQuota('active'), error: null }));
    await act(async () => {
      await storeRef?.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    await act(async () => {
      const reused = await storeRef!.restoreFromCloud({ confirmationToken: firstToken });
      expect(reused).toMatchObject({ status: 'blocked', reason: 'confirmation_invalid' });
    });
    await closeWorkspaceDb();
    const afterReuse = await listPlans(scopeA);
    expect(afterReuse.some((p) => p.id === localPlan.id && p.status === 'active')).toBe(true);
    expect(afterReuse.some((p) => p.id === cloudPlan.id)).toBe(false);

    let freshToken: string | undefined;
    await act(async () => {
      const freshPrompt = await storeRef!.restoreFromCloud();
      expect(freshPrompt.status).toBe('needs_confirmation');
      if (freshPrompt.status === 'needs_confirmation') {
        freshToken = freshPrompt.confirmationToken;
      }
    });
    const heldConfirmSnap = createDeferred<ReturnType<typeof makeMatchingSnapshot>>();
    mockFetchCloudSnapshot.mockImplementationOnce(() => heldConfirmSnap.promise);
    let confirmedPromise!: ReturnType<AppStoreContextValue['restoreFromCloud']>;
    act(() => {
      confirmedPromise = storeRef!.restoreFromCloud({ confirmationToken: freshToken });
    });
    mockRpc.mockImplementationOnce(async () => ({
      data: { ...validQuota('none'), status: 'checkout_pending' },
      error: null,
    }));
    await act(async () => {
      await storeRef?.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_unpaid'));
    await act(async () => {
      heldConfirmSnap.resolve(cloudSnap);
    });
    const confirmedResult = await confirmedPromise;
    expect(confirmedResult.status).not.toBe('restored');
    await closeWorkspaceDb();
    const afterConfirmedCancel = await listPlans(scopeA);
    expect(afterConfirmedCancel.some((p) => p.id === localPlan.id && p.status === 'active')).toBe(true);
    expect(afterConfirmedCancel.some((p) => p.id === cloudPlan.id)).toBe(false);
  });

  it('R1-04: mounted AppStoreProvider rejects period_end nonsense, remaining_plans 1e20, and empty active_plan_activated_at', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Malformed-Fields');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: { ...validQuota('active'), period_end: 'nonsense' }, error: null };
      }
      return { data: { status: 'ok', sync_version: 1 }, error: null };
    });

    renderSettings();
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_unpaid'));
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');
    expect(syncWriteCalls()).toHaveLength(0);

    for (const patch of [{ remaining_plans: 1e20 }, { active_plan_activated_at: '' }]) {
      mockRpc.mockImplementation(async (fn) => {
        if (fn === 'get_pro_quota_status') {
          return { data: { ...validQuota('active'), ...patch }, error: null };
        }
        return { data: { status: 'ok', sync_version: 1 }, error: null };
      });
      await act(async () => {
        await storeRef?.refreshProStatus();
      });
      expect(storeRef?.tierStatus).toBe('pro_unpaid');
      expect(storeRef?.syncBadgeState).not.toBe('backed_up');
    }
  });

  function makeSyntheticBlueprint(programName: string) {
    return {
      programName,
      phases: [
        {
          startWeek: 1,
          endWeek: 2,
          phaseName: 'Base',
          sessions: [1, 2, 3].map((d) => ({
            dayNumber: d,
            focusLabel: `Day ${d}`,
            exercises: [
              {
                name: 'Back Squat',
                sets: 3,
                repRange: '8-10',
                restSeconds: 120,
                progressionNote: 'Add 5 lbs.',
              },
              {
                name: 'Bench Press',
                sets: 3,
                repRange: '8-10',
                restSeconds: 120,
                progressionNote: 'Add 5 lbs.',
              },
            ],
          })),
        },
        {
          startWeek: 3,
          endWeek: 4,
          phaseName: 'Peak',
          sessions: [1, 2, 3].map((d) => ({
            dayNumber: d,
            focusLabel: `Day ${d}`,
            exercises: [
              {
                name: 'Back Squat',
                sets: 4,
                repRange: '5-7',
                restSeconds: 150,
                progressionNote: 'Add 5 lbs.',
              },
              {
                name: 'Bench Press',
                sets: 4,
                repRange: '5-7',
                restSeconds: 150,
                progressionNote: 'Add 5 lbs.',
              },
            ],
          })),
        },
      ],
    };
  }

  function renderPro() {
    window.history.pushState({}, '', '/pro');
    return render(
      <AppStoreProvider>
        <StoreSpy />
        <App />
      </AppStoreProvider>
    );
  }

  it('R2-01: late manual AI response after settled denial does not write preview, clear key, or navigate to /preview', async () => {
    const scenarios = [
      {
        label: 'checkout_pending',
        denialQuota: { ...validQuota('none'), status: 'checkout_pending' },
        expectedTier: 'pro_unpaid' as const,
      },
      {
        label: 'expired',
        denialQuota: validQuota('expired'),
        expectedTier: 'pro_canceled' as const,
      },
      {
        label: 'none',
        denialQuota: validQuota('none'),
        expectedTier: 'free' as const,
      },
      {
        label: 'malformed_calendar_date',
        denialQuota: { ...validQuota('active'), period_end: '2026-02-30T12:00:00Z' },
        expectedTier: 'pro_unpaid' as const,
      },
    ];

    const origFetch = globalThis.fetch;
    const origSupabaseUrl = import.meta.env.VITE_SUPABASE_URL;
    vi.stubEnv('VITE_SUPABASE_URL', 'https://test.supabase.co');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-test');

    try {
      for (const sc of scenarios) {
        await clearWorkspace(scopeA);
        const intake = makeIntake('imperial');
        await saveConfirmedIntake(scopeA, intake);
        mockFetchCloudSnapshot.mockResolvedValue({
          profile: {
            active_plan_id: null,
            sync_version: 1,
            profile_data: { intake },
            updated_at: '2026-12-20T00:00:00.000Z',
          },
          plans: [],
        });
        mockRpc.mockImplementation(async (fn) => {
          if (fn === 'get_pro_quota_status') {
            return { data: { ...validQuota('active'), has_active_cloud_data: false }, error: null };
          }
          return { data: { status: 'ok', sync_version: 1 }, error: null };
        });

        const deferredResp = createDeferred<Response>();
        let sentKey: string | null = null;
        const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          sentKey = headers['Idempotency-Key'] ?? null;
          return deferredResp.promise;
        });
        globalThis.fetch = fetchSpy as typeof fetch;

        const view = renderPro();
        await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

        const btn = await view.findByRole('button', { name: /generate plan with ai/i });
        await act(async () => {
          btn.click();
        });
        await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
        expect(sentKey).toBeTruthy();

        mockRpc.mockImplementation(async (fn) => {
          if (fn === 'get_pro_quota_status') {
            return { data: sc.denialQuota, error: null };
          }
          return { data: { status: 'ok', sync_version: 1 }, error: null };
        });
        await act(async () => {
          await storeRef?.refreshProStatus();
        });
        await waitFor(() => expect(storeRef?.tierStatus).toBe(sc.expectedTier));

        await act(async () => {
          deferredResp.resolve(
            new Response(
              JSON.stringify({
                blueprint: makeSyntheticBlueprint(`Late-${sc.label}`),
                request_id: `req-${sc.label}`,
                schema_version: 1,
              }),
              { status: 200 }
            )
          );
        });
        await new Promise((r) => setTimeout(r, 30));

        expect(storeRef?.currentPath, sc.label).toBe('/pro');
        await closeWorkspaceDb();
        expect(await getPendingPreview(scopeA), sc.label).toBeUndefined();
        expect((await getInFlightGeneration(scopeA))?.idempotencyKey, sc.label).toBe(sentKey);
        view.unmount();
      }
    } finally {
      globalThis.fetch = origFetch;
      vi.stubEnv('VITE_SUPABASE_URL', origSupabaseUrl ?? '');
      vi.unstubAllEnvs();
    }
  });

  it('R2-01: late automatic replay after denial and reactivation does not publish stale preview or clobber recovery', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Replay-Retire');
    await setInFlightGeneration({
      scope: scopeA,
      idempotencyKey: 'idem-replay-retire',
      requestId: 'req-replay-retire',
      intake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    const origFetch = globalThis.fetch;
    const origSupabaseUrl = import.meta.env.VITE_SUPABASE_URL;
    vi.stubEnv('VITE_SUPABASE_URL', 'https://test.supabase.co');
    vi.stubEnv('VITE_SUPABASE_ANON_KEY', 'anon-test');

    try {
      const fetch1 = createDeferred<Response>();
      const fetch2 = createDeferred<Response>();
      const sentKeys: Array<string | null> = [];
      const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        sentKeys.push(headers['Idempotency-Key'] ?? null);
        return sentKeys.length === 1 ? fetch1.promise : fetch2.promise;
      });
      globalThis.fetch = fetchSpy as typeof fetch;

      mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
      mockRpc.mockImplementation(async (fn) => {
        if (fn === 'get_pro_quota_status') {
          return { data: validQuota('active'), error: null };
        }
        return { data: { status: 'ok', sync_version: 1 }, error: null };
      });

      const view = renderSettings();
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

      mockRpc.mockImplementationOnce(async () => ({
        data: { ...validQuota('none'), status: 'checkout_pending' },
        error: null,
      }));
      await act(async () => {
        await storeRef?.refreshProStatus();
      });
      await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_unpaid'));

      await act(async () => {
        await storeRef?.refreshProStatus();
      });
      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
      expect(sentKeys).toEqual(['idem-replay-retire', 'idem-replay-retire']);

      await act(async () => {
        fetch1.resolve(
          new Response(
            JSON.stringify({
              blueprint: makeSyntheticBlueprint('Obsolete-Op1'),
              request_id: 'req-op1',
              schema_version: 1,
            }),
            { status: 200 }
          )
        );
      });
      await new Promise((r) => setTimeout(r, 30));

      await closeWorkspaceDb();
      expect(await getPendingPreview(scopeA)).toBeUndefined();
      expect((await getInFlightGeneration(scopeA))?.idempotencyKey).toBe('idem-replay-retire');

      await act(async () => {
        fetch2.resolve(
          new Response(
            JSON.stringify({
              blueprint: makeSyntheticBlueprint('Recovered-Op2'),
              request_id: 'req-op2',
              schema_version: 1,
            }),
            { status: 200 }
          )
        );
      });
      await waitFor(async () => {
        expect((await getPendingPreview(scopeA))?.blueprint.programName).toBe('Recovered-Op2');
      });
      await closeWorkspaceDb();
      expect((await getPendingPreview(scopeA))?.blueprint.programName).toBe('Recovered-Op2');
      expect(await getInFlightGeneration(scopeA)).toBeUndefined();
      view.unmount();
    } finally {
      globalThis.fetch = origFetch;
      vi.stubEnv('VITE_SUPABASE_URL', origSupabaseUrl ?? '');
      vi.unstubAllEnvs();
    }
  });

  it('R2-02: mounted AppStoreProvider rejects impossible calendar dates in period_end and active_plan_activated_at', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Invalid-Cal');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: { ...validQuota('active'), period_end: '2026-02-30T12:00:00Z' }, error: null };
      }
      return { data: { status: 'ok', sync_version: 1 }, error: null };
    });

    renderSettings();
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_unpaid'));
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');
    expect(syncWriteCalls()).toHaveLength(0);

    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return {
          data: { ...validQuota('active'), active_plan_activated_at: '2026-04-31T12:00:00Z' },
          error: null,
        };
      }
      return { data: { status: 'ok', sync_version: 1 }, error: null };
    });
    await act(async () => {
      await storeRef?.refreshProStatus();
    });
    expect(storeRef?.tierStatus).toBe('pro_unpaid');
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');
  });
});
