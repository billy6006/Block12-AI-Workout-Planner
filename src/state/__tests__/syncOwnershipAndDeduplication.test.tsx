import { act, render, waitFor } from '@testing-library/react';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import * as localWorkspace from '../../services/localWorkspace.ts';
import {
  clearWorkspace,
  closeWorkspaceDb,
  getProfile,
  listOutbox,
  listPlans,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveProgramStartDate,
  updateOutboxEntry,
  type CloudPlanRow,
  type CloudProfileRow,
} from '../../services/localWorkspace.ts';
import {
  enqueueProfileSync,
  flushOutbox,
} from '../../services/syncOutbox.ts';
import {
  makeAccountPlan,
  makeIntake,
} from '../../test/workoutFixtures.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';

let mockSessionUser: { id: string; email: string } | null = null;
const mockQuotaStatus = {
  status: 'active' as const,
  remaining_plans: 3,
  reserved_plans: 0,
  period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  cancel_at_period_end: false,
  has_active_cloud_data: true,
  active_plan_activated_at: new Date().toISOString(),
};
const mockFetchCloudSnapshot = vi.fn<
  (uid: string) => Promise<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>
>();
const mockRpc = vi.fn<
  (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message?: string; status?: number } | null; status?: number }>
>();
const mockReconcile = vi.fn(async () => ({ status: 'active' as const, cached: false }));
const mockSignOut = vi.fn(async () => {
  mockSessionUser = null;
  return { error: null };
});
let mockGetSessionImpl: () => Promise<{
  data: { session: { access_token: string; user: { id: string; email: string } } | null };
  error: null;
}> = async () => ({
  data: {
    session: mockSessionUser
      ? { access_token: `tok-${mockSessionUser.id}`, user: mockSessionUser }
      : null,
  },
  error: null,
});

let authStateListener:
  | ((event: string, session: { user: { id: string; email: string } } | null) => void)
  | null = null;

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: () => mockGetSessionImpl(),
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

describe('B12-03B-R2-A: Account-owned synchronization and duplicate upload prevention', () => {
  const uidA = 'u-r2a-a';
  const scopeA = `users/${uidA}` as const;
  const uidB = 'u-r2a-b';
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

  function renderApp(initialPath = '/settings') {
    window.history.pushState({}, '', initialPath);
    return render(
      <AppStoreProvider>
        <StoreSpy />
        <App />
      </AppStoreProvider>
    );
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
    programStartDate?: string
  ) {
    return {
      profile: {
        active_plan_id: plan.id,
        sync_version: 1,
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

  async function seedAccount(targetScope: `users/${string}`, name: string) {
    const intake = makeIntake('imperial');
    const profile = await saveConfirmedIntake(targetScope, intake);
    const plan = makeAccountPlan(name, 'pro_ai');
    await saveAndActivatePlan(targetScope, plan);
    return { plan, profile: { ...profile, activePlanId: plan.id }, intake };
  }

  beforeEach(async () => {
    unhandled.length = 0;
    nodeProc.on('unhandledRejection', onUnhandled);
    mockSessionUser = { id: uidA, email: 'a@example.com' };
    mockFetchCloudSnapshot.mockReset();
    mockRpc.mockReset();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: mockQuotaStatus, error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    mockReconcile.mockReset();
    mockReconcile.mockResolvedValue({ status: 'active', cached: false });
    mockSignOut.mockReset();
    mockSignOut.mockImplementation(async () => {
      mockSessionUser = null;
      return { error: null };
    });
    mockGetSessionImpl = async () => ({
      data: {
        session: mockSessionUser
          ? { access_token: `tok-${mockSessionUser.id}`, user: mockSessionUser }
          : null,
      },
      error: null,
    });
    authStateListener = null;
    storeRef = null;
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

  it('R2-A-01 (1): stops dispatching A second pending upload when switching A -> B mid-sync', async () => {
    const { plan: planA, profile: profileA } = await seedAccount(scopeA, 'Plan A');
    const { plan: planB, intake: intakeB } = await seedAccount(scopeB, 'Plan B');
    const id1 = await enqueueProfileSync(uidA, { ...profileA, programStartDate: '2026-12-29' });
    const id2 = await enqueueProfileSync(uidA, { ...profileA, programStartDate: '2026-12-30' });

    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      makeMatchingSnapshot(uid === uidB ? planB : planA, intakeB)
    );

    const firstRpc = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const dispatches: Array<{ activeUser: string | null; planId: unknown; date: unknown }> = [];
    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: mockQuotaStatus, error: null, status: 200 };
      }
      const pdata = (args?.p_profile_data ?? {}) as Record<string, unknown>;
      dispatches.push({
        activeUser: mockSessionUser?.id ?? null,
        planId: args?.p_active_plan_id,
        date: pdata.programStartDate,
      });
      if (dispatches.length === 1) return firstRpc.promise;
      return { data: { status: 'ok', sync_version: 3 }, error: null, status: 200 };
    });

    renderApp('/settings');
    await waitFor(() => expect(dispatches).toHaveLength(1));
    expect(dispatches[0]).toEqual({
      activeUser: uidA,
      planId: planA.id,
      date: '2026-12-29',
    });

    await act(async () => {
      emitSignIn({ id: uidB, email: 'b@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Plan B'));

    await act(async () => {
      firstRpc.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(dispatches).toHaveLength(1);
    await closeWorkspaceDb();
    const rowsA = await listOutbox(scopeA);
    expect(rowsA.map((r) => r.id)).toEqual([id1, id2]);
    expect(rowsA.every((r) => r.status === 'pending')).toBe(true);
    expect(await listOutbox(scopeB)).toHaveLength(0);
  });

  it('R2-A-02 (2): stops dispatching A second pending upload after SIGNED_OUT mid-sync', async () => {
    const { plan: planA, profile: profileA } = await seedAccount(scopeA, 'Plan A');
    const id1 = await enqueueProfileSync(uidA, { ...profileA, programStartDate: '2026-12-29' });
    const id2 = await enqueueProfileSync(uidA, { ...profileA, programStartDate: '2026-12-30' });

    const firstRpc = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const dispatches: Array<{ activeUser: string | null; date: unknown }> = [];
    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: mockQuotaStatus, error: null, status: 200 };
      }
      const pdata = (args?.p_profile_data ?? {}) as Record<string, unknown>;
      dispatches.push({
        activeUser: mockSessionUser?.id ?? null,
        date: pdata.programStartDate,
      });
      if (dispatches.length === 1) return firstRpc.promise;
      return { data: { status: 'ok', sync_version: 3 }, error: null, status: 200 };
    });

    renderApp('/settings');
    await waitFor(() => expect(dispatches).toHaveLength(1));

    await act(async () => {
      emitSignOut();
    });
    await waitFor(() => expect(storeRef?.userId).toBeNull());
    await waitFor(() => expect(storeRef?.activeScope).toBeNull());

    await act(async () => {
      firstRpc.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(dispatches).toHaveLength(1);
    expect(storeRef?.userId).toBeNull();
    await closeWorkspaceDb();
    const rowsA = await listOutbox(scopeA);
    expect(rowsA.map((r) => r.id)).toEqual([id1, id2]);
    expect(rowsA.every((r) => r.status === 'pending')).toBe(true);
    expect((await listPlans(scopeA))[0]?.id).toBe(planA.id);
  });

  it('R2-A-03 (11 & 12): deduplicates two and four simultaneous syncNow calls into one RPC dispatch', async () => {
    const { plan: planA, profile: profileA, intake } = await seedAccount(scopeA, 'Plan Dedup');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(planA, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    await enqueueProfileSync(uidA, { ...profileA, programStartDate: '2026-12-29' });
    const rpcGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    let writeCalls = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: mockQuotaStatus, error: null, status: 200 };
      }
      writeCalls += 1;
      return rpcGate.promise;
    });

    let calls!: Promise<unknown>;
    await act(async () => {
      calls = Promise.all([
        storeRef!.syncNow(),
        storeRef!.syncNow(),
        storeRef!.syncNow(),
        storeRef!.syncNow(),
      ]);
    });
    await waitFor(() => expect(writeCalls).toBe(1));

    await act(async () => {
      rpcGate.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
      await calls;
    });

    expect(writeCalls).toBe(1);
    expect(storeRef?.syncBadgeState).toBe('backed_up');
    await closeWorkspaceDb();
    expect(await listOutbox(scopeA)).toHaveLength(0);
  });

  it('R2-A (3 & 4): retires obsolete request across A -> B -> A without replaying unresolved entry before settlement', async () => {
    const { plan: planA, profile: profileA, intake: intakeA } = await seedAccount(scopeA, 'Plan A');
    const { plan: planB, intake: intakeB } = await seedAccount(scopeB, 'Plan B');
    await enqueueProfileSync(uidA, { ...profileA, programStartDate: '2026-12-29' });
    await enqueueProfileSync(uidA, { ...profileA, programStartDate: '2026-12-30' });
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      makeMatchingSnapshot(uid === uidB ? planB : planA, uid === uidB ? intakeB : intakeA)
    );

    const firstEntered = createDeferred<void>();
    const firstRpc = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const dates: unknown[] = [];
    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: mockQuotaStatus, error: null, status: 200 };
      }
      dates.push(((args?.p_profile_data ?? {}) as Record<string, unknown>).programStartDate);
      if (dates.length === 1) {
        firstEntered.resolve();
        return firstRpc.promise;
      }
      return { data: { status: 'ok', sync_version: dates.length + 1 }, error: null, status: 200 };
    });

    renderApp('/settings');
    await firstEntered.promise;
    expect(dates).toEqual(['2026-12-29']);

    // A -> B -> A while first request is still UNRESOLVED
    await act(async () => {
      emitSignIn({ id: uidB, email: 'b@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    await act(async () => {
      emitSignIn({ id: uidA, email: 'a@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidA));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    // Assert BEFORE releasing the first deferred response: zero duplicate replay of 2026-12-29
    // and zero out-of-order dispatch of 2026-12-30!
    expect(dates).toEqual(['2026-12-29']);

    await act(async () => {
      firstRpc.resolve({ data: { status: 'ok', sync_version: 99 }, error: null, status: 200 });
    });
    await waitFor(() => expect(dates).toHaveLength(1));
    expect((await getProfile(scopeA))?.syncVersion).not.toBe(99);

    // Once the unresolved RPC settles (canceled), a subsequent sync can safely proceed
    await act(async () => {
      await storeRef!.syncNow();
    });
    await waitFor(() => expect(dates).toEqual(['2026-12-29', '2026-12-29', '2026-12-30']));
  });

  it('R2-A (5, 6, 7, 8, 9): service-level isStale aborts after listOutbox, before dispatch, during reconcile, before retry, and during stale_version', async () => {
    const { profile } = await seedAccount(scopeA, 'Service Guards');
    await enqueueProfileSync(uidA, profile);

    // 5: stale during listOutbox read
    let stale5 = false;
    const origListOutbox = localWorkspace.listOutbox;
    const listSpy = vi.spyOn(localWorkspace, 'listOutbox').mockImplementationOnce(async (sc) => {
      const rows = await origListOutbox(sc);
      stale5 = true;
      return rows;
    });
    const callRpc5 = vi.fn(async () => ({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 }));
    expect(await flushOutbox(uidA, { callRpc: callRpc5, isStale: () => stale5 })).toEqual({
      state: 'canceled',
    });
    expect(callRpc5).not.toHaveBeenCalled();
    listSpy.mockRestore();

    // 6: stale during dispatch preparation (getProfile)
    let stale6 = false;
    const origGetProfile = localWorkspace.getProfile;
    const profSpy = vi.spyOn(localWorkspace, 'getProfile').mockImplementationOnce(async (sc) => {
      const p = await origGetProfile(sc);
      stale6 = true;
      return p;
    });
    const callRpc6 = vi.fn(async () => ({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 }));
    expect(await flushOutbox(uidA, { callRpc: callRpc6, isStale: () => stale6 })).toEqual({
      state: 'canceled',
    });
    expect(callRpc6).not.toHaveBeenCalled();
    profSpy.mockRestore();

    // 7 & 8: stale during reconcile prevents retry dispatch
    let stale8 = false;
    const callRpc8 = vi.fn(async () => ({
      data: { status: 'pro_lapsed' },
      error: null,
      status: 200,
    }));
    const reconcile8 = vi.fn(async () => {
      stale8 = true;
      return { status: 'active' as const, cached: false };
    });
    expect(
      await flushOutbox(uidA, {
        callRpc: callRpc8,
        reconcile: reconcile8,
        isStale: () => stale8,
      })
    ).toEqual({ state: 'canceled' });
    expect(callRpc8).toHaveBeenCalledTimes(1);
    expect(reconcile8).toHaveBeenCalledTimes(1);

    // 9: stale during stale_version snapshot fetch prevents restore
    let stale9 = false;
    const fetchSnap9 = vi.fn(async () => {
      stale9 = true;
      return { profile: null, plans: [] };
    });
    const restoreSpy = vi.spyOn(localWorkspace, 'restoreCloudWorkspace');
    expect(
      await flushOutbox(uidA, {
        callRpc: async () => ({
          data: { status: 'stale_version', server_sync_version: 5 },
          error: null,
          status: 200,
        }),
        fetchCloudSnapshot: fetchSnap9,
        isStale: () => stale9,
      })
    ).toEqual({ state: 'canceled' });
    expect(restoreSpy).not.toHaveBeenCalled();
    restoreSpy.mockRestore();
  });

  it('R2-A (10, 18): Account B syncs independently while A obsolete RPC is unresolved, and old finally cannot release newer lock', async () => {
    const { profile: profileA } = await seedAccount(scopeA, 'Plan A');
    const { profile: profileB } = await seedAccount(scopeB, 'Plan B');
    const idA1 = await enqueueProfileSync(uidA, profileA);
    await enqueueProfileSync(uidB, profileB);

    const enteredA = createDeferred<void>();
    const gateA = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const enteredA2 = createDeferred<void>();
    const gateA2 = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    let staleA = false;
    try {
      const flushA = flushOutbox(uidA, {
        callRpc: () => {
          enteredA.resolve();
          return gateA.promise;
        },
        isStale: () => staleA,
      });
      await enteredA.promise;

      const flushB = await flushOutbox(uidB, {
        callRpc: async () => ({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 }),
      });
      expect(flushB).toEqual({ state: 'backed_up' });
      expect(await listOutbox(scopeB)).toHaveLength(0);

      // Retire A and verify same unresolved entry is not replayed concurrently
      staleA = true;
      expect(
        await flushOutbox(uidA, {
          callRpc: async () => {
            throw new Error('should not replay unresolved entry');
          },
        })
      ).toEqual({ state: 'pending_sync' });

      // Remove entry 1 and queue entry 2 so a fresh A owner holds activeFlushesByScope
      await localWorkspace.deleteOutboxEntry(idA1);
      await enqueueProfileSync(uidA, { ...profileA, programStartDate: '2027-01-10' });

      let callsA2 = 0;
      const flushA2 = flushOutbox(uidA, {
        callRpc: () => {
          callsA2 += 1;
          enteredA2.resolve();
          return gateA2.promise;
        },
      });
      await enteredA2.promise;
      expect(callsA2).toBe(1);

      // Old A finally runs while A2 is active; must NOT release A2's ownership
      gateA.resolve({ data: { status: 'ok', sync_version: 9 }, error: null, status: 200 });
      expect(await flushA).toEqual({ state: 'canceled' });

      // Duplicate call joins A2 instead of dispatching a new RPC
      const flushA3 = flushOutbox(uidA, {
        callRpc: () => {
          callsA2 += 1;
          return Promise.resolve({ data: { status: 'ok', sync_version: 3 }, error: null, status: 200 });
        },
      });
      gateA2.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
      await Promise.all([flushA2, flushA3]);
      expect(callsA2).toBe(1);
      expect(await listOutbox(scopeA)).toHaveLength(0);
    } finally {
      gateA.resolve({ data: { status: 'ok', sync_version: 9 }, error: null, status: 200 });
      gateA2.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
    }
  });

  it('R2-A (13, 14, 15, 16, 17): coalesces manual/reconnect/visibility triggers and picks up edits queued during active pass', async () => {
    const { plan: planA, profile: profileA, intake } = await seedAccount(scopeA, 'Plan Coalesce');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(planA, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    await enqueueProfileSync(uidA, { ...profileA, programStartDate: '2026-12-29' });
    const firstGate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const dates: unknown[] = [];
    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: mockQuotaStatus, error: null, status: 200 };
      }
      dates.push(((args?.p_profile_data ?? {}) as Record<string, unknown>).programStartDate);
      if (dates.length === 1) return firstGate.promise;
      return { data: { status: 'ok', sync_version: dates.length + 1 }, error: null, status: 200 };
    });

    let p1!: Promise<unknown>;
    await act(async () => {
      p1 = storeRef!.syncNow();
    });
    await waitFor(() => expect(dates).toHaveLength(1));

    // Competing triggers + new edit during active pass
    await act(async () => {
      void storeRef!.syncNow();
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
      await storeRef!.updateProgramStartDate('2026-12-30');
    });
    expect(dates).toHaveLength(1);

    await act(async () => {
      firstGate.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
      await p1;
    });

    await waitFor(() => expect(dates).toEqual(['2026-12-29', '2026-12-30']));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    await closeWorkspaceDb();
    expect(await listOutbox(scopeA)).toHaveLength(0);
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-30');
  });

  it('R2-A (19, 20, 21, 22): delayed ok, 401, 422, and network rejection after retirement leave queue and versions intact', async () => {
    const { profile } = await seedAccount(scopeA, 'Plan Late Resp');

    for (const mode of ['ok', '401', '422', 'reject'] as const) {
      await clearWorkspace(scopeA);
      await saveConfirmedIntake(scopeA, makeIntake('imperial'));
      const entryId = await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
      const rpcEntered = createDeferred<void>();
      const gate = createDeferred<{
        data: unknown;
        error: { message?: string; status?: number } | null;
        status?: number;
      }>();
      let retired = false;
      let calls = 0;
      const promise = flushOutbox(uidA, {
        callRpc: () => {
          calls += 1;
          rpcEntered.resolve();
          return gate.promise;
        },
        isStale: () => retired,
      });
      await rpcEntered.promise;
      expect(calls).toBe(1);
      retired = true;

      if (mode === 'ok') {
        gate.resolve({ data: { status: 'ok', sync_version: 7 }, error: null, status: 200 });
      } else if (mode === '401') {
        gate.resolve({ data: null, error: { message: 'jwt', status: 401 }, status: 401 });
      } else if (mode === '422') {
        gate.resolve({ data: null, error: { message: 'bad', status: 422 }, status: 422 });
      } else {
        gate.reject(new TypeError('offline'));
      }

      expect(await promise).toEqual({ state: 'canceled' });
      const rows = await listOutbox(scopeA);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: entryId, status: 'pending', attempts: 0 });
      expect((await getProfile(scopeA))?.syncVersion ?? 0).toBe(0);
    }
  });

  it('R2-A (23): does not delete an outbox entry whose payload changed while the old version was in flight', async () => {
    const { profile } = await seedAccount(scopeA, 'Plan Modified');
    const entryId = await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
    const rpcEntered = createDeferred<void>();
    const gate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();

    const flushPromise = flushOutbox(uidA, {
      callRpc: () => {
        rpcEntered.resolve();
        return gate.promise;
      },
    });
    await rpcEntered.promise;

    const [existing] = await listOutbox(scopeA);
    await updateOutboxEntry({
      ...existing,
      payload: {
        ...existing.payload,
        profileData: {
          ...((existing.payload.profileData as Record<string, unknown>) ?? {}),
          programStartDate: '2027-01-05',
        },
      },
    });

    gate.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
    await flushPromise;

    await closeWorkspaceDb();
    const after = await listOutbox(scopeA);
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(entryId);
    expect(
      ((after[0]?.payload.profileData as Record<string, unknown>) ?? {}).programStartDate
    ).toBe('2027-01-05');
  });

  it('Section 75 #1 (1, 2, 8): sync-before-sign-out and force sign-out cannot dispatch or sign out under Account B or after SIGNED_OUT', async () => {
    const { plan: planA, profile: profileA, intake: intakeA } = await seedAccount(scopeA, 'Plan A');
    const { plan: planB, intake: intakeB } = await seedAccount(scopeB, 'Plan B');
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      makeMatchingSnapshot(uid === uidB ? planB : planA, uid === uidB ? intakeB : intakeA)
    );

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    const id1 = await enqueueProfileSync(uidA, { ...profileA, programStartDate: '2026-12-29' });
    const id2 = await enqueueProfileSync(uidA, { ...profileA, programStartDate: '2026-12-30' });

    const rpcEntered = createDeferred<void>();
    const firstRpc = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const dispatches: Array<{ activeUser: string | null; date: unknown }> = [];
    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: mockQuotaStatus, error: null, status: 200 };
      }
      dispatches.push({
        activeUser: mockSessionUser?.id ?? null,
        date: ((args?.p_profile_data ?? {}) as Record<string, unknown>).programStartDate,
      });
      if (dispatches.length === 1) {
        rpcEntered.resolve();
        return firstRpc.promise;
      }
      return { data: { status: 'ok', sync_version: 3 }, error: null, status: 200 };
    });

    let signOutPromise!: Promise<{ signedOut: boolean; pendingCount?: number }>;
    act(() => {
      signOutPromise = storeRef!.handleSignOut({ syncFirst: true, force: true });
    });
    await rpcEntered.promise;
    expect(dispatches).toEqual([{ activeUser: uidA, date: '2026-12-29' }]);

    await act(async () => {
      emitSignIn({ id: uidB, email: 'b@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Plan B'));

    await act(async () => {
      firstRpc.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
      const res = await signOutPromise;
      expect(res.signedOut).toBe(false);
    });

    expect(dispatches).toHaveLength(1);
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(storeRef?.userId).toBe(uidB);
    expect(storeRef?.activePlan?.programName).toBe('Plan B');

    await closeWorkspaceDb();
    const rowsA = await listOutbox(scopeA);
    expect(rowsA.map((r) => r.id)).toEqual([id1, id2]);
    expect(rowsA.every((r) => r.status === 'pending')).toBe(true);
  });

  it('Section 75 #3 (15, 16, 17, 18): modified payload during 422, 503, network reject, and stale_version failure is never overwritten', async () => {
    const { profile } = await seedAccount(scopeA, 'Plan Atomic');

    for (const mode of ['422', '503', 'reject', 'stale'] as const) {
      await clearWorkspace(scopeA);
      await saveConfirmedIntake(scopeA, makeIntake('imperial'));
      const entryId = await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
      const rpcEntered = createDeferred<void>();
      const gate = createDeferred<{
        data: unknown;
        error: { message?: string; status?: number } | null;
        status?: number;
      }>();

      const flushPromise = flushOutbox(uidA, {
        callRpc: () => {
          rpcEntered.resolve();
          return gate.promise;
        },
        fetchCloudSnapshot: async () => {
          throw new Error('snapshot failed');
        },
      });
      await rpcEntered.promise;

      const [existing] = await listOutbox(scopeA);
      await updateOutboxEntry({
        ...existing,
        payload: {
          ...existing.payload,
          profileData: {
            ...((existing.payload.profileData as Record<string, unknown>) ?? {}),
            programStartDate: '2027-01-05',
          },
        },
      });

      if (mode === '422') {
        gate.resolve({ data: null, error: { message: 'bad', status: 422 }, status: 422 });
      } else if (mode === '503') {
        gate.resolve({ data: null, error: { message: 'down', status: 503 }, status: 503 });
      } else if (mode === 'reject') {
        gate.reject(new TypeError('network down'));
      } else {
        gate.resolve({ data: { status: 'stale_version', server_sync_version: 5 }, error: null, status: 200 });
      }
      await flushPromise;

      await closeWorkspaceDb();
      const [after] = await listOutbox(scopeA);
      expect(after?.id, mode).toBe(entryId);
      expect(after?.status, mode).toBe('pending');
      expect(after?.attempts, mode).toBe(0);
      expect(
        ((after?.payload.profileData as Record<string, unknown>) ?? {}).programStartDate,
        mode
      ).toBe('2027-01-05');
    }
  });

  it('Section 75 #3 (19, 20): removed entry is never recreated on failure and modified second entry dispatches new payload', async () => {
    const { profile } = await seedAccount(scopeA, 'Plan Live');

    // 19: removed entry remains removed after network rejection
    const removedId = await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
    const entered19 = createDeferred<void>();
    const gate19 = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const p19 = flushOutbox(uidA, {
      callRpc: () => {
        entered19.resolve();
        return gate19.promise;
      },
    });
    await entered19.promise;
    await localWorkspace.deleteOutboxEntry(removedId);
    gate19.reject(new TypeError('network down'));
    await p19;
    await closeWorkspaceDb();
    expect(await listOutbox(scopeA)).toHaveLength(0);

    // 20: modified second entry dispatches its NEW payload (2027-01-06)
    await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
    const idSecond = await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-30' });
    const entered20 = createDeferred<void>();
    const gate20 = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    const dispatchedDates: unknown[] = [];
    const p20 = flushOutbox(uidA, {
      callRpc: async (_fn, args) => {
        dispatchedDates.push(((args?.p_profile_data ?? {}) as Record<string, unknown>).programStartDate);
        if (dispatchedDates.length === 1) {
          entered20.resolve();
          return gate20.promise;
        }
        return { data: { status: 'ok', sync_version: 3 }, error: null, status: 200 };
      },
    });
    await entered20.promise;
    const secondRow = (await listOutbox(scopeA)).find((r) => r.id === idSecond)!;
    await updateOutboxEntry({
      ...secondRow,
      payload: {
        ...secondRow.payload,
        profileData: {
          ...((secondRow.payload.profileData as Record<string, unknown>) ?? {}),
          programStartDate: '2027-01-06',
        },
      },
    });
    gate20.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
    await p20;
    expect(dispatchedDates).toEqual(['2026-12-29', '2027-01-06']);
  });

  it('Section 75 #3 (21): entry changed immediately before outbox.delete during ack stays intact without advancing syncVersion', async () => {
    const { profile } = await seedAccount(scopeA, 'Plan Ack Race');
    const entryId = await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
    const res = await flushOutbox(uidA, {
      callRpc: async () => {
        const target = await localWorkspace.getOutboxEntry(entryId);
        if (target) {
          await updateOutboxEntry({
            ...target,
            payload: {
              ...target.payload,
              profileData: {
                ...((target.payload.profileData as Record<string, unknown>) ?? {}),
                programStartDate: '2027-01-07',
              },
            },
          });
        }
        return { data: { status: 'ok', sync_version: 9 }, error: null, status: 200 };
      },
    });
    expect(res.state).not.toBe('backed_up');
    await closeWorkspaceDb();
    const [after] = await listOutbox(scopeA);
    expect(after?.id).toBe(entryId);
    expect(
      ((after?.payload.profileData as Record<string, unknown>) ?? {}).programStartDate
    ).toBe('2027-01-07');
    expect((await getProfile(scopeA))?.syncVersion ?? 0).toBe(0);
  });

  it('R2-A (24 & 25): normal uninterrupted sync and same-account TOKEN_REFRESHED preserve valid work', async () => {
    const { plan: planA, profile: profileA, intake } = await seedAccount(scopeA, 'Plan Token');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(planA, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    await saveProgramStartDate(scopeA, '2026-12-29');
    await enqueueProfileSync(uidA, { ...profileA, programStartDate: '2026-12-29' });

    const gate = createDeferred<{
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    }>();
    let calls = 0;
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: mockQuotaStatus, error: null, status: 200 };
      }
      calls += 1;
      return gate.promise;
    });

    let p!: Promise<unknown>;
    await act(async () => {
      p = storeRef!.syncNow();
    });
    await waitFor(() => expect(calls).toBe(1));

    act(() => {
      authStateListener?.('TOKEN_REFRESHED', { user: mockSessionUser! });
    });

    await act(async () => {
      gate.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
      await p;
    });

    expect(calls).toBe(1);
    expect(storeRef?.syncBadgeState).toBe('backed_up');
    await closeWorkspaceDb();
    expect(await listOutbox(scopeA)).toHaveLength(0);
    expect((await getProfile(scopeA))?.syncVersion).toBe(2);
  });

  it('Investigation A (A1–A5): revalidates live outbox entry before reconciliation retry and during dispatch preparation', async () => {
    const { profile } = await seedAccount(scopeA, 'Plan Reconcile');

    // A1: payload modified during reconcile must never retry obsolete 2026-12-29
    const idA1 = await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
    const recEnteredA1 = createDeferred<void>();
    const recGateA1 = createDeferred<{ status: 'active'; cached: boolean }>();
    const datesA1: unknown[] = [];
    const pA1 = flushOutbox(uidA, {
      callRpc: async (_fn, args) => {
        datesA1.push(((args?.p_profile_data ?? {}) as Record<string, unknown>).programStartDate);
        return datesA1.length === 1
          ? { data: { status: 'pro_lapsed' }, error: null, status: 200 }
          : { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
      },
      reconcile: () => {
        recEnteredA1.resolve();
        return recGateA1.promise;
      },
    });
    await recEnteredA1.promise;
    const rowA1 = await localWorkspace.getOutboxEntry(idA1);
    await updateOutboxEntry({
      ...rowA1!,
      payload: {
        ...rowA1!.payload,
        profileData: {
          ...((rowA1!.payload.profileData as Record<string, unknown>) ?? {}),
          programStartDate: '2027-01-05',
        },
      },
    });
    recGateA1.resolve({ status: 'active', cached: false });
    await pA1;
    expect(datesA1).toEqual(['2026-12-29']);
    await closeWorkspaceDb();
    const afterA1 = await listOutbox(scopeA);
    expect(afterA1).toHaveLength(1);
    expect(afterA1[0]?.status).toBe('pending');
    expect(
      ((afterA1[0]?.payload.profileData as Record<string, unknown>) ?? {}).programStartDate
    ).toBe('2027-01-05');

    // A2: entry removed during reconcile must never be retried or recreated
    await clearWorkspace(scopeA);
    await saveConfirmedIntake(scopeA, makeIntake('imperial'));
    const idA2 = await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
    const recEnteredA2 = createDeferred<void>();
    const recGateA2 = createDeferred<{ status: 'active'; cached: boolean }>();
    let callsA2 = 0;
    const pA2 = flushOutbox(uidA, {
      callRpc: async () => {
        callsA2 += 1;
        return { data: { status: 'pro_lapsed' }, error: null, status: 200 };
      },
      reconcile: () => {
        recEnteredA2.resolve();
        return recGateA2.promise;
      },
    });
    await recEnteredA2.promise;
    await localWorkspace.deleteOutboxEntry(idA2);
    recGateA2.resolve({ status: 'active', cached: false });
    await pA2;
    expect(callsA2).toBe(1);
    expect(await listOutbox(scopeA)).toHaveLength(0);

    // A3: entry marked dead_letter during reconcile must never be retried
    await clearWorkspace(scopeA);
    await saveConfirmedIntake(scopeA, makeIntake('imperial'));
    const idA3 = await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
    const recEnteredA3 = createDeferred<void>();
    const recGateA3 = createDeferred<{ status: 'active'; cached: boolean }>();
    let callsA3 = 0;
    const pA3 = flushOutbox(uidA, {
      callRpc: async () => {
        callsA3 += 1;
        return { data: { status: 'pro_lapsed' }, error: null, status: 200 };
      },
      reconcile: () => {
        recEnteredA3.resolve();
        return recGateA3.promise;
      },
    });
    await recEnteredA3.promise;
    const rowA3 = await localWorkspace.getOutboxEntry(idA3);
    await updateOutboxEntry({ ...rowA3!, status: 'dead_letter', lastErrorCode: 'http_422' });
    recGateA3.resolve({ status: 'active', cached: false });
    await pA3;
    expect(callsA3).toBe(1);
    expect((await listOutbox(scopeA))[0]?.status).toBe('dead_letter');

    // A4: opType/payload changed during getProfile dispatch preparation prevents stale dispatch
    await clearWorkspace(scopeA);
    await saveConfirmedIntake(scopeA, makeIntake('imperial'));
    const idA4 = await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
    const origGetProfile = localWorkspace.getProfile;
    let mutatedA4 = false;
    const spyA4 = vi.spyOn(localWorkspace, 'getProfile').mockImplementation(async (sc) => {
      const p = await origGetProfile(sc);
      if (!mutatedA4 && sc === scopeA) {
        mutatedA4 = true;
        const row = await localWorkspace.getOutboxEntry(idA4);
        if (row) {
          await updateOutboxEntry({ ...row, opType: 'delete_plan', payload: { planId: 'p-new' } });
        }
      }
      return p;
    });
    const callRpcA4 = vi.fn(async () => ({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 }));
    try {
      await flushOutbox(uidA, { callRpc: callRpcA4 });
      expect(callRpcA4).not.toHaveBeenCalled();
    } finally {
      spyA4.mockRestore();
    }

    // A5: unchanged reconciliation retry succeeds and removes entry
    await clearWorkspace(scopeA);
    await saveConfirmedIntake(scopeA, makeIntake('imperial'));
    await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
    let callsA5 = 0;
    const resA5 = await flushOutbox(uidA, {
      callRpc: async () => {
        callsA5 += 1;
        return callsA5 === 1
          ? { data: { status: 'pro_lapsed' }, error: null, status: 200 }
          : { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
      },
      reconcile: async () => ({ status: 'active', cached: false }),
    });
    expect(callsA5).toBe(2);
    expect(resA5).toEqual({ state: 'backed_up' });
    expect(await listOutbox(scopeA)).toHaveLength(0);
  });

  it('Investigation B (B1 & B2): delayed getSession inside onSignedOutReset cannot reset newly established A or B session', async () => {
    const { plan: planA, intake: intakeA } = await seedAccount(scopeA, 'Plan A');
    const { plan: planB, intake: intakeB } = await seedAccount(scopeB, 'Plan B');
    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      makeMatchingSnapshot(uid === uidB ? planB : planA, uid === uidB ? intakeB : intakeA)
    );

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Plan A'));

    const sessionGate = createDeferred<{
      data: { session: { access_token: string; user: { id: string; email: string } } | null };
      error: null;
    }>();
    const sessionEntered = createDeferred<void>();
    let holdNextSession = false;
    mockGetSessionImpl = () => {
      if (holdNextSession) {
        holdNextSession = false;
        sessionEntered.resolve();
        return sessionGate.promise;
      }
      return Promise.resolve({
        data: {
          session: mockSessionUser
            ? { access_token: `tok-${mockSessionUser.id}`, user: mockSessionUser }
            : null,
        },
        error: null,
      });
    };

    mockSignOut.mockImplementationOnce(async () => {
      holdNextSession = true;
      return { error: null };
    });

    let signOutPromise!: Promise<{ signedOut: boolean; pendingCount?: number }>;
    act(() => {
      signOutPromise = storeRef!.handleSignOut();
    });
    await sessionEntered.promise;

    // B2: switch to B while old sign-out getSession is held
    await act(async () => {
      emitSignIn({ id: uidB, email: 'b@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Plan B'));

    // B1: switch back to a NEW A session
    await act(async () => {
      emitSignIn({ id: uidA, email: 'a@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidA));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    const epochBeforeRelease = storeRef!.workspaceEpoch;
    const pathBeforeRelease = storeRef!.currentPath;

    await act(async () => {
      sessionGate.resolve({ data: { session: null }, error: null });
      await signOutPromise;
    });

    expect(storeRef?.userId).toBe(uidA);
    expect(storeRef?.workspaceStatus).toBe('ready');
    expect(storeRef?.activePlan?.programName).toBe('Plan A');
    expect(storeRef?.workspaceEpoch).toBe(epochBeforeRelease);
    expect(storeRef?.currentPath).toBe(pathBeforeRelease);
  });

  it('Investigation B (B3 & B4): synchronous SIGNED_OUT during normal sign-out returns signedOut=true and preserves local records', async () => {
    const { plan: planA, intake: intakeA } = await seedAccount(scopeA, 'Plan SignOut');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(planA, intakeA));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Plan SignOut'));

    // B3: provider emits SIGNED_OUT synchronously inside signOut()
    mockSignOut.mockImplementationOnce(async () => {
      emitSignOut();
      return { error: null };
    });

    let res!: { signedOut: boolean; pendingCount?: number };
    await act(async () => {
      res = await storeRef!.handleSignOut();
    });

    expect(res).toEqual({ signedOut: true });
    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.currentPath).toBe('/');
    await closeWorkspaceDb();
    expect((await listPlans(scopeA))[0]?.id).toBe(planA.id);
  });

  it('covers conditional outbox cancellation, status mismatch, and transaction abort rollback', async () => {
    const { profile } = await seedAccount(scopeA, 'Plan TxGuard');
    const id = await enqueueProfileSync(uidA, { ...profile, programStartDate: '2026-12-29' });
    const row = (await localWorkspace.getOutboxEntry(id))!;
    const fp = localWorkspace.canonicalOutboxPayload(row.payload);

    // Pre-canceled returns canceled without mutating
    expect(
      await localWorkspace.mutateOutboxEntryIfUnchanged({
        id,
        scope: scopeA,
        opType: row.opType,
        expectedStatus: 'pending',
        expectedPayloadFingerprint: fp,
        patch: { attempts: 3 },
        isCanceled: () => true,
      })
    ).toBe('canceled');
    expect(
      await localWorkspace.commitOutboxAckTransaction({
        id,
        scope: scopeA,
        opType: row.opType,
        expectedPayloadFingerprint: fp,
        isCanceled: () => true,
      })
    ).toBe('canceled');

    // opType mismatch returns stale_entry without mutating
    expect(
      await localWorkspace.mutateOutboxEntryIfUnchanged({
        id,
        scope: scopeA,
        opType: 'delete_plan',
        expectedStatus: 'pending',
        expectedPayloadFingerprint: fp,
        patch: { status: 'dead_letter' },
      })
    ).toBe('stale_entry');
    expect(
      await localWorkspace.commitOutboxAckTransaction({
        id,
        scope: scopeA,
        opType: 'delete_plan',
        expectedPayloadFingerprint: fp,
      })
    ).toBe('stale_entry');

    // Transaction abort rolls back safely
    const origPut = IDBObjectStore.prototype.put;
    const abortSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
      this: IDBObjectStore,
      value,
      key
    ) {
      if (this.name === 'outbox') {
        this.transaction.abort();
        throw new DOMException('Aborted', 'AbortError');
      }
      return origPut.call(this, value, key);
    });
    try {
      await expect(
        localWorkspace.mutateOutboxEntryIfUnchanged({
          id,
          scope: scopeA,
          opType: row.opType,
          expectedStatus: 'pending',
          expectedPayloadFingerprint: fp,
          patch: { attempts: 5 },
        })
      ).rejects.toThrow();
    } finally {
      abortSpy.mockRestore();
    }
    const survived = await localWorkspace.getOutboxEntry(id);
    expect(survived).toMatchObject({ id, status: 'pending', attempts: 0 });
  });
});
