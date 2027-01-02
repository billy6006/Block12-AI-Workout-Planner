import { act, render, waitFor } from '@testing-library/react';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import {
  clearWorkspace,
  closeWorkspaceDb,
  enqueueOutbox,
  listOutbox,
  saveAndActivatePlan,
  saveConfirmedIntake,
  type CloudPlanRow,
  type CloudProfileRow,
} from '../../services/localWorkspace.ts';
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
const mockReconcile = vi.fn<() => Promise<{ status: string; cached: boolean }>>();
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
            ? { access_token: `tok-${mockSessionUser.id}`, expires_at: Math.floor(Date.now() / 1000) + 3600, user: mockSessionUser }
            : null,
        },
        error: null,
      }),
      signOut: async () => {
        mockSessionUser = null;
        return { error: null };
      },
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

const { listPlansHook } = vi.hoisted(() => ({
  listPlansHook: {
    interceptNext: false,
    onCall: null as null | (() => void),
  },
}));

vi.mock('../../services/localWorkspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/localWorkspace.ts')>();
  return {
    ...actual,
    listPlans: async (scopeArg: Parameters<typeof actual.listPlans>[0]) => {
      if (listPlansHook.interceptNext) {
        listPlansHook.interceptNext = false;
        listPlansHook.onCall?.();
      }
      return actual.listPlans(scopeArg);
    },
  };
});

vi.mock('../../services/syncOutbox.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/syncOutbox.ts')>();
  return {
    ...actual,
    fetchCloudWorkspaceSnapshot: (uid: string) => mockFetchCloudSnapshot(uid),
  };
});

function setOnline(online: boolean) {
  Object.defineProperty(navigator, 'onLine', { value: online, configurable: true });
}

function makeQuota(status: string, hasActiveCloudData = true) {
  return {
    status,
    remaining_plans: status === 'active' ? 3 : 0,
    reserved_plans: 0,
    period_end: status === 'none' ? null : '2027-02-01T00:00:00.000Z',
    cancel_at_period_end: status === 'expired',
    has_active_cloud_data: hasActiveCloudData,
    active_plan_activated_at: hasActiveCloudData ? '2026-12-01T00:00:00.000Z' : null,
  };
}

function makeMatchingSnapshot(
  plan: ReturnType<typeof makeAccountPlan>,
  intake = makeIntake('imperial')
) {
  return {
    profile: {
      active_plan_id: plan.id,
      sync_version: 1,
      profile_data: { intake, intakeDraft: intake },
      updated_at: plan.updatedAt,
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

describe('Package E: Offline startup and reconnect recovery', () => {
  const uidA = 'u-pkg-e-a';
  const scopeA = `users/${uidA}` as const;
  const uidB = 'u-pkg-e-b';
  const scopeB = `users/${uidB}` as const;
  let storeRef: AppStoreContextValue | null = null;
  const origOnLine = navigator.onLine;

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

  beforeEach(async () => {
    storeRef = null;
    mockSessionUser = { id: uidA, email: 'pkge-a@example.com' };
    mockRpc.mockReset();
    listPlansHook.interceptNext = false;
    listPlansHook.onCall = null;
    mockFetchCloudSnapshot.mockReset();
    mockReconcile.mockReset();
    mockReconcile.mockResolvedValue({ status: 'active', cached: false });
    setOnline(false);
    await clearWorkspace(scopeA);
    await clearWorkspace(scopeB);
  });

  afterEach(async () => {
    setOnline(origOnLine);
    vi.restoreAllMocks();
  });

  it('reverifies entitlement once on online + visibilitychange burst after offline startup and resumes pending sync', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scopeA, intake);
    const plan = { ...makeAccountPlan('Offline-Plan', 'pro_ai'), syncVersion: 1 };
    await saveAndActivatePlan(scopeA, plan);
    await enqueueOutbox({
      scope: scopeA,
      opType: 'upsert_profile',
      payload: { profileData: { intake, intakeDraft: intake }, activePlanId: plan.id },
      status: 'pending',
      attempts: 0,
      nextRetryAt: null,
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    let quotaCalls = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaCalls += 1;
        return { data: makeQuota('active', true), error: null };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null };
    });

    const view = renderSettings();
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    expect(storeRef?.tierStatus).toBe('free');
    expect(quotaCalls).toBe(0);

    await act(async () => {
      setOnline(true);
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(quotaCalls).toBe(1);
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    expect(quotaCalls).toBe(1);
    view.unmount();
  });

  it('preserves pending outbox and blocks uploads when reconnect returns expired or checkout_pending', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scopeA, intake);
    const plan = makeAccountPlan('Lapsed-Offline', 'pro_ai');
    await saveAndActivatePlan(scopeA, plan);
    await enqueueOutbox({
      scope: scopeA,
      opType: 'upsert_profile',
      payload: { profileData: { intake }, activePlanId: plan.id },
      status: 'pending',
      attempts: 0,
      nextRetryAt: null,
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: makeQuota('checkout_pending', false), error: null };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null };
    });

    const view = renderSettings();
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await act(async () => {
      setOnline(true);
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_unpaid'));
    expect(mockRpc.mock.calls.filter(([fn]) => fn !== 'get_pro_quota_status')).toHaveLength(0);

    await closeWorkspaceDb();
    expect((await listOutbox(scopeA)).filter((r) => r.status === 'pending')).toHaveLength(1);
    view.unmount();
  });

  it('handles A -> B account switch during reconnect reverification cleanly without cross-account leakage', async () => {
    const intakeA = makeIntake('imperial');
    await saveConfirmedIntake(scopeA, intakeA);
    const planA = makeAccountPlan('Plan-A', 'pro_ai');
    await saveAndActivatePlan(scopeA, planA);

    const intakeB = makeIntake('metric');
    await saveConfirmedIntake(scopeB, intakeB);
    const planB = makeAccountPlan('Plan-B', 'pro_ai');
    await saveAndActivatePlan(scopeB, planB);

    let resolveQuotaA!: (val: { data: unknown; error: null }) => void;
    const quotaAGate = new Promise<{ data: unknown; error: null }>((res) => {
      resolveQuotaA = res;
    });
    let firstQuota = true;
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      uid === uidA ? makeMatchingSnapshot(planA, intakeA) : makeMatchingSnapshot(planB, intakeB)
    );
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        if (firstQuota) {
          firstQuota = false;
          return quotaAGate;
        }
        return { data: makeQuota('active', true), error: null };
      }
      return { data: { status: 'ok', sync_version: 1 }, error: null };
    });

    const view = renderSettings();
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await act(async () => {
      setOnline(true);
      window.dispatchEvent(new Event('online'));
    });

    await act(async () => {
      mockSessionUser = { id: uidB, email: 'pkge-b@example.com' };
      authStateListener?.('SIGNED_IN', { user: mockSessionUser });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    await act(async () => {
      resolveQuotaA({ data: makeQuota('expired', true), error: null });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    expect(storeRef?.tierStatus).toBe('pro_active');
    view.unmount();
  });

  it('R1 E1: malformed first verification allows a real later offline->online reconnect to reverify without looping', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scopeA, intake);
    const plan = makeAccountPlan('Malformed-First', 'pro_ai');
    await saveAndActivatePlan(scopeA, plan);

    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    let quotaCalls = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaCalls += 1;
        if (quotaCalls === 1) {
          return { data: { status: 'active' }, error: null };
        }
        return { data: makeQuota('active', true), error: null };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null };
    });

    const view = renderSettings();
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    expect(quotaCalls).toBe(0);

    await act(async () => {
      setOnline(true);
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_unpaid'));
    expect(quotaCalls).toBe(1);
    expect(mockRpc.mock.calls.filter(([fn]) => fn !== 'get_pro_quota_status')).toHaveLength(0);

    await act(async () => {
      setOnline(false);
      window.dispatchEvent(new Event('offline'));
      setOnline(true);
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(quotaCalls).toBe(2);
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    view.unmount();
  });

  it('R1 E1: genuine expired result does not re-trigger quota lookup on subsequent offline->online cycle', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scopeA, intake);
    const plan = makeAccountPlan('Genuine-Expired', 'pro_ai');
    await saveAndActivatePlan(scopeA, plan);

    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    let quotaCalls = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaCalls += 1;
        return { data: makeQuota('expired', true), error: null };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null };
    });

    const view = renderSettings();
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await act(async () => {
      setOnline(true);
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_canceled'));
    expect(quotaCalls).toBe(1);

    await act(async () => {
      setOnline(false);
      window.dispatchEvent(new Event('offline'));
      setOnline(true);
      window.dispatchEvent(new Event('online'));
    });
    expect(quotaCalls).toBe(1);
    expect(storeRef?.tierStatus).toBe('pro_canceled');
    view.unmount();
  });

  it('R1 E1: going offline during an in-flight verification allows recovery on the next online event', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scopeA, intake);
    const plan = makeAccountPlan('Offline-During-Verify', 'pro_ai');
    await saveAndActivatePlan(scopeA, plan);

    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    let resolveFirst!: (val: { data: unknown; error: null }) => void;
    const firstGate = new Promise<{ data: unknown; error: null }>((res) => {
      resolveFirst = res;
    });
    let quotaCalls = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaCalls += 1;
        if (quotaCalls === 1) return firstGate;
        return { data: makeQuota('active', true), error: null };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null };
    });

    const view = renderSettings();
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await act(async () => {
      setOnline(true);
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(quotaCalls).toBe(1));

    await act(async () => {
      setOnline(false);
      window.dispatchEvent(new Event('offline'));
      setOnline(true);
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(quotaCalls).toBe(2);

    await act(async () => {
      resolveFirst({ data: makeQuota('expired', true), error: null });
    });
    expect(storeRef?.tierStatus).toBe('pro_active');
    view.unmount();
  });

  it('R2-03 (1): interrupted verification settling offline with incomplete data still reverifies on next online', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scopeA, intake);
    const plan = makeAccountPlan('Offline-Settle-Malformed', 'pro_ai');
    await saveAndActivatePlan(scopeA, plan);

    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    let resolveFirst!: (val: { data: unknown; error: null }) => void;
    const firstGate = new Promise<{ data: unknown; error: null }>((res) => {
      resolveFirst = res;
    });
    let quotaCalls = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaCalls += 1;
        if (quotaCalls === 1) return firstGate;
        return { data: makeQuota('active', true), error: null };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null };
    });

    const view = renderSettings();
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await act(async () => {
      setOnline(true);
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(quotaCalls).toBe(1));

    await act(async () => {
      setOnline(false);
      window.dispatchEvent(new Event('offline'));
      resolveFirst({ data: { status: 'active' }, error: null });
    });
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_unpaid'));

    await act(async () => {
      setOnline(true);
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(quotaCalls).toBe(2);
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    view.unmount();
  });

  it('R2-03 (2): interrupted verification settling offline with rejected transport still reverifies on next online', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scopeA, intake);
    const plan = makeAccountPlan('Offline-Settle-Reject', 'pro_ai');
    await saveAndActivatePlan(scopeA, plan);

    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    let rejectFirst!: (err: Error) => void;
    const firstGate = new Promise<{ data: unknown; error: null }>((_res, rej) => {
      rejectFirst = rej;
    });
    let quotaCalls = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaCalls += 1;
        if (quotaCalls === 1) return firstGate;
        return { data: makeQuota('active', true), error: null };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null };
    });

    const view = renderSettings();
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await act(async () => {
      setOnline(true);
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(quotaCalls).toBe(1));

    await act(async () => {
      setOnline(false);
      window.dispatchEvent(new Event('offline'));
      rejectFirst(new Error('network down'));
    });
    await waitFor(() => expect(storeRef?.tierStatus).toBe('free'));

    await act(async () => {
      setOnline(true);
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(quotaCalls).toBe(2);
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    view.unmount();
  });

  it('R3-03: connectivity loss during final hydration blocks pro_active and sync_profile RPC (reconnect and explicit refresh)', async () => {
    for (const trigger of ['reconnect', 'explicit'] as const) {
      const uid = `u-r3-03-${trigger}`;
      const scope = `users/${uid}` as const;
      mockSessionUser = { id: uid, email: `${trigger}@example.com` };
      await clearWorkspace(scope);

      const intake = makeIntake('imperial');
      await saveConfirmedIntake(scope, intake);
      const plan = { ...makeAccountPlan(`R3-Offline-Hydrate-${trigger}`, 'pro_ai'), syncVersion: 1 };
      await saveAndActivatePlan(scope, plan);
      await enqueueOutbox({
        scope,
        opType: 'upsert_profile',
        payload: { profileData: { intake, intakeDraft: intake }, activePlanId: plan.id },
        status: 'pending',
        attempts: 0,
        nextRetryAt: null,
        createdAt: '2026-12-29T10:00:00.000Z',
      });

      mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
      let quotaCalls = 0;
      const syncCalls: string[] = [];
      mockRpc.mockImplementation(async (fn) => {
        if (fn === 'get_pro_quota_status') {
          quotaCalls += 1;
          return { data: makeQuota('active', true), error: null };
        }
        syncCalls.push(fn);
        return { data: { status: 'ok', sync_version: 2 }, error: null };
      });

      setOnline(false);
      const view = renderSettings();
      await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

      let markIntercepted!: () => void;
      const intercepted = new Promise<void>((res) => {
        markIntercepted = res;
      });
      listPlansHook.interceptNext = true;
      listPlansHook.onCall = () => {
        setOnline(false);
        window.dispatchEvent(new Event('offline'));
        markIntercepted();
      };

      await act(async () => {
        setOnline(true);
        if (trigger === 'reconnect') {
          window.dispatchEvent(new Event('online'));
          document.dispatchEvent(new Event('visibilitychange'));
          await intercepted;
        } else {
          await storeRef!.refreshProStatus();
          await intercepted;
        }
      });

      await waitFor(() => expect(quotaCalls).toBe(1));
      await waitFor(() => expect(navigator.onLine).toBe(false));
      expect(storeRef?.tierStatus).not.toBe('pro_active');
      expect(syncCalls).toHaveLength(0);

      await closeWorkspaceDb();
      expect((await listOutbox(scope)).filter((r) => r.status === 'pending')).toHaveLength(1);

      await act(async () => {
        setOnline(true);
        window.dispatchEvent(new Event('online'));
        document.dispatchEvent(new Event('visibilitychange'));
      });

      await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
      expect(quotaCalls).toBe(2);
      await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
      expect(syncCalls.filter((c) => c === 'sync_profile')).toHaveLength(1);
      view.unmount();
    }
  });
});
