import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import * as localWorkspace from '../../services/localWorkspace.ts';
import {
  clearWorkspace,
  closeWorkspaceDb,
  enqueueOutbox,
  getProfile,
  listOutbox,
  listPlans,
  listScopeExerciseLogs,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  saveIntakeDraft,
  updateOutboxEntry,
  type CloudPlanRow,
  type CloudProfileRow,
} from '../../services/localWorkspace.ts';
import { enqueueProfileSync } from '../../services/syncOutbox.ts';
import {
  makeAccountPlan,
  makeCloudSnapshot,
  makeIntake,
} from '../../test/workoutFixtures.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';

let mockSessionUser: { id: string; email: string } | null = null;
const mockFetchCloudSnapshot = vi.fn<
  (uid: string) => Promise<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>
>();
const mockFlushOutbox = vi.fn(async () => ({ state: 'pending_sync' as const }));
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
    rpc: async () => ({
      data: {
        status: 'active',
        remaining_plans: 3,
        reserved_plans: 0,
        period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        cancel_at_period_end: false,
        has_active_cloud_data: true,
        active_plan_activated_at: new Date().toISOString(),
      },
      error: null,
    }),
  }),
}));

vi.mock('../../services/syncOutbox.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/syncOutbox.ts')>();
  return {
    ...actual,
    fetchCloudWorkspaceSnapshot: (uid: string) => mockFetchCloudSnapshot(uid),
    flushOutbox: () => mockFlushOutbox(),
  };
});

describe('B12-03B-R1: Restore cancellation and confirmation integrity', () => {
  const uid = 'u-pro';
  const scope = `users/${uid}` as const;
  const uidB = 'u-other';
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

  function renderApp(initialPath = '/') {
    window.history.pushState({}, '', initialPath);
    return render(
      <AppStoreProvider>
        <StoreSpy />
        <App />
      </AppStoreProvider>
    );
  }

  function emitSignOut() {
    mockSessionUser = null;
    authStateListener?.('SIGNED_OUT', null);
  }

  function emitSignIn(user: { id: string; email: string }) {
    mockSessionUser = user;
    authStateListener?.('SIGNED_IN', { user });
  }

  async function seedLocalPlanWithLog(
    targetScope: `users/${string}`,
    name: string,
    draftWeightKg?: number
  ) {
    const plan = makeAccountPlan(name, 'free_copy_paste');
    const profile = await saveConfirmedIntake(targetScope, makeIntake('imperial'));
    await saveAndActivatePlan(targetScope, plan);
    if (draftWeightKg !== undefined) {
      await saveIntakeDraft(targetScope, { weightKg: draftWeightKg });
    }
    await saveExerciseLog({
      scope: targetScope,
      planId: plan.id,
      weekNumber: 1,
      exerciseId: plan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '8', weightUnit: 'imperial' }],
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
    return { plan, profile };
  }

  beforeEach(async () => {
    unhandled.length = 0;
    nodeProc.on('unhandledRejection', onUnhandled);
    mockSessionUser = { id: uid, email: 'pro@example.com' };
    const cloudA = makeCloudSnapshot('Cloud plan');
    const cloudB = makeCloudSnapshot('Cloud plan B');
    mockFetchCloudSnapshot.mockReset();
    mockFetchCloudSnapshot.mockImplementation((targetUid) =>
      Promise.resolve(targetUid === uidB ? cloudB : cloudA)
    );
    mockFlushOutbox.mockReset();
    mockFlushOutbox.mockResolvedValue({ state: 'pending_sync' as const });
    mockSignOut.mockClear();
    authStateListener = null;
    storeRef = null;
    await clearWorkspace(scope);
    await clearWorkspace(scopeB);
  });

  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 15));
    expect(unhandled).toHaveLength(0);
    nodeProc.off('unhandledRejection', onUnhandled);
    vi.restoreAllMocks();
  });

  it('R1-01: aborts automatic restore into empty workspace when SIGNED_OUT fires on profiles.delete', async () => {
    let hooked = false;
    const origDelete = IDBObjectStore.prototype.delete;
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
      this: IDBObjectStore,
      key
    ) {
      const req = origDelete.call(this, key);
      if (!hooked && this.name === 'profiles' && key === scope) {
        hooked = true;
        emitSignOut();
      }
      return req;
    });

    try {
      renderApp('/');
      await waitFor(() => expect(hooked).toBe(true));
      await waitFor(() => expect(storeRef?.ready).toBe(true));
    } finally {
      deleteSpy.mockRestore();
    }

    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activeScope).toBeNull();
    expect(storeRef?.activePlan).toBeNull();
    await closeWorkspaceDb();
    expect(await listPlans(scope)).toHaveLength(0);
    expect(await getProfile(scope)).toBeUndefined();
  });

  it('R1-02: aborts confirmed restore and keeps signed-out store empty when SIGNED_OUT fires on profiles.delete', async () => {
    const { plan: localPlan } = await seedLocalPlanWithLog(scope, 'Local', 95);
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    const prompt = await storeRef!.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;

    let hooked = false;
    const origDelete = IDBObjectStore.prototype.delete;
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
      this: IDBObjectStore,
      key
    ) {
      const req = origDelete.call(this, key);
      if (!hooked && this.name === 'profiles' && key === scope) {
        hooked = true;
        emitSignOut();
      }
      return req;
    });

    let result: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    try {
      await act(async () => {
        result = await storeRef!.restoreFromCloud({
          confirmationToken: prompt.confirmationToken,
        });
      });
    } finally {
      deleteSpy.mockRestore();
    }

    expect(hooked).toBe(true);
    expect(result!.status).toBe('blocked');
    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activeScope).toBeNull();
    expect(storeRef?.activePlan).toBeNull();
    expect(storeRef?.syncBadgeState).toBe('local_only');

    await closeWorkspaceDb();
    expect((await listPlans(scope)).map((p) => p.id)).toEqual([localPlan.id]);
    expect((await getProfile(scope))?.intakeDraft?.weightKg).toBe(95);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
  });

  it('aborts automatic restore on A -> B switch during profiles.delete', async () => {
    await seedLocalPlanWithLog(scopeB, 'B Local Plan');
    let hooked = false;
    const origDelete = IDBObjectStore.prototype.delete;
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
      this: IDBObjectStore,
      key
    ) {
      const req = origDelete.call(this, key);
      if (!hooked && this.name === 'profiles' && key === scope) {
        hooked = true;
        emitSignIn({ id: uidB, email: 'other@example.com' });
      }
      return req;
    });

    try {
      renderApp('/');
      await waitFor(() => expect(hooked).toBe(true));
      await waitFor(() => expect(storeRef?.userId).toBe(uidB));
      await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    } finally {
      deleteSpy.mockRestore();
    }

    expect(storeRef?.activePlan?.programName).toBe('B Local Plan');
    await closeWorkspaceDb();
    expect(await listPlans(scope)).toHaveLength(0);
    expect((await listPlans(scopeB)).map((p) => p.programName)).toEqual(['B Local Plan']);
  });

  it('aborts confirmed restore on A -> B switch during profiles.delete', async () => {
    await seedLocalPlanWithLog(scope, 'Local A');
    await seedLocalPlanWithLog(scopeB, 'Local B');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    const prompt = await storeRef!.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;

    let hooked = false;
    const origDelete = IDBObjectStore.prototype.delete;
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
      this: IDBObjectStore,
      key
    ) {
      const req = origDelete.call(this, key);
      if (!hooked && this.name === 'profiles' && key === scope) {
        hooked = true;
        emitSignIn({ id: uidB, email: 'other@example.com' });
      }
      return req;
    });

    let result: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    try {
      await act(async () => {
        result = await storeRef!.restoreFromCloud({
          confirmationToken: prompt.confirmationToken,
        });
      });
    } finally {
      deleteSpy.mockRestore();
    }

    expect(result!.status).toBe('blocked');
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Local B'));
    await closeWorkspaceDb();
    expect((await listPlans(scope)).map((p) => p.programName)).toEqual(['Local A']);
    expect((await listPlans(scopeB)).map((p) => p.programName)).toEqual(['Local B']);
  });

  it('aborts confirmed restore on rapid A -> B -> A transition during write', async () => {
    await seedLocalPlanWithLog(scope, 'Local A');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    const prompt = await storeRef!.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;

    let hooked = false;
    const origDelete = IDBObjectStore.prototype.delete;
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
      this: IDBObjectStore,
      key
    ) {
      const req = origDelete.call(this, key);
      if (!hooked && this.name === 'profiles' && key === scope) {
        hooked = true;
        emitSignIn({ id: uidB, email: 'other@example.com' });
        emitSignIn({ id: uid, email: 'pro@example.com' });
      }
      return req;
    });

    let result: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    try {
      await act(async () => {
        result = await storeRef!.restoreFromCloud({
          confirmationToken: prompt.confirmationToken,
        });
      });
    } finally {
      deleteSpy.mockRestore();
    }

    expect(result!.status).toBe('blocked');
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await closeWorkspaceDb();
    expect((await listPlans(scope)).map((p) => p.programName)).toEqual(['Local A']);
  });

  it('aborts confirmed restore when SIGNED_OUT fires during transaction reads and writes', async () => {
    await seedLocalPlanWithLog(scope, 'Local Read Guard');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    const p1 = await storeRef!.restoreFromCloud();
    expect(p1.status).toBe('needs_confirmation');
    if (p1.status !== 'needs_confirmation') return;

    // Interrupt during transaction write (plans.put)
    let writeHooked = false;
    const origPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
      key
    ) {
      const req = origPut.call(this, value, key);
      if (!writeHooked && this.name === 'plans') {
        writeHooked = true;
        emitSignOut();
      }
      return req;
    });

    let writeResult: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    try {
      await act(async () => {
        writeResult = await storeRef!.restoreFromCloud({
          confirmationToken: p1.confirmationToken,
        });
      });
    } finally {
      putSpy.mockRestore();
    }

    expect(writeHooked).toBe(true);
    expect(writeResult!.status).toBe('blocked');
    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activePlan).toBeNull();
    await closeWorkspaceDb();
    expect((await listPlans(scope)).map((p) => p.programName)).toEqual(['Local Read Guard']);
  });

  it('R1-03: rejects stale confirmation when pending outbox payload changes with same ID', async () => {
    const { plan: localPlan, profile } = await seedLocalPlanWithLog(scope, 'Local Pending');
    await enqueueProfileSync(uid, profile);

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    const prompt = await storeRef!.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;

    const [entry] = await listOutbox(scope);
    expect(entry?.id).toBeDefined();
    await updateOutboxEntry({
      ...entry,
      payload: {
        ...entry.payload,
        profileData: {
          ...((entry.payload.profileData as Record<string, unknown>) ?? {}),
          programStartDate: '2026-12-30',
        },
      },
    });

    let res: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    await act(async () => {
      res = await storeRef!.restoreFromCloud({
        confirmationToken: prompt.confirmationToken,
      });
    });

    expect(res!).toMatchObject({ status: 'blocked', reason: 'concurrent_local_edit' });
    await closeWorkspaceDb();
    expect((await listPlans(scope)).map((p) => p.id)).toEqual([localPlan.id]);
    const [afterEntry] = await listOutbox(scope);
    expect(
      (afterEntry?.payload.profileData as Record<string, unknown>)?.programStartDate
    ).toBe('2026-12-30');
  });

  it('R1-03: rejects stale confirmation when dead-letter outbox payload changes with same ID', async () => {
    const { plan: localPlan } = await seedLocalPlanWithLog(scope, 'Local Dead Letter');
    await enqueueOutbox({
      scope,
      opType: 'upsert_profile',
      payload: { profileData: { programStartDate: '2026-12-01' } },
      status: 'dead_letter',
      attempts: 5,
      nextRetryAt: null,
      lastErrorCode: 'http_400',
      createdAt: '2026-12-01T00:00:00.000Z',
    });

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    const prompt = await storeRef!.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;

    const [entry] = await listOutbox(scope);
    await updateOutboxEntry({
      ...entry,
      payload: { profileData: { programStartDate: '2026-12-31' } },
    });

    let res: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    await act(async () => {
      res = await storeRef!.restoreFromCloud({
        confirmationToken: prompt.confirmationToken,
      });
    });

    expect(res!).toMatchObject({ status: 'blocked', reason: 'concurrent_local_edit' });
    await closeWorkspaceDb();
    expect((await listPlans(scope)).map((p) => p.id)).toEqual([localPlan.id]);
    const [afterEntry] = await listOutbox(scope);
    expect(
      (afterEntry?.payload.profileData as Record<string, unknown>)?.programStartDate
    ).toBe('2026-12-31');
  });

  it('supports transaction abort rollback, rejects token reuse, and allows fresh retry after cancellation', async () => {
    const { plan: localPlan } = await seedLocalPlanWithLog(scope, 'Local Retry');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    // Explicit abort during plans.put rolls back cleanly
    const pAbort = await storeRef!.restoreFromCloud();
    expect(pAbort.status).toBe('needs_confirmation');
    if (pAbort.status !== 'needs_confirmation') return;

    const origPut = IDBObjectStore.prototype.put;
    let aborted = false;
    const abortSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
      key
    ) {
      if (!aborted && this.name === 'plans') {
        aborted = true;
        this.transaction.abort();
        throw new DOMException('Aborted', 'AbortError');
      }
      return origPut.call(this, value, key);
    });

    let abortRes: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    try {
      await act(async () => {
        abortRes = await storeRef!.restoreFromCloud({
          confirmationToken: pAbort.confirmationToken,
        });
      });
    } finally {
      abortSpy.mockRestore();
    }
    expect(abortRes!.status).toBe('failed');
    await closeWorkspaceDb();
    expect((await listPlans(scope)).map((p) => p.id)).toEqual([localPlan.id]);

    // Old token cannot be reused
    let reuseRes: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    await act(async () => {
      reuseRes = await storeRef!.restoreFromCloud({
        confirmationToken: pAbort.confirmationToken,
      });
    });
    expect(reuseRes!).toMatchObject({ status: 'blocked', reason: 'confirmation_invalid' });

    // Fresh confirmation succeeds and preserves exercise logs
    const pFresh = await storeRef!.restoreFromCloud();
    expect(pFresh.status).toBe('needs_confirmation');
    if (pFresh.status !== 'needs_confirmation') return;

    let okRes: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    await act(async () => {
      okRes = await storeRef!.restoreFromCloud({
        confirmationToken: pFresh.confirmationToken,
      });
    });
    expect(okRes!).toEqual({ status: 'restored' });
    expect(storeRef?.syncBadgeState).toBe('backed_up');
    await closeWorkspaceDb();
    expect((await listPlans(scope)).map((p) => p.programName)).toEqual(['Cloud plan']);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
  });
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

describe('B12-03B-R1 final corrections: R1-04 ownership and R1-05 post-commit recovery', () => {
  const uidA = 'u-pro';
  const scopeA = `users/${uidA}` as const;
  const uidB = 'u-other';
  const scopeB = `users/${uidB}` as const;
  let storeRef: AppStoreContextValue | null = null;
  let cloudA: { profile: CloudProfileRow | null; plans: CloudPlanRow[] };
  let cloudB: { profile: CloudProfileRow | null; plans: CloudPlanRow[] };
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

  function emitSignOut() {
    mockSessionUser = null;
    authStateListener?.('SIGNED_OUT', null);
  }

  function emitSignIn(user: { id: string; email: string }) {
    mockSessionUser = user;
    authStateListener?.('SIGNED_IN', { user });
  }

  async function seedLocalPlanWithLog(
    targetScope: `users/${string}`,
    name: string,
    draftWeightKg?: number
  ) {
    const plan = makeAccountPlan(name, 'free_copy_paste');
    const profile = await saveConfirmedIntake(targetScope, makeIntake('imperial'));
    await saveAndActivatePlan(targetScope, plan);
    if (draftWeightKg !== undefined) {
      await saveIntakeDraft(targetScope, { weightKg: draftWeightKg });
    }
    await saveExerciseLog({
      scope: targetScope,
      planId: plan.id,
      weekNumber: 1,
      exerciseId: plan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '8', weightUnit: 'imperial' }],
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
    return { plan, profile };
  }

  beforeEach(async () => {
    unhandled.length = 0;
    nodeProc.on('unhandledRejection', onUnhandled);
    mockSessionUser = { id: uidA, email: 'pro@example.com' };
    cloudA = makeCloudSnapshot('Cloud plan');
    cloudB = makeCloudSnapshot('Cloud plan B');
    mockFetchCloudSnapshot.mockReset();
    mockFetchCloudSnapshot.mockImplementation((targetUid) =>
      Promise.resolve(targetUid === uidB ? cloudB : cloudA)
    );
    mockFlushOutbox.mockReset();
    mockFlushOutbox.mockResolvedValue({ state: 'pending_sync' as const });
    mockSignOut.mockClear();
    authStateListener = null;
    storeRef = null;
    await clearWorkspace(scopeA);
    await clearWorkspace(scopeB);
  });

  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 15));
    expect(unhandled).toHaveLength(0);
    nodeProc.off('unhandledRejection', onUnhandled);
    vi.restoreAllMocks();
  });

  it('R1-04 (1): Account B restores immediately in Settings UI while Account A fetch is unresolved', async () => {
    await seedLocalPlanWithLog(scopeA, 'Local A');
    await seedLocalPlanWithLog(scopeB, 'Local B');
    const deferredA = createDeferred<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>();

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    mockFetchCloudSnapshot.mockImplementation((targetUid) =>
      targetUid === uidA ? deferredA.promise : Promise.resolve(cloudB)
    );

    let promiseA!: Promise<Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>>;
    await act(async () => {
      promiseA = storeRef!.restoreFromCloud();
    });

    await act(async () => {
      emitSignIn({ id: uidB, email: 'other@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    const restoreBtn = await screen.findByRole('button', { name: 'Restore from Cloud' });
    fireEvent.click(restoreBtn);

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Overwrite Local Data' })).toBeInTheDocument()
    );
    expect(screen.queryByText(/already in progress/i)).not.toBeInTheDocument();

    deferredA.resolve(cloudA);
    const resA = await promiseA;
    expect(resA.status).toBe('blocked');
    expect(resA).toMatchObject({ reason: 'confirmation_invalid' });

    fireEvent.click(screen.getByRole('button', { name: 'Overwrite Local Data' }));
    await waitFor(() => {
      expect(screen.getByText('Restored latest plans from cloud backup.')).toBeInTheDocument();
      expect(storeRef?.userId).toBe(uidB);
      expect(storeRef?.activePlan?.programName).toBe('Cloud plan B');
    });
    const restoredId = (await getProfile(scopeB))?.activePlanId;
    expect((await listPlans(scopeB)).find(plan => plan.id === restoredId)?.programName).toBe('Cloud plan B');
    expect((await listPlans(scopeA)).map(plan => plan.programName)).toEqual(['Local A']);
  });

  it('R1-04 (2): cancelPendingRestore allows immediate fresh same-account restore while old fetch is unresolved', async () => {
    await seedLocalPlanWithLog(scopeA, 'Local A');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    const deferredOld = createDeferred<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>();
    let callCount = 0;
    mockFetchCloudSnapshot.mockImplementation(() => {
      callCount += 1;
      return callCount === 1 ? deferredOld.promise : Promise.resolve(cloudA);
    });

    let oldPromise!: Promise<Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>>;
    await act(async () => {
      oldPromise = storeRef!.restoreFromCloud();
      await waitFor(() => expect(callCount).toBe(1));
    });

    act(() => {
      storeRef!.cancelPendingRestore();
    });

    let freshRes!: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    await act(async () => {
      freshRes = await storeRef!.restoreFromCloud();
    });
    expect(freshRes.status).toBe('needs_confirmation');

    deferredOld.resolve(cloudA);
    const oldRes = await oldPromise;
    expect(oldRes).toMatchObject({ status: 'blocked', reason: 'confirmation_invalid' });
  });

  it('R1-04 (3 & 5): old request resolving cannot corrupt newer active op or release its ownership', async () => {
    await seedLocalPlanWithLog(scopeA, 'Local A');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    const deferredOld = createDeferred<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>();
    const deferredNew = createDeferred<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>();
    let callCount = 0;
    mockFetchCloudSnapshot.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) return deferredOld.promise;
      if (callCount === 2) return deferredNew.promise;
      return Promise.resolve(cloudA);
    });

    let oldPromise!: Promise<Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>>;
    await act(async () => {
      oldPromise = storeRef!.restoreFromCloud();
      await waitFor(() => expect(callCount).toBe(1));
    });

    act(() => {
      storeRef!.cancelPendingRestore();
    });

    let newPromise!: Promise<Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>>;
    await act(async () => {
      newPromise = storeRef!.restoreFromCloud();
      await waitFor(() => expect(callCount).toBe(2));
    });

    // Resolve old while new is still active
    await act(async () => {
      deferredOld.resolve(cloudA);
      await oldPromise;
    });

    // Duplicate click against genuinely active newer op must still be blocked as in_progress
    const dupRes = await storeRef!.restoreFromCloud();
    expect(dupRes).toMatchObject({ status: 'blocked', reason: 'in_progress' });

    // Newer op resolves cleanly with a usable confirmation
    await act(async () => {
      deferredNew.resolve(cloudA);
    });
    const newRes = await newPromise;
    expect(newRes.status).toBe('needs_confirmation');
    expect(storeRef?.activePlan?.programName).toBe('Local A');
  });

  it('R1-04 (4): old request rejecting cannot affect newer active operation or state', async () => {
    await seedLocalPlanWithLog(scopeA, 'Local A');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    const deferredOld = createDeferred<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>();
    const deferredNew = createDeferred<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>();
    let callCount = 0;
    mockFetchCloudSnapshot.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) return deferredOld.promise;
      if (callCount === 2) return deferredNew.promise;
      return Promise.resolve(cloudA);
    });

    let oldPromise!: Promise<Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>>;
    await act(async () => {
      oldPromise = storeRef!.restoreFromCloud();
      await waitFor(() => expect(callCount).toBe(1));
    });

    act(() => {
      storeRef!.cancelPendingRestore();
    });

    let newPromise!: Promise<Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>>;
    await act(async () => {
      newPromise = storeRef!.restoreFromCloud();
      await waitFor(() => expect(callCount).toBe(2));
    });

    await act(async () => {
      deferredOld.reject(new Error('network down'));
      const oldRes = await oldPromise;
      expect(oldRes).toMatchObject({ status: 'blocked', reason: 'confirmation_invalid' });
    });

    // Newer op still owns the slot
    const dupRes = await storeRef!.restoreFromCloud();
    expect(dupRes).toMatchObject({ status: 'blocked', reason: 'in_progress' });

    await act(async () => {
      deferredNew.resolve(cloudA);
    });
    const newRes = await newPromise;
    expect(newRes.status).toBe('needs_confirmation');
    expect(storeRef?.syncBadgeState).not.toBe('paused_needs_reauth');
  });

  it('R1-04 (6): duplicate request against a genuinely active operation is blocked as in_progress', async () => {
    await seedLocalPlanWithLog(scopeA, 'Local A');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    const deferred = createDeferred<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>();
    mockFetchCloudSnapshot.mockImplementation(() => deferred.promise);

    let firstPromise!: Promise<Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>>;
    await act(async () => {
      firstPromise = storeRef!.restoreFromCloud();
    });

    const dup = await storeRef!.restoreFromCloud();
    expect(dup).toMatchObject({ status: 'blocked', reason: 'in_progress' });

    await act(async () => {
      deferred.resolve(cloudA);
    });
    expect((await firstPromise).status).toBe('needs_confirmation');
  });

  it('R1-04 (7 & 8): A -> B -> A ignores delayed original response and rejects stale confirmation tokens', async () => {
    await seedLocalPlanWithLog(scopeA, 'Local A');
    await seedLocalPlanWithLog(scopeB, 'Local B');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    const promptA = await storeRef!.restoreFromCloud();
    expect(promptA.status).toBe('needs_confirmation');
    if (promptA.status !== 'needs_confirmation') return;

    const deferredOld = createDeferred<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>();
    let oldFetchStarted = false;
    mockFetchCloudSnapshot.mockImplementation((targetUid) => {
      if (!oldFetchStarted && targetUid === uidA) {
        oldFetchStarted = true;
        return deferredOld.promise;
      }
      return Promise.resolve(targetUid === uidB ? cloudB : cloudA);
    });

    let delayedA!: Promise<Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>>;
    await act(async () => {
      delayedA = storeRef!.restoreFromCloud();
      await waitFor(() => expect(oldFetchStarted).toBe(true));
    });

    await act(async () => {
      emitSignIn({ id: uidB, email: 'other@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await act(async () => {
      emitSignIn({ id: uidA, email: 'pro@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidA));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    // Stale token from before switch must be invalid
    mockFetchCloudSnapshot.mockImplementation(() => Promise.resolve(cloudA));
    const staleTokenRes = await storeRef!.restoreFromCloud({
      confirmationToken: promptA.confirmationToken,
    });
    expect(staleTokenRes).toMatchObject({ status: 'blocked', reason: 'confirmation_invalid' });

    // Resolving delayed original request after returning to A must not mutate state
    await act(async () => {
      deferredOld.resolve(cloudA);
      const delayedRes = await delayedA;
      expect(delayedRes).toMatchObject({ status: 'blocked', reason: 'confirmation_invalid' });
    });
    expect(storeRef?.activePlan?.programName).toBe('Local A');
  });

  it('R1-05 (9): confirmed restore committing immediately before SIGNED_OUT returns committed_account_changed', async () => {
    await seedLocalPlanWithLog(scopeA, 'Before');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    const prompt = await storeRef!.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;

    let hooked = false;
    const origPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
      key
    ) {
      const req = origPut.call(this, value, key);
      if (
        !hooked &&
        this.name === 'meta' &&
        (value as { scope?: string } | null)?.scope === scopeA
      ) {
        hooked = true;
        this.transaction.addEventListener('complete', () => emitSignOut(), { once: true });
      }
      return req;
    });

    let result!: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    try {
      await act(async () => {
        result = await storeRef!.restoreFromCloud({
          confirmationToken: prompt.confirmationToken,
        });
      });
    } finally {
      putSpy.mockRestore();
    }

    expect(hooked).toBe(true);
    expect(result.status).toBe('committed_account_changed');
    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.activePlan).toBeNull();
    await closeWorkspaceDb();
    expect((await listPlans(scopeA)).map((p) => p.programName)).toEqual(['Cloud plan']);
  });

  it('R1-05 (10): direct manual restore committing before A -> B switch returns committed_account_changed', async () => {
    await seedLocalPlanWithLog(scopeB, 'Local B');
    // Start A offline/failed so automatic restore doesn't fill empty workspace
    mockFetchCloudSnapshot.mockRejectedValueOnce(new Error('offline'));
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    mockFetchCloudSnapshot.mockImplementation((targetUid) =>
      Promise.resolve(targetUid === uidB ? cloudB : cloudA)
    );

    let hooked = false;
    const origPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
      key
    ) {
      const req = origPut.call(this, value, key);
      if (
        !hooked &&
        this.name === 'meta' &&
        (value as { scope?: string } | null)?.scope === scopeA
      ) {
        hooked = true;
        this.transaction.addEventListener(
          'complete',
          () => emitSignIn({ id: uidB, email: 'other@example.com' }),
          { once: true }
        );
      }
      return req;
    });

    let result!: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    try {
      await act(async () => {
        result = await storeRef!.restoreFromCloud();
      });
    } finally {
      putSpy.mockRestore();
    }

    expect(hooked).toBe(true);
    expect(result.status).toBe('committed_account_changed');
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    expect(storeRef?.activePlan?.programName).toBe('Local B');
    await closeWorkspaceDb();
    expect((await listPlans(scopeA)).map((p) => p.programName)).toEqual(['Cloud plan']);
  });

  it('R1-05 (11, 13, 14, 15): confirmed restore with post-commit getProfile failure shows truthful error and retries locally without cloud fetch', async () => {
    await seedLocalPlanWithLog(scopeA, 'Before');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    const restoreBtn = screen.getByRole('button', { name: 'Restore from Cloud' });
    fireEvent.click(restoreBtn);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Overwrite Local Data' })).toBeInTheDocument()
    );

    const fetchCallsBeforeConfirm = mockFetchCloudSnapshot.mock.calls.length;
    const origGetProfile = localWorkspace.getProfile;
    let remainingFailures = 2;
    const getProfileSpy = vi.spyOn(localWorkspace, 'getProfile').mockImplementation((sc) => {
      if (sc === scopeA && remainingFailures > 0) {
        remainingFailures -= 1;
        return Promise.reject(new Error('IDB read failed after commit'));
      }
      return origGetProfile(sc);
    });
    const restoreSpy = vi.spyOn(localWorkspace, 'restoreCloudWorkspace');

    try {
      fireEvent.click(screen.getByRole('button', { name: 'Overwrite Local Data' }));
      await waitFor(() => expect(storeRef?.workspaceStatus).toBe('error'));
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(/restored/i);
      expect(alert).not.toHaveTextContent(/local data was kept/i);
      expect(storeRef?.activePlan).toBeNull();
      expect(restoreSpy).toHaveBeenCalledTimes(1);

      const fetchCallsAfterConfirm = mockFetchCloudSnapshot.mock.calls.length;
      expect(fetchCallsAfterConfirm).toBe(fetchCallsBeforeConfirm + 1);

      // First Retry fails again -> stays in error state and remains recoverable
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(remainingFailures).toBe(0));
      await waitFor(() => expect(storeRef?.workspaceStatus).toBe('error'));
      expect(screen.getByRole('alert')).toHaveTextContent(/restored/i);
      expect(restoreSpy).toHaveBeenCalledTimes(1);
      expect(mockFetchCloudSnapshot.mock.calls.length).toBe(fetchCallsAfterConfirm);

      // Second Retry succeeds directly from IndexedDB without cloud fetch or restore
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
      expect(storeRef?.activePlan?.programName).toBe('Cloud plan');
      expect(restoreSpy).toHaveBeenCalledTimes(1);
      expect(mockFetchCloudSnapshot.mock.calls.length).toBe(fetchCallsAfterConfirm);
    } finally {
      getProfileSpy.mockRestore();
      restoreSpy.mockRestore();
    }
  });

  it('R1-05 (12): direct manual restore with post-commit hydration failure returns committed_reload_failed', async () => {
    mockFetchCloudSnapshot.mockRejectedValueOnce(new Error('offline'));
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    mockFetchCloudSnapshot.mockImplementation((targetUid) =>
      Promise.resolve(targetUid === uidB ? cloudB : cloudA)
    );

    const origGetProfile = localWorkspace.getProfile;
    const getProfileSpy = vi
      .spyOn(localWorkspace, 'getProfile')
      .mockRejectedValueOnce(new Error('read failed'));

    try {
      let res!: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
      await act(async () => {
        res = await storeRef!.restoreFromCloud();
      });
      expect(res.status).toBe('committed_reload_failed');
      expect(res).toMatchObject({ message: expect.stringMatching(/restored/i) });
      expect(storeRef?.workspaceStatus).toBe('error');
      expect(storeRef?.activePlan).toBeNull();
      await closeWorkspaceDb();
      expect((await listPlans(scopeA)).map((p) => p.programName)).toEqual(['Cloud plan']);
      // Restore spy before retry
      getProfileSpy.mockImplementation((sc) => origGetProfile(sc));
      await act(async () => {
        await storeRef!.retryWorkspaceLoad();
      });
      expect(storeRef?.workspaceStatus).toBe('ready');
      expect(storeRef?.activePlan?.programName).toBe('Cloud plan');
    } finally {
      getProfileSpy.mockRestore();
    }
  });

  it('R1-05 (16): pre-commit transaction abort still preserves local records after DB reopen', async () => {
    const { plan: localPlan } = await seedLocalPlanWithLog(scopeA, 'Pre-Commit Local');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    const prompt = await storeRef!.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;

    const origPut = IDBObjectStore.prototype.put;
    let aborted = false;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
      key
    ) {
      if (!aborted && this.name === 'plans') {
        aborted = true;
        this.transaction.abort();
        throw new DOMException('Aborted', 'AbortError');
      }
      return origPut.call(this, value, key);
    });

    let res!: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    try {
      await act(async () => {
        res = await storeRef!.restoreFromCloud({
          confirmationToken: prompt.confirmationToken,
        });
      });
    } finally {
      putSpy.mockRestore();
    }

    expect(res.status).toBe('failed');
    expect(storeRef?.workspaceStatus).toBe('ready');
    await closeWorkspaceDb();
    expect((await listPlans(scopeA)).map((p) => p.id)).toEqual([localPlan.id]);
  });

  it('R1-05 (17): interruption during profiles.get read inside readwrite transaction aborts cleanly', async () => {
    const { plan: localPlan } = await seedLocalPlanWithLog(scopeA, 'Local Read Abort');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    const prompt = await storeRef!.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;

    let hooked = false;
    const origGet = IDBObjectStore.prototype.get;
    const getSpy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore,
      key
    ) {
      const req = origGet.call(this, key);
      if (!hooked && this.name === 'profiles' && this.transaction.mode === 'readwrite' && key === scopeA) {
        hooked = true;
        emitSignOut();
      }
      return req;
    });

    let res!: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    try {
      await act(async () => {
        res = await storeRef!.restoreFromCloud({
          confirmationToken: prompt.confirmationToken,
        });
      });
    } finally {
      getSpy.mockRestore();
    }

    expect(hooked).toBe(true);
    expect(res.status).toBe('blocked');
    expect(storeRef?.userId).toBeNull();
    await closeWorkspaceDb();
    expect((await listPlans(scopeA)).map((p) => p.id)).toEqual([localPlan.id]);
  });

  it('R1-05 (18): interruption during final meta.put inside restoreCloudWorkspace aborts before commit', async () => {
    const { plan: localPlan } = await seedLocalPlanWithLog(scopeA, 'Local Meta Abort');
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    const prompt = await storeRef!.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;

    let hooked = false;
    const origPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
      key
    ) {
      const req = origPut.call(this, value, key);
      if (
        !hooked &&
        this.name === 'meta' &&
        (value as { scope?: string } | null)?.scope === scopeA
      ) {
        hooked = true;
        emitSignOut();
      }
      return req;
    });

    let res!: Awaited<ReturnType<AppStoreContextValue['restoreFromCloud']>>;
    try {
      await act(async () => {
        res = await storeRef!.restoreFromCloud({
          confirmationToken: prompt.confirmationToken,
        });
      });
    } finally {
      putSpy.mockRestore();
    }

    expect(hooked).toBe(true);
    expect(res.status).toBe('blocked');
    expect(storeRef?.userId).toBeNull();
    await closeWorkspaceDb();
    expect((await listPlans(scopeA)).map((p) => p.id)).toEqual([localPlan.id]);
  });
});
