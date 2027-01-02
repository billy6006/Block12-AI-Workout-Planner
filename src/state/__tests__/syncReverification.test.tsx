import { act, render, waitFor } from '@testing-library/react';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import * as localWorkspace from '../../services/localWorkspace.ts';
import {
  clearWorkspace,
  closeWorkspaceDb,
  deleteOutboxEntry,
  enqueueOutbox,
  getProfile,
  listOutbox,
  listPlans,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveProgramStartDate,
  updateOutboxEntry,
  updateSyncedVersions,
  type CloudPlanRow,
  type CloudProfileRow,
} from '../../services/localWorkspace.ts';
import { CloudSnapshotError, enqueueProfileSync } from '../../services/syncOutbox.ts';
import { makeAccountPlan, makeCloudSnapshot, makeIntake } from '../../test/workoutFixtures.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';

let mockSessionUser: { id: string; email: string } | null = null;
const defaultQuota = () => ({
  status: 'active' as const,
  remaining_plans: 3,
  reserved_plans: 0,
  period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  cancel_at_period_end: false,
  has_active_cloud_data: true,
  active_plan_activated_at: new Date().toISOString(),
});
const mockFetchCloudSnapshot = vi.fn<
  (uid: string) => Promise<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>
>();
const mockRpc = vi.fn<
  (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message?: string; status?: number } | null; status?: number }>
>();
const mockGetSession = vi.fn<
  () => Promise<{
    data: { session: { access_token: string; user: { id: string; email: string } } | null };
    error: { message?: string } | null;
  }>
>();
const mockReconcile = vi.fn(async () => ({ status: 'active' as const, cached: false }));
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
      getSession: () => mockGetSession(),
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

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('B12-03B-R2-B: Same-account cloud reverification reliability', () => {
  const uidA = 'u-r2b-a';
  const scopeA = `users/${uidA}` as const;
  const uidB = 'u-r2b-b';
  const scopeB = `users/${uidB}` as const;
  let storeRef: AppStoreContextValue | null = null;
  let onlineState = true;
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

  function renderApp(initialPath = '/settings') {
    window.history.pushState({}, '', initialPath);
    return render(
      <AppStoreProvider>
        <StoreSpy />
        <App />
      </AppStoreProvider>
    );
  }

  function setOnline(next: boolean) {
    onlineState = next;
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => onlineState,
    });
  }

  function emitSignIn(user: { id: string; email: string }) {
    mockSessionUser = user;
    authStateListener?.('SIGNED_IN', { user });
  }

  function emitSignOut() {
    mockSessionUser = null;
    authStateListener?.('SIGNED_OUT', null);
  }

  function makeMatchingSnapshot(
    plan: ReturnType<typeof makeAccountPlan>,
    intake = makeIntake('imperial'),
    programStartDate?: string,
    syncVersion = 1
  ) {
    return {
      profile: {
        active_plan_id: plan.id,
        sync_version: syncVersion,
        profile_data: {
          intake,
          ...(programStartDate !== undefined ? { programStartDate } : {}),
        },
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

  async function seedAccount(targetScope: `users/${string}`, name: string) {
    const intake = makeIntake('imperial');
    const profile = await saveConfirmedIntake(targetScope, intake);
    const plan = { ...makeAccountPlan(name, 'pro_ai'), syncVersion: 1 };
    await saveAndActivatePlan(targetScope, plan);
    return { plan, profile: { ...profile, activePlanId: plan.id }, intake };
  }

  beforeEach(async () => {
    unhandled.length = 0;
    nodeProc.on('unhandledRejection', onUnhandled);
    setOnline(true);
    mockSessionUser = { id: uidA, email: 'a@example.com' };
    mockFetchCloudSnapshot.mockReset();
    mockRpc.mockReset();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    mockGetSession.mockReset();
    mockGetSession.mockImplementation(async () => ({
      data: {
        session: mockSessionUser
          ? { access_token: `tok-${mockSessionUser.id}`, user: mockSessionUser }
          : null,
      },
      error: null,
    }));
    mockReconcile.mockReset();
    mockReconcile.mockResolvedValue({ status: 'active', cached: false });
    mockSignOut.mockReset();
    mockSignOut.mockImplementation(async () => {
      mockSessionUser = null;
      return { error: null };
    });
    authStateListener = null;
    storeRef = null;
    await clearWorkspace(scopeA);
    await clearWorkspace(scopeB);
  });

  afterEach(async () => {
    try {
      setOnline(true);
      await new Promise((r) => setTimeout(r, 15));
      expect(unhandled).toHaveLength(0);
    } finally {
      nodeProc.off('unhandledRejection', onUnhandled);
      vi.restoreAllMocks();
    }
  });

  it('R2-B-01 (1, 6, 7, 8, 9, 15, 16): suspends writes during delayed getSession, preserves edits, and detects conflict', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Matched A');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const sessionEntered = createDeferred<void>();
    const sessionGate = createDeferred<{
      data: { session: { access_token: string; user: { id: string; email: string } } | null };
      error: { message?: string } | null;
    }>();
    mockGetSession.mockImplementationOnce(() => {
      sessionEntered.resolve();
      return sessionGate.promise;
    });
    mockFetchCloudSnapshot.mockResolvedValue(makeCloudSnapshot('Remote Different'));

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await sessionEntered.promise;

    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-29');
      await storeRef!.updateProgramStartDate('2026-12-30');
      await storeRef!.syncNow();
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(syncWriteCalls()).toHaveLength(0);
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');

    await act(async () => {
      sessionGate.resolve({
        data: { session: { access_token: `tok-${uidA}`, user: mockSessionUser! } },
        error: null,
      });
      await refreshPromise;
    });

    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));
    expect(syncWriteCalls()).toHaveLength(0);

    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-30');
    expect((await listPlans(scopeA))[0]?.programName).toBe('Matched A');
  });

  it('R2-B-02 (2): suspends writes during delayed get_pro_quota_status', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Matched Quota');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    mockFetchCloudSnapshot.mockResolvedValue(makeCloudSnapshot('Remote Quota Conflict'));

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await quotaEntered.promise;

    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-29');
      await storeRef!.syncNow();
    });

    expect(syncWriteCalls()).toHaveLength(0);
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');

    await act(async () => {
      quotaGate.resolve({ data: defaultQuota(), error: null, status: 200 });
      await refreshPromise;
    });

    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));
    expect(syncWriteCalls()).toHaveLength(0);
  });

  it('R2-B-03 (3): suspends writes during delayed fetchCloudWorkspaceSnapshot and keeps edit on conflict', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Matched Snap');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const snapEntered = createDeferred<void>();
    const snapGate = createDeferred<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>();
    mockFetchCloudSnapshot.mockImplementationOnce(() => {
      snapEntered.resolve();
      return snapGate.promise;
    });

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await snapEntered.promise;

    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-29');
      await storeRef!.syncNow();
    });

    expect(syncWriteCalls()).toHaveLength(0);
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');

    await act(async () => {
      snapGate.resolve(makeCloudSnapshot('Remote Snap Conflict'));
      await refreshPromise;
    });

    expect(syncWriteCalls()).toHaveLength(0);
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');

    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-29');
    expect((await listPlans(scopeA))[0]?.programName).toBe('Matched Snap');
  });

  it('R2-B-04 (4): sync-before-sign-out obeys reverification suspension', async () => {
    const { plan, profile, intake } = await seedAccount(scopeA, 'Matched SignOut');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const snapEntered = createDeferred<void>();
    const snapGate = createDeferred<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>();
    mockFetchCloudSnapshot.mockImplementationOnce(() => {
      snapEntered.resolve();
      return snapGate.promise;
    });

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await snapEntered.promise;

    const entryId = await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });

    // Non-forced sign-out respects pending count without dispatching remote write
    let blockedOut!: { signedOut: boolean; pendingCount?: number };
    await act(async () => {
      blockedOut = await storeRef!.handleSignOut({ syncFirst: true });
    });
    expect(blockedOut).toEqual({ signedOut: false, pendingCount: 1 });
    expect(syncWriteCalls()).toHaveLength(0);

    // Forced sign-out signs out locally without dispatching remote write
    let forcedOut!: { signedOut: boolean; pendingCount?: number };
    await act(async () => {
      forcedOut = await storeRef!.handleSignOut({ syncFirst: true, force: true });
    });
    expect(forcedOut).toEqual({ signedOut: true });
    expect(syncWriteCalls()).toHaveLength(0);

    await act(async () => {
      snapGate.resolve(makeCloudSnapshot('Remote Later'));
      await refreshPromise;
    });

    await closeWorkspaceDb();
    expect((await listOutbox(scopeA)).map((r) => r.id)).toEqual([entryId]);
  });

  it('R2-B-05 (14, 15, 22): version-aware two-entry flush preserves ack during reverification and resumes at version 2 without duplicate replay', async () => {
    const { plan, profile, intake } = await seedAccount(scopeA, 'Matched Flush');
    await updateSyncedVersions(scopeA, {
      profileSyncVersion: 1,
      planId: plan.id,
      planSyncVersion: 1,
    });
    const baseSnapshot = makeMatchingSnapshot(plan, intake);
    mockFetchCloudSnapshot.mockResolvedValue(baseSnapshot);

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const p1 = await saveProgramStartDate(scopeA, '2026-12-29');
    await enqueueProfileSync(uidA, p1);
    const p2 = await saveProgramStartDate(scopeA, '2026-12-30');
    const id2 = await enqueueProfileSync(uidA, p2);
    expect(profile.activePlanId).toBe(plan.id);

    let serverVersion = 1;
    let currentCloudSnapshot = baseSnapshot;
    const rpcEntered = createDeferred<void>();
    const firstRpcGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const dispatched: Array<{ date: unknown; expectedVersion: unknown }> = [];

    mockFetchCloudSnapshot.mockImplementation(async () => currentCloudSnapshot);
    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      const date = ((args?.p_profile_data ?? {}) as Record<string, unknown>).programStartDate;
      const expectedVersion = args?.p_expected_sync_version;
      dispatched.push({ date, expectedVersion });
      if (expectedVersion !== serverVersion) {
        return {
          data: { status: 'stale_version', server_sync_version: serverVersion },
          error: null,
          status: 200,
        };
      }
      serverVersion += 1;
      const nextVersion = serverVersion;
      currentCloudSnapshot = makeMatchingSnapshot(
        plan,
        intake,
        typeof date === 'string' ? date : undefined,
        nextVersion
      );
      if (dispatched.length === 1) {
        rpcEntered.resolve();
        return firstRpcGate.promise;
      }
      return { data: { status: 'ok', sync_version: nextVersion }, error: null, status: 200 };
    });

    let syncPromise!: Promise<unknown>;
    act(() => {
      syncPromise = storeRef!.syncNow();
    });
    await rpcEntered.promise;
    expect(dispatched).toEqual([{ date: '2026-12-29', expectedVersion: 1 }]);

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await quotaEntered.promise;

    await act(async () => {
      firstRpcGate.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
      await syncPromise;
    });
    expect(dispatched).toEqual([{ date: '2026-12-29', expectedVersion: 1 }]);

    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.syncVersion).toBe(2);
    expect((await listOutbox(scopeA)).map((r) => r.id)).toEqual([id2]);

    await act(async () => {
      quotaGate.resolve({ data: defaultQuota(), error: null, status: 200 });
      await refreshPromise;
    });

    await waitFor(() =>
      expect(dispatched).toEqual([
        { date: '2026-12-29', expectedVersion: 1 },
        { date: '2026-12-30', expectedVersion: 2 },
      ])
    );
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    expect(storeRef?.profile?.programStartDate).toBe('2026-12-30');

    await closeWorkspaceDb();
    expect(await listOutbox(scopeA)).toHaveLength(0);
    expect((await getProfile(scopeA))?.syncVersion).toBe(3);
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-30');
  });

  it('overlapping refreshes (12, 13, 14, 17, 18, 19, 20, 21, 22): only latest valid refresh grants write permission', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Matched Overlap');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    // 12 & 13: older successful refresh cannot clear newer conflict
    const oldEntered = createDeferred<void>();
    const oldGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    let quotaCount = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaCount += 1;
        if (quotaCount === 1) {
          oldEntered.resolve();
          return oldGate.promise;
        }
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    let oldRefresh!: Promise<unknown>;
    act(() => {
      oldRefresh = storeRef!.refreshProStatus();
    });
    await oldEntered.promise;

    mockFetchCloudSnapshot.mockResolvedValue(makeCloudSnapshot('Newer Conflict'));
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

    // Old refresh resolves with matching snapshot -> must NOT overwrite newer conflict
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));
    await act(async () => {
      oldGate.resolve({ data: defaultQuota(), error: null, status: 200 });
      await oldRefresh;
    });
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

    // 17: partial snapshot during conflict preserves conflict_local_cloud
    mockFetchCloudSnapshot.mockRejectedValueOnce(new CloudSnapshotError('partial', 'incomplete'));
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

    // 18 & 19 & 20 & 21: failed session/quota/offline never authorize writes
    await act(async () => {
      setOnline(false);
      await storeRef!.refreshProStatus();
      await storeRef!.syncNow();
    });
    expect(syncWriteCalls()).toHaveLength(0);
    setOnline(true);

    // 14 & 22: older failed refresh resolving after newer success cannot break backed_up
    const failOldEntered = createDeferred<void>();
    const failOldGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    let failCount = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        failCount += 1;
        if (failCount === 1) {
          failOldEntered.resolve();
          return failOldGate.promise;
        }
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    let oldFail!: Promise<unknown>;
    act(() => {
      oldFail = storeRef!.refreshProStatus();
    });
    await failOldEntered.promise;

    // Resolve conflict cleanly with matching snapshot via restore while oldFail is held:
    // restore must NOT bypass unresolved oldFail quota check (R2-B-06)
    const prof = await getProfile(scopeA);
    mockFetchCloudSnapshot.mockResolvedValue({
      profile: {
        active_plan_id: plan.id,
        sync_version: 1,
        profile_data: { intake: prof?.intake },
        updated_at: '2026-12-20T00:00:00.000Z',
      },
      plans: makeMatchingSnapshot(plan, intake).plans,
    });
    await act(async () => {
      const prompt = await storeRef!.restoreFromCloud();
      if (prompt.status === 'needs_confirmation') {
        await storeRef!.restoreFromCloud({ confirmationToken: prompt.confirmationToken });
      }
    });
    expect(storeRef?.syncBadgeState).toBe('local_only');

    await act(async () => {
      failOldGate.resolve({ data: null, error: { message: 'boom', status: 500 }, status: 500 });
      await oldFail;
    });
    expect(storeRef?.syncBadgeState).toBe('local_only');
  });

  it('account transitions and controls (23, 24, 25, 26, 27, 28, 29): A->B->A, sign-out, TOKEN_REFRESHED, dead_letter preserved', async () => {
    const { plan: planA, intake: intakeA } = await seedAccount(scopeA, 'Plan A');
    const { plan: planB, intake: intakeB } = await seedAccount(scopeB, 'Plan B');
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      makeMatchingSnapshot(uid === uidB ? planB : planA, uid === uidB ? intakeB : intakeA)
    );

    // 29: pre-existing dead-letter entry preserved through verification
    const dlId = await enqueueOutbox({
      scope: scopeA,
      opType: 'upsert_profile',
      payload: { profileData: { programStartDate: '2026-12-01' } },
      status: 'dead_letter',
      attempts: 3,
      nextRetryAt: null,
      lastErrorCode: 'http_422',
      createdAt: '2026-12-01T00:00:00.000Z',
    });

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('sync_failed'));

    // 23 & 24: A -> B -> A
    await act(async () => {
      emitSignIn({ id: uidB, email: 'b@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    // 27: same-account TOKEN_REFRESHED preserves backed_up
    act(() => {
      authStateListener?.('TOKEN_REFRESHED', { user: mockSessionUser! });
    });
    expect(storeRef?.syncBadgeState).toBe('backed_up');

    await act(async () => {
      emitSignIn({ id: uidA, email: 'a@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidA));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('sync_failed'));

    // 25: sign-out clears UI without losing dead-letter row
    await act(async () => {
      emitSignOut();
    });
    await waitFor(() => expect(storeRef?.userId).toBeNull());

    await closeWorkspaceDb();
    const rows = await listOutbox(scopeA);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: dlId, status: 'dead_letter', lastErrorCode: 'http_422' });
  });

  it('R2-B-06 (1): equivalent manual restore during held quota does not grant upload permission', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Matched Restore Eq');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await quotaEntered.promise;

    await act(async () => {
      const res = await storeRef!.restoreFromCloud();
      expect(res).toEqual({ status: 'restored' });
      await storeRef!.updateProgramStartDate('2026-12-29');
      await storeRef!.syncNow();
    });

    expect(syncWriteCalls()).toHaveLength(0);
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');

    await act(async () => {
      quotaGate.resolve({
        data: { ...defaultQuota(), status: 'expired' as const },
        error: null,
        status: 200,
      });
      await refreshPromise;
    });

    expect(storeRef?.tierStatus).toBe('pro_canceled');
    expect(storeRef?.syncBadgeState).toBe('paused_pro_lapsed');
    expect(syncWriteCalls()).toHaveLength(0);

    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-29');
  });

  it('R2-B-06 (2): confirmed different-plan restore during held quota does not grant upload permission', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Local Before Diff Restore');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    mockFetchCloudSnapshot.mockResolvedValue(makeCloudSnapshot('Different Cloud Plan'));

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await quotaEntered.promise;

    await act(async () => {
      const prompt = await storeRef!.restoreFromCloud();
      expect(prompt.status).toBe('needs_confirmation');
      if (prompt.status === 'needs_confirmation') {
        const confirmed = await storeRef!.restoreFromCloud({
          confirmationToken: prompt.confirmationToken,
        });
        expect(confirmed).toEqual({ status: 'restored' });
      }
      await storeRef!.updateProgramStartDate('2026-12-29');
      await storeRef!.syncNow();
    });

    expect(syncWriteCalls()).toHaveLength(0);
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');

    await act(async () => {
      quotaGate.resolve({
        data: { ...defaultQuota(), status: 'expired' as const },
        error: null,
        status: 200,
      });
      await refreshPromise;
    });

    expect(storeRef?.tierStatus).toBe('pro_canceled');
    expect(storeRef?.syncBadgeState).toBe('paused_pro_lapsed');
    expect(syncWriteCalls()).toHaveLength(0);

    await closeWorkspaceDb();
    expect((await listPlans(scopeA)).map((p) => p.programName)).toEqual(['Different Cloud Plan']);
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-29');
  });

  it('R2-B-06 (3, 4): restore started before reverification handles both completion orders without granting upload permission', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Order Plan A');
    const matching = makeMatchingSnapshot(plan, intake);
    mockFetchCloudSnapshot.mockResolvedValue(matching);

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const snapEntered = createDeferred<void>();
    const snapGate = createDeferred<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>();
    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();

    mockFetchCloudSnapshot.mockImplementationOnce(() => {
      snapEntered.resolve();
      return snapGate.promise;
    });
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    let restorePromise!: Promise<Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>>;
    act(() => {
      restorePromise = storeRef!.restoreFromCloud();
    });
    await snapEntered.promise;

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await quotaEntered.promise;

    await act(async () => {
      snapGate.resolve(matching);
      const res = await restorePromise;
      expect(res).toEqual({ status: 'restored' });
      await storeRef!.updateProgramStartDate('2026-12-29');
      await storeRef!.syncNow();
    });

    expect(syncWriteCalls()).toHaveLength(0);
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');

    await act(async () => {
      quotaGate.resolve({
        data: { ...defaultQuota(), status: 'expired' as const },
        error: null,
        status: 200,
      });
      await refreshPromise;
    });
    expect(storeRef?.tierStatus).toBe('pro_canceled');
    expect(storeRef?.syncBadgeState).toBe('paused_pro_lapsed');
    expect(syncWriteCalls()).toHaveLength(0);

    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    mockFetchCloudSnapshot.mockResolvedValue(
      makeMatchingSnapshot(plan, intake, '2026-12-29')
    );
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    expect(storeRef?.syncBadgeState).toBe('backed_up');

    const origGetProfile = localWorkspace.getProfile;
    const hydrateEntered = createDeferred<void>();
    const hydrateGate = createDeferred<void>();
    let hooked = false;
    const getProfileSpy = vi.spyOn(localWorkspace, 'getProfile').mockImplementation(async (sc) => {
      const result = await origGetProfile(sc);
      if (!hooked && sc === scopeA) {
        hooked = true;
        hydrateEntered.resolve();
        await hydrateGate.promise;
      }
      return result;
    });

    try {
      let restoreOrderB!: Promise<Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>>;
      act(() => {
        restoreOrderB = storeRef!.restoreFromCloud();
      });
      await hydrateEntered.promise;

      mockRpc.mockImplementation(async (fn) => {
        if (fn === 'get_pro_quota_status') {
          return {
            data: { ...defaultQuota(), status: 'expired' as const },
            error: null,
            status: 200,
          };
        }
        return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
      });
      await act(async () => {
        await storeRef!.refreshProStatus();
      });
      expect(storeRef?.tierStatus).toBe('pro_canceled');
      expect(storeRef?.syncBadgeState).toBe('paused_pro_lapsed');

      await act(async () => {
        hydrateGate.resolve();
        const res = await restoreOrderB;
        expect(res).toEqual({ status: 'restored' });
      });

      expect(storeRef?.tierStatus).toBe('pro_canceled');
      expect(storeRef?.syncBadgeState).toBe('paused_pro_lapsed');
      await act(async () => {
        await storeRef!.updateProgramStartDate('2026-12-30');
        await storeRef!.syncNow();
      });
      expect(syncWriteCalls()).toHaveLength(0);
    } finally {
      getProfileSpy.mockRestore();
    }
  });

  it('R2-B-06 (5): successful verified recovery after restore enables legitimate subsequent upload', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Recover After Restore');
    const matching = makeMatchingSnapshot(plan, intake);
    mockFetchCloudSnapshot.mockResolvedValue(matching);

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await quotaEntered.promise;

    await act(async () => {
      const res = await storeRef!.restoreFromCloud();
      expect(res).toEqual({ status: 'restored' });
    });
    expect(syncWriteCalls()).toHaveLength(0);
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');

    await act(async () => {
      quotaGate.resolve({ data: defaultQuota(), error: null, status: 200 });
      await refreshPromise;
    });
    expect(storeRef?.syncBadgeState).toBe('backed_up');

    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-30');
    });
    await waitFor(() => expect(syncWriteCalls()).toHaveLength(1));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
  });

  it('R2-B-07 (6, 11): known conflict plus pending entry queued during reverification still compares cloud and stays blocked', async () => {
    const { profile } = await seedAccount(scopeA, 'Local Conflict A');
    mockFetchCloudSnapshot.mockResolvedValue(makeCloudSnapshot('Remote Conflict A'));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    mockFetchCloudSnapshot.mockClear();
    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await quotaEntered.promise;

    const pendingId = await enqueueProfileSync(uidA, {
      ...profile,
      programStartDate: '2026-12-29',
    });

    await act(async () => {
      quotaGate.resolve({ data: defaultQuota(), error: null, status: 200 });
      await refreshPromise;
    });

    expect(mockFetchCloudSnapshot).toHaveBeenCalledTimes(1);
    expect(syncWriteCalls()).toHaveLength(0);
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

    await closeWorkspaceDb();
    expect((await listOutbox(scopeA)).map((r) => r.id)).toEqual([pendingId]);
  });

  it('R2-B-07 (7, 11): previously matching workspace plus newly pending entry during reverification compares differing cloud plan', async () => {
    const { plan, profile, intake } = await seedAccount(scopeA, 'Matched Initially');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    mockFetchCloudSnapshot.mockClear();
    mockFetchCloudSnapshot.mockResolvedValue(makeCloudSnapshot('Remote Diverged'));
    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await quotaEntered.promise;

    const pendingId = await enqueueProfileSync(uidA, {
      ...profile,
      programStartDate: '2026-12-29',
    });

    await act(async () => {
      quotaGate.resolve({ data: defaultQuota(), error: null, status: 200 });
      await refreshPromise;
    });

    expect(mockFetchCloudSnapshot).toHaveBeenCalledTimes(1);
    expect(syncWriteCalls()).toHaveLength(0);
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

    await closeWorkspaceDb();
    expect((await listOutbox(scopeA)).map((r) => r.id)).toEqual([pendingId]);
  });

  it('R2-B-07 (8): known conflict plus dead-letter entry during reverification blocks subsequent edit', async () => {
    await seedAccount(scopeA, 'Local Conflict DL');
    mockFetchCloudSnapshot.mockResolvedValue(makeCloudSnapshot('Remote Conflict DL'));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    mockFetchCloudSnapshot.mockClear();
    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await quotaEntered.promise;

    const dlId = await enqueueOutbox({
      scope: scopeA,
      opType: 'upsert_profile',
      payload: { profileData: { programStartDate: '2026-12-01' } },
      status: 'dead_letter',
      attempts: 3,
      nextRetryAt: null,
      lastErrorCode: 'http_422',
      createdAt: '2026-12-01T00:00:00.000Z',
    });

    await act(async () => {
      quotaGate.resolve({ data: defaultQuota(), error: null, status: 200 });
      await refreshPromise;
    });

    expect(mockFetchCloudSnapshot).toHaveBeenCalledTimes(1);
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-30');
      await storeRef!.syncNow();
    });

    expect(syncWriteCalls()).toHaveLength(0);
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

    await closeWorkspaceDb();
    expect((await listOutbox(scopeA)).map((r) => r.id)).toEqual([dlId]);
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-30');
  });

  it('R2-B-07 (9, 11, 12): delayed real enqueueProfileSync continuation forces cloud comparison for differing and matching plans', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Local Delayed Enqueue');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const origEnqueue = localWorkspace.enqueueOutbox;
    const enqueueEntered = createDeferred<void>();
    const enqueueGate = createDeferred<void>();
    let hooked = false;
    const enqueueSpy = vi.spyOn(localWorkspace, 'enqueueOutbox').mockImplementation(async (entry) => {
      if (!hooked && entry.scope === scopeA) {
        hooked = true;
        enqueueEntered.resolve();
        await enqueueGate.promise;
      }
      return origEnqueue(entry);
    });

    try {
      const quotaEntered = createDeferred<void>();
      const quotaGate = createDeferred<{
        data: unknown;
        error: { message?: string; status?: number } | null;
        status?: number;
      }>();
      mockRpc.mockImplementation(async (fn) => {
        if (fn === 'get_pro_quota_status') {
          quotaEntered.resolve();
          return quotaGate.promise;
        }
        return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
      });

      let editPromise!: Promise<void>;
      act(() => {
        editPromise = storeRef!.updateProgramStartDate('2026-12-29');
      });
      await enqueueEntered.promise;

      mockFetchCloudSnapshot.mockClear();
      mockFetchCloudSnapshot.mockResolvedValue(makeCloudSnapshot('Remote D'));
      let refreshPromise!: Promise<unknown>;
      act(() => {
        refreshPromise = storeRef!.refreshProStatus();
      });
      await quotaEntered.promise;

      await act(async () => {
        enqueueGate.resolve();
        await editPromise;
      });
      expect(syncWriteCalls()).toHaveLength(0);

      await act(async () => {
        quotaGate.resolve({ data: defaultQuota(), error: null, status: 200 });
        await refreshPromise;
      });

      expect(mockFetchCloudSnapshot).toHaveBeenCalledTimes(1);
      expect(syncWriteCalls()).toHaveLength(0);
      expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

      await closeWorkspaceDb();
      expect((await listOutbox(scopeA)).filter((r) => r.status === 'pending')).toHaveLength(1);
      expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-29');
    } finally {
      enqueueSpy.mockRestore();
    }

    // Matching-plan counterpart (12): after clearing conflict via matching restore,
    // a delayed enqueue during reverification reads the snapshot and uploads cleanly
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake, '2026-12-29'));
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    await act(async () => {
      const prompt = await storeRef!.restoreFromCloud();
      if (prompt.status === 'needs_confirmation') {
        await storeRef!.restoreFromCloud({ confirmationToken: prompt.confirmationToken });
      }
      await storeRef!.refreshProStatus();
    });
    expect(storeRef?.syncBadgeState).toBe('backed_up');

    const enqueueEntered2 = createDeferred<void>();
    const enqueueGate2 = createDeferred<void>();
    let hooked2 = false;
    const enqueueSpy2 = vi.spyOn(localWorkspace, 'enqueueOutbox').mockImplementation(async (entry) => {
      if (!hooked2 && entry.scope === scopeA) {
        hooked2 = true;
        enqueueEntered2.resolve();
        await enqueueGate2.promise;
      }
      return origEnqueue(entry);
    });
    try {
      const quotaEntered2 = createDeferred<void>();
      const quotaGate2 = createDeferred<{
        data: unknown;
        error: { message?: string; status?: number } | null;
        status?: number;
      }>();
      mockRpc.mockImplementation(async (fn) => {
        if (fn === 'get_pro_quota_status') {
          quotaEntered2.resolve();
          return quotaGate2.promise;
        }
        return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
      });
      mockFetchCloudSnapshot.mockClear();

      let editPromise2!: Promise<void>;
      act(() => {
        editPromise2 = storeRef!.updateProgramStartDate('2026-12-30');
      });
      await enqueueEntered2.promise;

      let refreshPromise2!: Promise<unknown>;
      act(() => {
        refreshPromise2 = storeRef!.refreshProStatus();
      });
      await quotaEntered2.promise;

      await act(async () => {
        enqueueGate2.resolve();
        await editPromise2;
      });
      expect(syncWriteCalls()).toHaveLength(0);

      await act(async () => {
        quotaGate2.resolve({ data: defaultQuota(), error: null, status: 200 });
        await refreshPromise2;
      });
      expect(mockFetchCloudSnapshot).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
      await waitFor(() => expect(syncWriteCalls()).toHaveLength(1));
    } finally {
      enqueueSpy2.mockRestore();
    }
  });

  it('R2-B-07 (10, 12, 13): pre-existing pending work compares cloud and fails closed on snapshot failure', async () => {
    const { plan, profile, intake } = await seedAccount(scopeA, 'PreExisting Pending');
    await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    expect(syncWriteCalls()).toHaveLength(1);

    mockRpc.mockClear();
    mockFetchCloudSnapshot.mockClear();
    await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-30' });
    mockFetchCloudSnapshot.mockRejectedValueOnce(new CloudSnapshotError('network', 'offline'));

    await act(async () => {
      await storeRef!.refreshProStatus();
      await storeRef!.syncNow();
    });

    expect(mockFetchCloudSnapshot).toHaveBeenCalledTimes(1);
    expect(syncWriteCalls()).toHaveLength(0);
    expect(storeRef?.syncBadgeState).toBe('pending_sync');

    await closeWorkspaceDb();
    expect((await listOutbox(scopeA)).filter((r) => r.status === 'pending')).toHaveLength(1);
  });

  it('R2-B-08 (16, 17, 18, 19): changed payload, deleted entry, account switch, and sign-out protect ack writes', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Ack Guard A');
    const { plan: planB, intake: intakeB } = await seedAccount(scopeB, 'Ack Guard B');
    await updateSyncedVersions(scopeA, {
      profileSyncVersion: 1,
      planId: plan.id,
      planSyncVersion: 1,
    });
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      makeMatchingSnapshot(uid === uidB ? planB : plan, uid === uidB ? intakeB : intake)
    );

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const p1 = await saveProgramStartDate(scopeA, '2026-12-29');
    const changedId = await enqueueProfileSync(uidA, p1);
    const rpcEntered = createDeferred<void>();
    const rpcGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();

    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      rpcEntered.resolve();
      return rpcGate.promise;
    });

    let syncPromise!: Promise<unknown>;
    act(() => {
      syncPromise = storeRef!.syncNow();
    });
    await rpcEntered.promise;

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await quotaEntered.promise;

    const existingRows = await listOutbox(scopeA);
    const modified = {
      ...existingRows[0],
      payload: {
        ...existingRows[0].payload,
        profileData: {
          ...((existingRows[0].payload.profileData ?? {}) as Record<string, unknown>),
          programStartDate: '2027-01-10',
        },
      },
    };
    await updateOutboxEntry(modified);

    await act(async () => {
      rpcGate.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
      await syncPromise;
    });
    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.syncVersion).toBe(1);
    expect((await listOutbox(scopeA)).some((r) => r.id === changedId)).toBe(true);

    await deleteOutboxEntry(changedId);
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      makeMatchingSnapshot(
        uid === uidB ? planB : plan,
        uid === uidB ? intakeB : intake,
        uid === uidA ? '2026-12-29' : undefined
      )
    );
    await act(async () => {
      quotaGate.resolve({ data: defaultQuota(), error: null, status: 200 });
      await refreshPromise;
    });
    const delId = await enqueueProfileSync(uidA, p1);
    const delRpcEntered = createDeferred<void>();
    const delRpcGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const delQuotaEntered = createDeferred<void>();
    const delQuotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        delQuotaEntered.resolve();
        return delQuotaGate.promise;
      }
      delRpcEntered.resolve();
      return delRpcGate.promise;
    });

    let delSync!: Promise<unknown>;
    act(() => {
      delSync = storeRef!.syncNow();
    });
    await delRpcEntered.promise;
    let delRefresh!: Promise<unknown>;
    act(() => {
      delRefresh = storeRef!.refreshProStatus();
    });
    await delQuotaEntered.promise;
    await deleteOutboxEntry(delId);

    await act(async () => {
      delRpcGate.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
      await delSync;
      delQuotaGate.resolve({ data: defaultQuota(), error: null, status: 200 });
      await delRefresh;
    });
    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.syncVersion).toBe(1);
    expect(await listOutbox(scopeA)).toHaveLength(0);

    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      makeMatchingSnapshot(
        uid === uidB ? planB : plan,
        uid === uidB ? intakeB : intake,
        uid === uidA ? '2026-12-29' : undefined
      )
    );
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const swId = await enqueueProfileSync(uidA, p1);
    const swRpcEntered = createDeferred<void>();
    const swRpcGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      swRpcEntered.resolve();
      return swRpcGate.promise;
    });

    let swSync!: Promise<unknown>;
    act(() => {
      swSync = storeRef!.syncNow();
    });
    await swRpcEntered.promise;
    await act(async () => {
      emitSignIn({ id: uidB, email: 'b@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    await act(async () => {
      swRpcGate.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
      await swSync;
    });
    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.syncVersion).toBe(1);
    expect((await listOutbox(scopeA)).map((r) => r.id)).toEqual([swId]);

    const soRpcEntered = createDeferred<void>();
    const soRpcGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      soRpcEntered.resolve();
      return soRpcGate.promise;
    });

    await act(async () => {
      emitSignIn({ id: uidA, email: 'a@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidA));
    await soRpcEntered.promise;

    await act(async () => {
      emitSignOut();
    });
    await waitFor(() => expect(storeRef?.userId).toBeNull());
    await act(async () => {
      soRpcGate.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
    });
    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.syncVersion).toBe(1);
    expect((await listOutbox(scopeA)).map((r) => r.id)).toEqual([swId]);
  });

  it('R2-B-08 (20, 21): ambiguous network failure and held reconciliation retry stay safe during reverification', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Net & Reconcile');
    await updateSyncedVersions(scopeA, {
      profileSyncVersion: 1,
      planId: plan.id,
      planSyncVersion: 1,
    });
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const p1 = await saveProgramStartDate(scopeA, '2026-12-29');
    const netId = await enqueueProfileSync(uidA, p1);
    const rpcEntered = createDeferred<void>();
    const rpcGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      rpcEntered.resolve();
      return rpcGate.promise;
    });

    let syncPromise!: Promise<unknown>;
    act(() => {
      syncPromise = storeRef!.syncNow();
    });
    await rpcEntered.promise;

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await quotaEntered.promise;

    await act(async () => {
      rpcGate.reject(new TypeError('offline'));
      await syncPromise;
    });
    expect(syncWriteCalls()).toHaveLength(1);
    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.syncVersion).toBe(1);
    expect((await listOutbox(scopeA)).map((r) => r.id)).toEqual([netId]);

    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    await act(async () => {
      quotaGate.resolve({
        data: null,
        error: { message: 'quota down', status: 500 },
        status: 500,
      });
      await refreshPromise;
    });

    const reconcileEntered = createDeferred<void>();
    const reconcileGate = createDeferred<{ status: 'active'; cached: boolean }>();
    const recQuotaEntered = createDeferred<void>();
    const recQuotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    mockReconcile.mockImplementationOnce(() => {
      reconcileEntered.resolve();
      return reconcileGate.promise;
    });
    let recWriteCount = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        if (recWriteCount === 0) {
          return { data: defaultQuota(), error: null, status: 200 };
        }
        recQuotaEntered.resolve();
        return recQuotaGate.promise;
      }
      recWriteCount += 1;
      return { data: { status: 'pro_lapsed' }, error: null, status: 200 };
    });

    let recRefresh!: Promise<unknown>;
    act(() => {
      recRefresh = storeRef!.refreshProStatus();
    });
    await reconcileEntered.promise;

    let secondRefresh!: Promise<unknown>;
    act(() => {
      secondRefresh = storeRef!.refreshProStatus();
    });
    await recQuotaEntered.promise;

    await act(async () => {
      reconcileGate.resolve({ status: 'active', cached: false });
      await recRefresh;
    });
    expect(recWriteCount).toBe(1);

    await act(async () => {
      recQuotaGate.resolve({
        data: null,
        error: { message: 'quota down', status: 500 },
        status: 500,
      });
      await secondRefresh;
    });
    expect(recWriteCount).toBe(1);
    await closeWorkspaceDb();
    expect((await listOutbox(scopeA)).map((r) => r.id)).toEqual([netId]);
  });

  it('R2-B-09 (23, 27, 30): delayed hydration does not clobber local edits or restore backed_up', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Hydrate Edit');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const origGetProfile = localWorkspace.getProfile;
    const readEntered = createDeferred<void>();
    const readGate = createDeferred<void>();
    let hooked = false;
    const spy = vi.spyOn(localWorkspace, 'getProfile').mockImplementation(async (sc) => {
      const value = await origGetProfile(sc);
      if (!hooked && sc === scopeA) {
        hooked = true;
        readEntered.resolve();
        await readGate.promise;
      }
      return value;
    });

    try {
      let refreshPromise!: Promise<unknown>;
      act(() => {
        refreshPromise = storeRef!.refreshProStatus();
      });
      await readEntered.promise;

      await act(async () => {
        await storeRef!.updateProgramStartDate('2026-12-29');
        await storeRef!.updateProgramStartDate('2026-12-30');
      });

      await act(async () => {
        readGate.resolve();
        await refreshPromise;
      });

      expect(storeRef?.profile?.programStartDate).toBe('2026-12-30');
      expect(storeRef?.syncBadgeState).not.toBe('backed_up');
      await act(async () => {
        await storeRef!.syncNow();
      });
      expect(syncWriteCalls()).toHaveLength(0);

      await closeWorkspaceDb();
      expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-30');
    } finally {
      spy.mockRestore();
    }
  });

  it('R2-B-09 (24, 26): delayed hydration does not clobber newer conflict across overlapping refreshes', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Hydrate Conflict');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const origGetProfile = localWorkspace.getProfile;
    const readEntered = createDeferred<void>();
    const readGate = createDeferred<void>();
    let hooked = false;
    const spy = vi.spyOn(localWorkspace, 'getProfile').mockImplementation(async (sc) => {
      const value = await origGetProfile(sc);
      if (!hooked && sc === scopeA) {
        hooked = true;
        readEntered.resolve();
        await readGate.promise;
      }
      return value;
    });

    try {
      let oldRefresh!: Promise<unknown>;
      act(() => {
        oldRefresh = storeRef!.refreshProStatus();
      });
      await readEntered.promise;

      await act(async () => {
        await storeRef!.updateProgramStartDate('2026-12-29');
      });
      mockFetchCloudSnapshot.mockResolvedValue(makeCloudSnapshot('Remote Newer Conflict'));
      await act(async () => {
        await storeRef!.refreshProStatus();
        await storeRef!.refreshProStatus();
      });
      expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

      await act(async () => {
        readGate.resolve();
        await oldRefresh;
      });

      expect(storeRef?.profile?.programStartDate).toBe('2026-12-29');
      expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');
    } finally {
      spy.mockRestore();
    }
  });

  it('R2-B-09 (25): older partial-snapshot recovery hydration does not overwrite newer matching success', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Hydrate Recovery');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const origGetProfile = localWorkspace.getProfile;
    const readEntered = createDeferred<void>();
    const readGate = createDeferred<void>();
    let hooked = false;
    const spy = vi.spyOn(localWorkspace, 'getProfile').mockImplementation(async (sc) => {
      const value = await origGetProfile(sc);
      if (!hooked && sc === scopeA) {
        hooked = true;
        readEntered.resolve();
        await readGate.promise;
      }
      return value;
    });

    try {
      mockFetchCloudSnapshot.mockRejectedValueOnce(new CloudSnapshotError('partial', 'incomplete'));
      let oldRefresh!: Promise<unknown>;
      act(() => {
        oldRefresh = storeRef!.refreshProStatus();
      });
      await readEntered.promise;

      await act(async () => {
        await storeRef!.updateProgramStartDate('2026-12-29');
      });
      mockFetchCloudSnapshot.mockResolvedValue(
        makeMatchingSnapshot(plan, intake, '2026-12-29')
      );
      await act(async () => {
        await storeRef!.refreshProStatus();
      });
      expect(storeRef?.syncBadgeState).toBe('backed_up');
      expect(storeRef?.profile?.programStartDate).toBe('2026-12-29');

      await act(async () => {
        readGate.resolve();
        await oldRefresh;
      });

      expect(storeRef?.profile?.programStartDate).toBe('2026-12-29');
      expect(storeRef?.syncBadgeState).toBe('backed_up');

      await act(async () => {
        await storeRef!.updateProgramStartDate('2026-12-31');
      });
      await waitFor(() => expect(syncWriteCalls()).toHaveLength(1));
      await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    } finally {
      spy.mockRestore();
    }
  });

  it('R2-B-09 (28, 29): delayed hydration ignores stale result after account switch and sign-out', async () => {
    const { plan: planA, intake: intakeA } = await seedAccount(scopeA, 'Hydrate A');
    const { plan: planB, intake: intakeB } = await seedAccount(scopeB, 'Hydrate B');
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      makeMatchingSnapshot(uid === uidB ? planB : planA, uid === uidB ? intakeB : intakeA)
    );

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const origGetProfile = localWorkspace.getProfile;
    const readEntered = createDeferred<void>();
    const readGate = createDeferred<void>();
    let hooked = false;
    const spy = vi.spyOn(localWorkspace, 'getProfile').mockImplementation(async (sc) => {
      const value = await origGetProfile(sc);
      if (!hooked && sc === scopeA) {
        hooked = true;
        readEntered.resolve();
        await readGate.promise;
      }
      return value;
    });

    try {
      let oldRefresh!: Promise<unknown>;
      act(() => {
        oldRefresh = storeRef!.refreshProStatus();
      });
      await readEntered.promise;

      await act(async () => {
        emitSignIn({ id: uidB, email: 'b@example.com' });
      });
      await waitFor(() => expect(storeRef?.userId).toBe(uidB));
      await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Hydrate B'));

      await act(async () => {
        readGate.resolve();
        await oldRefresh;
      });
      expect(storeRef?.userId).toBe(uidB);
      expect(storeRef?.activePlan?.programName).toBe('Hydrate B');

      await act(async () => {
        emitSignOut();
      });
      await waitFor(() => expect(storeRef?.userId).toBeNull());
      expect(storeRef?.activePlan).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('Section 80 gap coverage: getSession error/reject, quota error/reject, and competing refreshProStatus failure after newer success', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'Gap Coverage');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    mockGetSession.mockResolvedValueOnce({
      data: { session: null },
      error: { message: 'session error' },
    });
    await act(async () => {
      await storeRef!.refreshProStatus();
      await storeRef!.updateProgramStartDate('2026-12-28');
      await storeRef!.syncNow();
    });
    expect(syncWriteCalls()).toHaveLength(0);

    mockGetSession.mockRejectedValueOnce(new Error('session rejected'));
    await act(async () => {
      await storeRef!.refreshProStatus();
      await storeRef!.syncNow();
    });
    expect(syncWriteCalls()).toHaveLength(0);

    mockRpc.mockImplementationOnce(async () => ({
      data: null,
      error: { message: 'quota 503', status: 503 },
      status: 503,
    }));
    await act(async () => {
      await storeRef!.refreshProStatus();
      await storeRef!.syncNow();
    });
    expect(syncWriteCalls()).toHaveLength(0);

    mockRpc.mockImplementationOnce(async () => {
      throw new Error('quota rejected');
    });
    await act(async () => {
      await storeRef!.refreshProStatus();
      await storeRef!.syncNow();
    });
    expect(syncWriteCalls()).toHaveLength(0);

    const oldFailEntered = createDeferred<void>();
    const oldFailGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    let callIdx = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        callIdx += 1;
        if (callIdx === 1) {
          oldFailEntered.resolve();
          return oldFailGate.promise;
        }
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    mockFetchCloudSnapshot.mockResolvedValue(
      makeMatchingSnapshot(plan, intake, '2026-12-28')
    );

    let oldRefresh!: Promise<unknown>;
    act(() => {
      oldRefresh = storeRef!.refreshProStatus();
    });
    await oldFailEntered.promise;

    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    expect(storeRef?.syncBadgeState).toBe('backed_up');

    await act(async () => {
      oldFailGate.resolve({
        data: null,
        error: { message: 'boom', status: 500 },
        status: 500,
      });
      await oldRefresh;
    });
    expect(storeRef?.syncBadgeState).toBe('backed_up');

    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-29');
    });
    await waitFor(() => expect(syncWriteCalls()).toHaveLength(1));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
  });

  function makeArchivedNoActiveSnapshot(
    archivedPlan: ReturnType<typeof makeAccountPlan>,
    intake = makeIntake('imperial')
  ) {
    return {
      profile: {
        active_plan_id: null,
        sync_version: 2,
        profile_data: { intake },
        updated_at: '2026-12-22T00:00:00.000Z',
      },
      plans: [
        {
          id: archivedPlan.id,
          origin: archivedPlan.origin,
          status: 'archived' as const,
          sync_version: 2,
          schema_version: archivedPlan.schemaVersion,
          plan_data: { ...archivedPlan, status: 'archived' } as unknown as Record<string, unknown>,
          created_at: archivedPlan.createdAt,
          updated_at: archivedPlan.updatedAt,
        },
      ],
    };
  }

  function makeNoActiveQuota() {
    return {
      ...defaultQuota(),
      has_active_cloud_data: false,
      active_plan_activated_at: null,
    };
  }

  it.each([
    { label: 'no outbox', mode: 'none' as const },
    { label: 'pending profile outbox', mode: 'pending' as const },
    { label: 'dead-letter outbox', mode: 'dead_letter' as const },
  ])(
    'R2-B-10 (1, 2, 3, 4): known conflict stays blocked when quota has_active_cloud_data=false ($label)',
    async ({ mode }) => {
      const { plan, intake } = await seedAccount(scopeA, 'R2B10-Local');
      const differingActivePlan = makeAccountPlan('R2B10-Cloud-Diff', 'pro_ai');
      const differingArchivedPlan = makeAccountPlan('R2B10-Cloud-Archived', 'pro_ai');
      mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

      renderApp('/settings');
      await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

      mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(differingActivePlan, intake));
      await act(async () => {
        await storeRef!.refreshProStatus();
      });
      expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

      let seededRowId: number | undefined;
      if (mode === 'pending') {
        seededRowId = await enqueueProfileSync(uidA, {
          scope: scopeA,
          schemaVersion: 1,
          syncVersion: 1,
          activePlanId: plan.id,
          intake,
          programStartDate: '2026-12-27',
          updatedAt: '2026-12-27T00:00:00.000Z',
        });
      } else if (mode === 'dead_letter') {
        seededRowId = await enqueueOutbox({
          scope: scopeA,
          opType: 'upsert_profile',
          payload: { profileData: { intake }, activePlanId: plan.id },
          status: 'dead_letter',
          attempts: 5,
          nextRetryAt: null,
          lastErrorCode: 'http_400',
          createdAt: '2026-12-27T00:00:00.000Z',
        });
      }

      mockFetchCloudSnapshot.mockClear();
      mockRpc.mockImplementation(async (fn) => {
        if (fn === 'get_pro_quota_status') {
          return { data: makeNoActiveQuota(), error: null, status: 200 };
        }
        return { data: { status: 'ok', sync_version: 3 }, error: null, status: 200 };
      });
      mockFetchCloudSnapshot.mockResolvedValue(
        makeArchivedNoActiveSnapshot(differingArchivedPlan, intake)
      );

      await act(async () => {
        await storeRef!.refreshProStatus();
      });

      expect(mockFetchCloudSnapshot).toHaveBeenCalledTimes(1);
      expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');
      expect(syncWriteCalls()).toHaveLength(0);

      await act(async () => {
        await storeRef!.updateProgramStartDate('2026-12-29');
        await storeRef!.syncNow();
      });

      expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');
      expect(syncWriteCalls()).toHaveLength(0);

      await closeWorkspaceDb();
      expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-29');
      expect((await listPlans(scopeA)).some((p) => p.id === plan.id)).toBe(true);
      const outboxAfter = await listOutbox(scopeA);
      if (mode === 'none') {
        expect(outboxAfter).toHaveLength(0);
      } else {
        expect(outboxAfter.some((r) => r.id === seededRowId && r.status === mode)).toBe(true);
      }
    }
  );

  it.each([
    {
      label: 'missing cloud profile with archived plan',
      setup: (archivedPlan: ReturnType<typeof makeAccountPlan>) =>
        mockFetchCloudSnapshot.mockResolvedValue({
          profile: null,
          plans: [
            {
              id: archivedPlan.id,
              origin: archivedPlan.origin,
              status: 'archived' as const,
              sync_version: 2,
              schema_version: archivedPlan.schemaVersion,
              plan_data: { ...archivedPlan, status: 'archived' } as unknown as Record<
                string,
                unknown
              >,
              created_at: archivedPlan.createdAt,
              updated_at: archivedPlan.updatedAt,
            },
          ],
        }),
    },
    {
      label: 'empty cloud snapshot',
      setup: () => mockFetchCloudSnapshot.mockResolvedValue({ profile: null, plans: [] }),
    },
    {
      label: 'partial snapshot error',
      setup: () =>
        mockFetchCloudSnapshot.mockRejectedValue(
          new CloudSnapshotError('partial', 'Incomplete snapshot')
        ),
    },
    {
      label: 'failed network snapshot retrieval',
      setup: () =>
        mockFetchCloudSnapshot.mockRejectedValue(
          new CloudSnapshotError('network', 'Network down')
        ),
    },
  ])(
    'R2-B-10 (5, 6, 7, 8): known conflict stays protected on $label when has_active_cloud_data=false',
    async ({ setup }) => {
      const { plan, intake } = await seedAccount(scopeA, 'R2B10-Edge-Local');
      const differingActivePlan = makeAccountPlan('R2B10-Edge-Diff', 'pro_ai');
      const differingArchivedPlan = makeAccountPlan('R2B10-Edge-Archived', 'pro_ai');
      mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

      renderApp('/settings');
      await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

      mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(differingActivePlan, intake));
      await act(async () => {
        await storeRef!.refreshProStatus();
      });
      expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

      mockFetchCloudSnapshot.mockClear();
      mockRpc.mockImplementation(async (fn) => {
        if (fn === 'get_pro_quota_status') {
          return { data: makeNoActiveQuota(), error: null, status: 200 };
        }
        return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
      });
      setup(differingArchivedPlan);

      await act(async () => {
        await storeRef!.refreshProStatus();
        await storeRef!.updateProgramStartDate('2026-12-29');
        await storeRef!.syncNow();
      });

      expect(mockFetchCloudSnapshot).toHaveBeenCalledTimes(1);
      expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');
      expect(syncWriteCalls()).toHaveLength(0);
    }
  );

  it('R2-B-10 (9): genuine new account holds provisional local_only during quota check, settles to backed_up without snapshot, and durably uploads first edit', async () => {
    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const uploadEntered = createDeferred<void>();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      uploadEntered.resolve();
      return { data: { status: 'ok', sync_version: 1 }, error: null, status: 200 };
    });

    renderApp('/settings');
    await quotaEntered.promise;
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    expect(storeRef?.tierStatus).toBe('free');
    expect(storeRef?.syncBadgeState).toBe('local_only');
    expect(syncWriteCalls()).toHaveLength(0);
    expect(mockFetchCloudSnapshot).not.toHaveBeenCalled();

    await act(async () => {
      quotaGate.resolve({ data: makeNoActiveQuota(), error: null, status: 200 });
    });
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    expect(mockFetchCloudSnapshot).not.toHaveBeenCalled();

    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-28');
    });
    await uploadEntered.promise;
    await waitFor(() => expect(syncWriteCalls()).toHaveLength(1));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    await waitFor(async () => expect(await listOutbox(scopeA)).toHaveLength(0));
    await waitFor(async () => expect((await getProfile(scopeA))?.syncVersion).toBe(1));

    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-28');
    expect((await getProfile(scopeA))?.syncVersion).toBe(1);
    expect(await listOutbox(scopeA)).toHaveLength(0);
  });

  it('R2-B-10 (10): explicit confirmed restore resolves conflict with single-use confirmation token', async () => {
    const { plan: localPlan, intake } = await seedAccount(scopeA, 'R2B10-Confirm-Local');
    const cloudPlan = makeAccountPlan('R2B10-Confirm-Cloud', 'pro_ai');
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    mockFetchCloudSnapshot.mockResolvedValue(
      makeMatchingSnapshot(cloudPlan, intake, '2026-12-25', 1)
    );

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));
    expect((await listPlans(scopeA)).some((p) => p.id === localPlan.id)).toBe(true);

    let firstRestore!: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    await act(async () => {
      firstRestore = await storeRef!.restoreFromCloud();
    });
    expect(firstRestore.status).toBe('needs_confirmation');
    if (firstRestore.status !== 'needs_confirmation') throw new Error('expected confirmation');
    const confirmationToken = firstRestore.confirmationToken;
    expect(confirmationToken.length).toBeGreaterThan(0);

    let secondRestore!: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    await act(async () => {
      secondRestore = await storeRef!.restoreFromCloud({
        confirmationToken,
      });
    });
    expect(secondRestore.status).toBe('restored');
    expect(storeRef?.syncBadgeState).toBe('backed_up');
    expect(storeRef?.activePlan?.id).toBe(cloudPlan.id);

    await closeWorkspaceDb();
    expect((await listPlans(scopeA)).some((p) => p.id === cloudPlan.id && p.status === 'active')).toBe(
      true
    );
  });

  function createVersionAwareServer(
    plan: ReturnType<typeof makeAccountPlan>,
    intake: ReturnType<typeof makeIntake>,
    initialVersion: number,
    initialDate?: string
  ) {
    let version = initialVersion;
    let startDate = initialDate;
    const dispatched: Array<{ date: string; expectedVersion: number }> = [];
    return {
      get version() {
        return version;
      },
      get startDate() {
        return startDate;
      },
      dispatched,
      snapshot: () => makeMatchingSnapshot(plan, intake, startDate, version),
      acceptProfileWrite: (args?: Record<string, unknown>) => {
        const expectedVersion = Number(args?.p_expected_sync_version ?? -1);
        const profileData = (args?.p_profile_data ?? {}) as { programStartDate?: string };
        const date = String(profileData.programStartDate ?? '');
        dispatched.push({ date, expectedVersion });
        if (expectedVersion !== version) {
          return { data: { status: 'stale_version' }, error: null, status: 200 };
        }
        version += 1;
        startDate = date;
        return { data: { status: 'ok', sync_version: version }, error: null, status: 200 };
      },
    };
  }

  it('R2-B-11 (11, 14, 15, 16): ack during quota verification progresses v1->v2->v3 without duplicate upload', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'R2B11-QuotaAck');
    await updateSyncedVersions(scopeA, {
      profileSyncVersion: 1,
      planId: plan.id,
      planSyncVersion: 1,
    });
    const server = createVersionAwareServer(plan, intake, 1);
    mockFetchCloudSnapshot.mockImplementation(async () => server.snapshot());

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const p1 = await saveProgramStartDate(scopeA, '2026-12-29');
    await enqueueProfileSync(uidA, p1);
    const p2 = await saveProgramStartDate(scopeA, '2026-12-30');
    const id2 = await enqueueProfileSync(uidA, p2);

    const firstRpcEntered = createDeferred<void>();
    const firstRpcGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const quotaEntered = createDeferred<void>();
    const quotaGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();

    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        quotaEntered.resolve();
        return quotaGate.promise;
      }
      const res = server.acceptProfileWrite(args);
      if (server.dispatched.length === 1) {
        firstRpcEntered.resolve();
        return firstRpcGate.promise.then(() => res);
      }
      return res;
    });

    let firstSync!: Promise<unknown>;
    act(() => {
      firstSync = storeRef!.syncNow();
    });
    await firstRpcEntered.promise;

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await quotaEntered.promise;

    await act(async () => {
      firstRpcGate.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
      await firstSync;
    });

    expect((await getProfile(scopeA))?.syncVersion).toBe(2);
    expect((await listOutbox(scopeA)).map((r) => r.id)).toEqual([id2]);
    expect(server.dispatched).toEqual([{ date: '2026-12-29', expectedVersion: 1 }]);

    await act(async () => {
      quotaGate.resolve({ data: defaultQuota(), error: null, status: 200 });
      await refreshPromise;
    });

    await waitFor(() => expect(server.dispatched).toHaveLength(2));
    expect(server.dispatched).toEqual([
      { date: '2026-12-29', expectedVersion: 1 },
      { date: '2026-12-30', expectedVersion: 2 },
    ]);
    await waitFor(async () => expect(await listOutbox(scopeA)).toHaveLength(0));
    await waitFor(async () => expect((await getProfile(scopeA))?.syncVersion).toBe(3));

    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.syncVersion).toBe(3);
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-30');
    expect(await listOutbox(scopeA)).toHaveLength(0);
  });

  it('R2-B-11 (12, 14, 15, 16): ack during fetchCloudWorkspaceSnapshot resumes v2->v3 without manual refresh', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'R2B11-SnapshotAck');
    await updateSyncedVersions(scopeA, {
      profileSyncVersion: 1,
      planId: plan.id,
      planSyncVersion: 1,
    });
    const server = createVersionAwareServer(plan, intake, 1);
    mockFetchCloudSnapshot.mockImplementation(async () => server.snapshot());

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const p1 = await saveProgramStartDate(scopeA, '2026-12-29');
    await enqueueProfileSync(uidA, p1);
    const p2 = await saveProgramStartDate(scopeA, '2026-12-30');
    await enqueueProfileSync(uidA, p2);

    const firstRpcEntered = createDeferred<void>();
    const firstRpcGate = createDeferred<void>();
    const snapshotEntered = createDeferred<void>();
    const snapshotGate = createDeferred<void>();
    let snapshotCalls = 0;

    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      const res = server.acceptProfileWrite(args);
      if (server.dispatched.length === 1) {
        firstRpcEntered.resolve();
        await firstRpcGate.promise;
      }
      return res;
    });

    mockFetchCloudSnapshot.mockImplementation(async () => {
      snapshotCalls += 1;
      if (snapshotCalls === 1) {
        snapshotEntered.resolve();
        await snapshotGate.promise;
      }
      return server.snapshot();
    });

    let firstSync!: Promise<unknown>;
    act(() => {
      firstSync = storeRef!.syncNow();
    });
    await firstRpcEntered.promise;

    let refreshPromise!: Promise<unknown>;
    act(() => {
      refreshPromise = storeRef!.refreshProStatus();
    });
    await snapshotEntered.promise;

    await act(async () => {
      firstRpcGate.resolve();
      await firstSync;
    });

    await act(async () => {
      snapshotGate.resolve();
      await refreshPromise;
      await storeRef!.syncNow();
      await storeRef!.syncNow();
    });

    await waitFor(() => expect(server.dispatched).toHaveLength(2));
    expect(server.dispatched).toEqual([
      { date: '2026-12-29', expectedVersion: 1 },
      { date: '2026-12-30', expectedVersion: 2 },
    ]);
    await waitFor(async () => expect(await listOutbox(scopeA)).toHaveLength(0));
    await waitFor(async () => expect((await getProfile(scopeA))?.syncVersion).toBe(3));

    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.syncVersion).toBe(3);
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-30');
    expect(await listOutbox(scopeA)).toHaveLength(0);
  });

  it('R2-B-11 (13, 14, 15, 16): ack after verification finishes drains coalesced queue v1->v2->v3', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'R2B11-AfterVerifyAck');
    await updateSyncedVersions(scopeA, {
      profileSyncVersion: 1,
      planId: plan.id,
      planSyncVersion: 1,
    });
    const server = createVersionAwareServer(plan, intake, 1);
    mockFetchCloudSnapshot.mockImplementation(async () => server.snapshot());

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const p1 = await saveProgramStartDate(scopeA, '2026-12-29');
    await enqueueProfileSync(uidA, p1);
    const p2 = await saveProgramStartDate(scopeA, '2026-12-30');
    await enqueueProfileSync(uidA, p2);

    const firstRpcEntered = createDeferred<void>();
    const firstRpcGate = createDeferred<void>();

    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      const res = server.acceptProfileWrite(args);
      if (server.dispatched.length === 1) {
        firstRpcEntered.resolve();
        await firstRpcGate.promise;
      }
      return res;
    });

    let firstSync!: Promise<unknown>;
    act(() => {
      firstSync = storeRef!.syncNow();
    });
    await firstRpcEntered.promise;

    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    expect(server.dispatched).toEqual([{ date: '2026-12-29', expectedVersion: 1 }]);

    await act(async () => {
      firstRpcGate.resolve();
      await firstSync;
    });

    await waitFor(() => expect(server.dispatched).toHaveLength(2));
    expect(server.dispatched).toEqual([
      { date: '2026-12-29', expectedVersion: 1 },
      { date: '2026-12-30', expectedVersion: 2 },
    ]);
    await waitFor(async () => expect(await listOutbox(scopeA)).toHaveLength(0));
    await waitFor(async () => expect((await getProfile(scopeA))?.syncVersion).toBe(3));

    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.syncVersion).toBe(3);
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-30');
    expect(await listOutbox(scopeA)).toHaveLength(0);
  });

  it('R2-B-11 (17, 18, 19, 20): genuine edit, differing recovery snapshot, failed recovery snapshot, and bounded retry all fail closed', async () => {
    const { plan, intake } = await seedAccount(scopeA, 'R2B11-FailClosed');
    await updateSyncedVersions(scopeA, {
      profileSyncVersion: 1,
      planId: plan.id,
      planSyncVersion: 1,
    });
    const server = createVersionAwareServer(plan, intake, 1);
    const diffPlan = makeAccountPlan('R2B11-DiffCloud', 'pro_ai');
    mockFetchCloudSnapshot.mockImplementation(async () => server.snapshot());

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const p1 = await saveProgramStartDate(scopeA, '2026-12-29');
    await enqueueProfileSync(uidA, p1);
    const p2 = await saveProgramStartDate(scopeA, '2026-12-30');
    await enqueueProfileSync(uidA, p2);

    const editSnapEntered = createDeferred<void>();
    const editSnapGate = createDeferred<void>();
    mockFetchCloudSnapshot.mockImplementationOnce(async () => {
      editSnapEntered.resolve();
      await editSnapGate.promise;
      return server.snapshot();
    });
    let editRefresh!: Promise<unknown>;
    act(() => {
      editRefresh = storeRef!.refreshProStatus();
    });
    await editSnapEntered.promise;
    await saveProgramStartDate(scopeA, '2026-12-31');
    await act(async () => {
      editSnapGate.resolve();
      await editRefresh;
      await storeRef!.syncNow();
    });
    expect(server.dispatched).toHaveLength(0);
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-31');

    const diffSnap1Entered = createDeferred<void>();
    const diffSnap1Gate = createDeferred<void>();
    let diffCalls = 0;
    mockFetchCloudSnapshot.mockImplementation(async () => {
      diffCalls += 1;
      if (diffCalls === 1) {
        diffSnap1Entered.resolve();
        await diffSnap1Gate.promise;
        return server.snapshot();
      }
      return makeMatchingSnapshot(diffPlan, intake, '2026-12-20', 2);
    });
    let diffRefresh!: Promise<unknown>;
    act(() => {
      diffRefresh = storeRef!.refreshProStatus();
    });
    await diffSnap1Entered.promise;
    await updateSyncedVersions(scopeA, { profileSyncVersion: 2 });
    await act(async () => {
      diffSnap1Gate.resolve();
      await diffRefresh;
      await storeRef!.syncNow();
    });
    expect(diffCalls).toBe(2);
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');
    expect(server.dispatched).toHaveLength(0);

    const failSnap1Entered = createDeferred<void>();
    const failSnap1Gate = createDeferred<void>();
    let failCalls = 0;
    mockFetchCloudSnapshot.mockImplementation(async () => {
      failCalls += 1;
      if (failCalls === 1) {
        failSnap1Entered.resolve();
        await failSnap1Gate.promise;
        return server.snapshot();
      }
      throw new CloudSnapshotError('network', 'recovery failed');
    });
    let failRefresh!: Promise<unknown>;
    act(() => {
      failRefresh = storeRef!.refreshProStatus();
    });
    await failSnap1Entered.promise;
    await updateSyncedVersions(scopeA, { profileSyncVersion: 3 });
    await act(async () => {
      failSnap1Gate.resolve();
      await failRefresh;
      await storeRef!.syncNow();
    });
    expect(failCalls).toBe(2);
    expect(server.dispatched).toHaveLength(0);

    const loopSnap1Entered = createDeferred<void>();
    const loopSnap1Gate = createDeferred<void>();
    const loopSnap2Entered = createDeferred<void>();
    const loopSnap2Gate = createDeferred<void>();
    let loopCalls = 0;
    mockFetchCloudSnapshot.mockImplementation(async () => {
      loopCalls += 1;
      if (loopCalls === 1) {
        loopSnap1Entered.resolve();
        await loopSnap1Gate.promise;
      } else if (loopCalls === 2) {
        loopSnap2Entered.resolve();
        await loopSnap2Gate.promise;
      }
      return server.snapshot();
    });
    let loopRefresh!: Promise<unknown>;
    act(() => {
      loopRefresh = storeRef!.refreshProStatus();
    });
    await loopSnap1Entered.promise;
    await updateSyncedVersions(scopeA, { profileSyncVersion: 4 });
    await act(async () => {
      loopSnap1Gate.resolve();
    });
    await loopSnap2Entered.promise;
    await updateSyncedVersions(scopeA, { profileSyncVersion: 5 });
    await act(async () => {
      loopSnap2Gate.resolve();
      await loopRefresh;
      await storeRef!.syncNow();
    });
    expect(loopCalls).toBe(2);
    expect(server.dispatched).toHaveLength(0);
  });

  it('R2-B-11 (21, 22, 23): account switch and sign-out ignore stale recovery; retry backoff preserved', async () => {
    const { plan: planA, intake: intakeA } = await seedAccount(scopeA, 'R2B11-SwitchA');
    const { plan: planB, intake: intakeB } = await seedAccount(scopeB, 'R2B11-SwitchB');
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      uid === uidB ? makeMatchingSnapshot(planB, intakeB) : makeMatchingSnapshot(planA, intakeA)
    );

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const s1Entered = createDeferred<void>();
    const s1Gate = createDeferred<void>();
    const s2Entered = createDeferred<void>();
    const s2Gate = createDeferred<void>();
    let aCalls = 0;
    mockFetchCloudSnapshot.mockImplementation(async (uid) => {
      if (uid === uidB) return makeMatchingSnapshot(planB, intakeB);
      aCalls += 1;
      if (aCalls === 1) {
        s1Entered.resolve();
        await s1Gate.promise;
      } else if (aCalls === 2) {
        s2Entered.resolve();
        await s2Gate.promise;
      }
      return makeMatchingSnapshot(planA, intakeA);
    });

    let switchRefresh!: Promise<unknown>;
    act(() => {
      switchRefresh = storeRef!.refreshProStatus();
    });
    await s1Entered.promise;
    await updateSyncedVersions(scopeA, { profileSyncVersion: 2 });
    await act(async () => {
      s1Gate.resolve();
    });
    await s2Entered.promise;
    await act(async () => {
      emitSignIn({ id: uidB, email: 'b@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await act(async () => {
      s2Gate.resolve();
      await switchRefresh;
    });
    expect(storeRef?.userId).toBe(uidB);
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(planB.id));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const o1Entered = createDeferred<void>();
    const o1Gate = createDeferred<void>();
    const o2Entered = createDeferred<void>();
    const o2Gate = createDeferred<void>();
    let bCalls = 0;
    mockFetchCloudSnapshot.mockImplementation(async () => {
      bCalls += 1;
      if (bCalls === 1) {
        o1Entered.resolve();
        await o1Gate.promise;
      } else if (bCalls === 2) {
        o2Entered.resolve();
        await o2Gate.promise;
      }
      return makeMatchingSnapshot(planB, intakeB);
    });

    let signOutRefresh!: Promise<unknown>;
    act(() => {
      signOutRefresh = storeRef!.refreshProStatus();
    });
    await o1Entered.promise;
    await updateSyncedVersions(scopeB, { profileSyncVersion: 2 });
    await act(async () => {
      o1Gate.resolve();
    });
    await o2Entered.promise;
    await act(async () => {
      emitSignOut();
    });
    await waitFor(() => expect(storeRef?.userId).toBeNull());
    await act(async () => {
      o2Gate.resolve();
      await signOutRefresh;
    });
    expect(storeRef?.userId).toBeNull();

    mockFetchCloudSnapshot.mockImplementation(async () => makeMatchingSnapshot(planA, intakeA));
    await act(async () => {
      emitSignIn({ id: uidA, email: 'a@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidA));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const futureRetry = new Date(Date.now() + 60_000).toISOString();
    const backOffId = await enqueueOutbox({
      scope: scopeA,
      opType: 'upsert_profile',
      payload: {
        profileData: { intake: intakeA, programStartDate: '2026-12-29' },
        activePlanId: planA.id,
      },
      status: 'pending',
      attempts: 1,
      nextRetryAt: futureRetry,
      lastErrorCode: 'network_error',
      createdAt: '2026-12-27T00:00:00.000Z',
    });

    const backoffServer = createVersionAwareServer(planA, intakeA, 2);
    const bkSnap1Entered = createDeferred<void>();
    const bkSnap1Gate = createDeferred<void>();
    let bkCalls = 0;
    mockFetchCloudSnapshot.mockImplementation(async () => {
      bkCalls += 1;
      if (bkCalls === 1) {
        bkSnap1Entered.resolve();
        await bkSnap1Gate.promise;
      }
      return backoffServer.snapshot();
    });
    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return backoffServer.acceptProfileWrite(args);
    });

    let bkRefresh!: Promise<unknown>;
    act(() => {
      bkRefresh = storeRef!.refreshProStatus();
    });
    await bkSnap1Entered.promise;
    await updateSyncedVersions(scopeA, { profileSyncVersion: 3 });
    await act(async () => {
      bkSnap1Gate.resolve();
      await bkRefresh;
      await storeRef!.syncNow();
    });

    expect(backoffServer.dispatched).toHaveLength(0);
    expect((await listOutbox(scopeA)).some((r) => r.id === backOffId && r.status === 'pending')).toBe(
      true
    );
  });

  it('R2-B-12 (24, 25, 29, 30, 31): cross-account mutations/enqueues/acks do not invalidate current account, while same-account edit still does', async () => {
    const { plan: planA, intake: intakeA } = await seedAccount(scopeA, 'R2B12-A');
    const { plan: planB, intake: intakeB } = await seedAccount(scopeB, 'R2B12-B');
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      uid === uidB ? makeMatchingSnapshot(planB, intakeB) : makeMatchingSnapshot(planA, intakeA)
    );

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const origGetProfile = localWorkspace.getProfile;
    const holdAEntered = createDeferred<void>();
    const holdAGate = createDeferred<void>();
    const getProfileSpy = vi.spyOn(localWorkspace, 'getProfile').mockImplementation(async (sc) => {
      const result = await origGetProfile(sc);
      if (sc === scopeA) {
        holdAEntered.resolve();
        await holdAGate.promise;
      }
      return result;
    });

    let refreshA!: Promise<unknown>;
    act(() => {
      refreshA = storeRef!.refreshProStatus();
    });
    await holdAEntered.promise;

    await saveProgramStartDate(scopeB, '2026-12-25');
    await enqueueOutbox({
      scope: scopeB,
      opType: 'upsert_profile',
      payload: { profileData: { intake: intakeB }, activePlanId: planB.id },
      status: 'pending',
      attempts: 0,
      nextRetryAt: null,
      createdAt: '2026-12-27T00:00:00.000Z',
    });
    await updateSyncedVersions(scopeB, { profileSyncVersion: 2 });

    await act(async () => {
      holdAGate.resolve();
      await refreshA;
    });
    getProfileSpy.mockRestore();

    expect(storeRef?.syncBadgeState).toBe('backed_up');
    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-29');
    });
    await waitFor(() => expect(syncWriteCalls()).toHaveLength(1));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    await act(async () => {
      emitSignIn({ id: uidB, email: 'b@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(planB.id));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    await clearWorkspace(scopeB);
    const { plan: freshPlanB, intake: freshIntakeB } = await seedAccount(scopeB, 'R2B12-B-Fresh');
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      uid === uidB
        ? makeMatchingSnapshot(freshPlanB, freshIntakeB)
        : makeMatchingSnapshot(planA, intakeA, '2026-12-29')
    );

    const holdBEntered = createDeferred<void>();
    const holdBGate = createDeferred<void>();
    const spyB = vi.spyOn(localWorkspace, 'getProfile').mockImplementation(async (sc) => {
      const result = await origGetProfile(sc);
      if (sc === scopeB) {
        holdBEntered.resolve();
        await holdBGate.promise;
      }
      return result;
    });

    let refreshB!: Promise<unknown>;
    act(() => {
      refreshB = storeRef!.refreshProStatus();
    });
    await holdBEntered.promise;
    await saveProgramStartDate(scopeA, '2026-12-21');
    await act(async () => {
      holdBGate.resolve();
      await refreshB;
    });
    spyB.mockRestore();

    expect(storeRef?.syncBadgeState).toBe('backed_up');

    const sameEntered = createDeferred<void>();
    const sameGate = createDeferred<void>();
    const spySame = vi.spyOn(localWorkspace, 'getProfile').mockImplementation(async (sc) => {
      const result = await origGetProfile(sc);
      if (sc === scopeB) {
        sameEntered.resolve();
        await sameGate.promise;
      }
      return result;
    });

    let refreshSame!: Promise<unknown>;
    act(() => {
      refreshSame = storeRef!.refreshProStatus();
    });
    await sameEntered.promise;
    await saveProgramStartDate(scopeB, '2026-12-22');
    await act(async () => {
      sameGate.resolve();
      await refreshSame;
    });
    spySame.mockRestore();

    expect(storeRef?.syncBadgeState).toBe('local_only');
    expect(storeRef?.profile?.programStartDate).toBe('2026-12-22');
  });

  it('R2-B-12 (26, 27, 28, 32, 33): delayed mounted save across B->A, A->B, and A->B->A transitions preserves sync eligibility and persisted state', async () => {
    const { plan: planA, intake: intakeA } = await seedAccount(scopeA, 'R2B12-Trans-A');
    const { plan: planB, intake: intakeB } = await seedAccount(scopeB, 'R2B12-Trans-B');
    mockSessionUser = { id: uidB, email: 'b@example.com' };
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      uid === uidB ? makeMatchingSnapshot(planB, intakeB) : makeMatchingSnapshot(planA, intakeA)
    );

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const origSaveDate = localWorkspace.saveProgramStartDate;
    const origGetProfile = localWorkspace.getProfile;
    const bSaveEntered = createDeferred<void>();
    const bSaveGate = createDeferred<void>();
    const saveSpy = vi
      .spyOn(localWorkspace, 'saveProgramStartDate')
      .mockImplementation(async (sc, dateStr) => {
        if (sc === scopeB && dateStr === '2026-12-30') {
          bSaveEntered.resolve();
          await bSaveGate.promise;
        }
        return origSaveDate(sc, dateStr);
      });

    let bUpdatePromise!: Promise<void>;
    act(() => {
      bUpdatePromise = storeRef!.updateProgramStartDate('2026-12-30');
    });
    await bSaveEntered.promise;

    const aHoldEntered = createDeferred<void>();
    const aHoldGate = createDeferred<void>();
    const getSpy = vi.spyOn(localWorkspace, 'getProfile').mockImplementation(async (sc) => {
      const result = await origGetProfile(sc);
      if (sc === scopeA) {
        aHoldEntered.resolve();
        await aHoldGate.promise;
      }
      return result;
    });

    act(() => {
      emitSignIn({ id: uidA, email: 'a@example.com' });
    });
    await aHoldEntered.promise;

    await act(async () => {
      bSaveGate.resolve();
      await bUpdatePromise;
    });
    saveSpy.mockRestore();

    await act(async () => {
      aHoldGate.resolve();
    });
    getSpy.mockRestore();

    await waitFor(() => expect(storeRef?.userId).toBe(uidA));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    mockRpc.mockClear();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });

    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-29');
      await storeRef!.syncNow();
    });
    await waitFor(() => expect(syncWriteCalls()).toHaveLength(1));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    await waitFor(async () => expect(await listOutbox(scopeA)).toHaveLength(0));

    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-29');
    expect((await getProfile(scopeB))?.programStartDate).toBe('2026-12-30');

    const aSaveEntered = createDeferred<void>();
    const aSaveGate = createDeferred<void>();
    const saveSpyA = vi
      .spyOn(localWorkspace, 'saveProgramStartDate')
      .mockImplementation(async (sc, dateStr) => {
        if (sc === scopeA && dateStr === '2026-12-27') {
          aSaveEntered.resolve();
          await aSaveGate.promise;
        }
        return origSaveDate(sc, dateStr);
      });

    let aUpdatePromise!: Promise<void>;
    act(() => {
      aUpdatePromise = storeRef!.updateProgramStartDate('2026-12-27');
    });
    await aSaveEntered.promise;

    act(() => {
      emitSignIn({ id: uidB, email: 'b@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await act(async () => {
      emitSignIn({ id: uidA, email: 'a@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidA));

    await act(async () => {
      aSaveGate.resolve();
      await aUpdatePromise;
    });
    saveSpyA.mockRestore();

    expect(storeRef?.userId).toBe(uidA);
    await waitFor(() => expect(storeRef?.activePlan?.id).toBe(planA.id));
    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-27');
    expect((await getProfile(scopeB))?.programStartDate).toBe('2026-12-30');
  });
});
