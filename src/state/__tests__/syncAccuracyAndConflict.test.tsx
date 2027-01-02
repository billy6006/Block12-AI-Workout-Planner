import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Blueprint } from '@block12/plan-schema';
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
  saveProgramStartDate,
  type CloudPlanRow,
  type CloudProfileRow,
} from '../../services/localWorkspace.ts';
import * as syncOutbox from '../../services/syncOutbox.ts';
import { CloudSnapshotError, enqueueProfileSync } from '../../services/syncOutbox.ts';
import {
  makeAccountPlan,
  makeCloudSnapshot,
  makeIntake,
} from '../../test/workoutFixtures.ts';

function makeBlueprint(programName: string): Blueprint {
  const sessions = [1, 2, 3].map((dayNumber) => ({
    dayNumber,
    focusLabel: `Day ${dayNumber}`,
    exercises: [
      {
        name: 'Squat',
        sets: 3,
        repRange: '8-10',
        restSeconds: 120,
        progressionNote: 'Add 5 lbs.',
      },
      {
        name: 'Bench',
        sets: 3,
        repRange: '8-10',
        restSeconds: 120,
        progressionNote: 'Add 5 lbs.',
      },
    ],
  }));
  return {
    programName,
    phases: [
      { startWeek: 1, endWeek: 2, phaseName: 'Base', sessions },
      { startWeek: 3, endWeek: 4, phaseName: 'Peak', sessions },
    ],
  };
}
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';

let mockSessionUser: { id: string; email: string } | null = null;
let mockQuotaStatus = {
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
  (fn: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: { message?: string; status?: number } | null; status?: number }>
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
            ? { access_token: `tok-${mockSessionUser.id}`, expires_at: Math.floor(Date.now() / 1000) + 3600, user: mockSessionUser }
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

vi.mock('../../services/syncOutbox.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/syncOutbox.ts')>();
  return {
    ...actual,
    fetchCloudWorkspaceSnapshot: (uid: string) => mockFetchCloudSnapshot(uid),
    flushOutbox: vi.fn((uid: string, deps?: Parameters<typeof actual.flushOutbox>[1]) =>
      actual.flushOutbox(uid, deps)
    ),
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

describe('B12-03B-R2: Synchronization accuracy and conflict protection', () => {
  const uidA = 'u-r2-a';
  const scopeA = `users/${uidA}` as const;
  const uidB = 'u-r2-b';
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

  async function seedLocalPlan(
    targetScope: `users/${string}`,
    name: string,
    origin: 'pro_ai' | 'free_copy_paste' = 'pro_ai',
    startDate?: string
  ) {
    const intake = makeIntake('imperial');
    let profile = await saveConfirmedIntake(targetScope, intake);
    const plan = { ...makeAccountPlan(name, origin), syncVersion: 1 };
    await saveAndActivatePlan(targetScope, plan);
    if (startDate !== undefined) {
      profile = await saveProgramStartDate(targetScope, startDate);
    }
    await saveExerciseLog({
      scope: targetScope,
      planId: plan.id,
      weekNumber: 1,
      exerciseId: plan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '8', weightUnit: 'imperial' }],
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
    return { plan, profile, intake };
  }

  beforeEach(async () => {
    unhandled.length = 0;
    nodeProc.on('unhandledRejection', onUnhandled);
    setOnline(true);
    mockSessionUser = { id: uidA, email: 'a@example.com' };
    mockQuotaStatus = {
      status: 'active',
      remaining_plans: 3,
      reserved_plans: 0,
      period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      cancel_at_period_end: false,
      has_active_cloud_data: true,
      active_plan_activated_at: new Date().toISOString(),
    };
    mockFetchCloudSnapshot.mockReset();
    mockRpc.mockReset();
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: mockQuotaStatus, error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    vi.mocked(syncOutbox.flushOutbox).mockClear();
    mockSignOut.mockClear();
    authStateListener = null;
    storeRef = null;
    await clearWorkspace(scopeA);
    await clearWorkspace(scopeB);
  });

  afterEach(async () => {
    setOnline(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(unhandled).toHaveLength(0);
    nodeProc.off('unhandledRejection', onUnhandled);
    vi.restoreAllMocks();
  });

  it('R2-01 (1): dead-letter-only outbox never reports backed_up via real flushOutbox', async () => {
    await seedLocalPlan(scopeA, 'DL Only Plan');
    const dlId = await enqueueOutbox({
      scope: scopeA,
      opType: 'upsert_profile',
      payload: { profileData: { programStartDate: '2026-12-01' } },
      status: 'dead_letter',
      attempts: 4,
      nextRetryAt: null,
      lastErrorCode: 'http_422',
      createdAt: '2026-12-01T00:00:00.000Z',
    });

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    let outcome: Awaited<ReturnType<AppStoreContextValue['syncNow']>>;
    await act(async () => {
      outcome = await storeRef!.syncNow();
    });

    expect(outcome!).toEqual({ state: 'sync_failed' });
    expect(storeRef?.syncBadgeState).toBe('sync_failed');
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');

    await closeWorkspaceDb();
    const rows = await listOutbox(scopeA);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: dlId,
      status: 'dead_letter',
      lastErrorCode: 'http_422',
      payload: { profileData: { programStartDate: '2026-12-01' } },
    });
  });

  it('R2-01 (2): mixed pending and dead-letter outbox uploads pending and keeps sync_failed status', async () => {
    const { profile } = await seedLocalPlan(scopeA, 'Mixed Outbox Plan');
    const dlId = await enqueueOutbox({
      scope: scopeA,
      opType: 'upsert_plan',
      payload: { planId: 'bad-plan' },
      status: 'dead_letter',
      attempts: 2,
      nextRetryAt: null,
      lastErrorCode: 'http_400',
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    await enqueueProfileSync(uidA, profile);

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('sync_failed'));

    await closeWorkspaceDb();
    const rows = await listOutbox(scopeA);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(dlId);
    expect(rows[0]?.status).toBe('dead_letter');
  });

  it('R2-01 (3): pending entry failing with HTTP 422 becomes dead_letter and reports sync_failed', async () => {
    const { profile } = await seedLocalPlan(scopeA, '422 Fail Plan');
    await enqueueProfileSync(uidA, profile);
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: mockQuotaStatus, error: null, status: 200 };
      }
      return { data: null, error: { message: 'bad payload', status: 422 }, status: 422 };
    });

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('sync_failed'));

    await closeWorkspaceDb();
    const rows = await listOutbox(scopeA);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'dead_letter', lastErrorCode: 'http_422' });
  });

  it('R2-01 (4): legitimate pending sync succeeds and reports backed_up', async () => {
    const { profile } = await seedLocalPlan(scopeA, 'Legit Sync Plan');
    await enqueueProfileSync(uidA, profile);

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    await closeWorkspaceDb();
    expect(await listOutbox(scopeA)).toHaveLength(0);
  });

  it('R2-02 (5): local-only workspace with no cloud data never reports backed_up on Sync now', async () => {
    await seedLocalPlan(scopeA, 'Device Only Plan', 'free_copy_paste');
    mockQuotaStatus = { ...mockQuotaStatus, has_active_cloud_data: false };

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(storeRef?.syncBadgeState).toBe('local_only');

    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('local_only'));
    expect(screen.queryByText(/Sync status:/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Backed up/i)).not.toBeInTheDocument();
    const rpcCalls = mockRpc.mock.calls.filter(([fn]) => fn !== 'get_pro_quota_status');
    expect(rpcCalls).toHaveLength(0);
  });

  it('R2-03 (6): going offline on local-only workspace never reports backed_up on syncNow', async () => {
    await seedLocalPlan(scopeA, 'Offline Device Plan', 'free_copy_paste');
    mockQuotaStatus = { ...mockQuotaStatus, has_active_cloud_data: false };

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(storeRef?.syncBadgeState).toBe('local_only');

    setOnline(false);
    let outcome: Awaited<ReturnType<AppStoreContextValue['syncNow']>>;
    await act(async () => {
      outcome = await storeRef!.syncNow();
    });

    expect(outcome!).toEqual({ state: 'local_only' });
    expect(storeRef?.syncBadgeState).toBe('local_only');
  });

  it('R2-03 (7 & 8): verified backup persists backed_up offline until a local edit queues pending_sync', async () => {
    const { plan, intake } = await seedLocalPlan(scopeA, 'Verified Plan');
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(plan, intake));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    setOnline(false);
    let offlineCheck: Awaited<ReturnType<AppStoreContextValue['syncNow']>>;
    await act(async () => {
      offlineCheck = await storeRef!.syncNow();
    });
    expect(offlineCheck!).toEqual({ state: 'backed_up' });
    expect(storeRef?.syncBadgeState).toBe('backed_up');

    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-29');
    });
    expect(storeRef?.syncBadgeState).toBe('pending_sync');

    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-29');
    expect((await listOutbox(scopeA)).filter((r) => r.status === 'pending')).toHaveLength(1);
  });

  it('R2-04 (9 & 10): failed or incomplete cloud refresh keeps conflict protection active and blocks writes', async () => {
    await seedLocalPlan(scopeA, 'Local Conflict');
    const cloudSnap = makeCloudSnapshot('Cloud Conflict');
    mockFetchCloudSnapshot.mockResolvedValue(cloudSnap);

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    // Incomplete empty snapshot while cloud claims active data
    mockFetchCloudSnapshot.mockResolvedValueOnce({ profile: null, plans: [] });
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

    // Network error during refresh
    mockFetchCloudSnapshot.mockRejectedValueOnce(new CloudSnapshotError('network', 'offline'));
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

    // Local edit persists locally with zero outbox entries and zero flushes
    vi.mocked(syncOutbox.flushOutbox).mockClear();
    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-29');
    });
    expect(vi.mocked(syncOutbox.flushOutbox)).not.toHaveBeenCalled();

    await closeWorkspaceDb();
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-29');
    expect(await listOutbox(scopeA)).toHaveLength(0);
    expect(await listScopeExerciseLogs(scopeA)).toHaveLength(1);
  });

  it('R2-04 (11–16): reconnect, visibilitychange, manual sync, profile edits, activation, and delete stay blocked during conflict', async () => {
    const { intake } = await seedLocalPlan(scopeA, 'Active Conflict');
    const archived = makeAccountPlan('Archived Conflict', 'free_copy_paste');
    await saveAndActivatePlan(scopeA, archived);
    const activeNew = makeAccountPlan('Current Conflict', 'free_copy_paste');
    await saveAndActivatePlan(scopeA, activeNew);
    mockFetchCloudSnapshot.mockResolvedValue(makeCloudSnapshot('Remote Conflict'));

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));
    vi.mocked(syncOutbox.flushOutbox).mockClear();

    // Reconnect & visibilitychange
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    // Manual syncNow
    const manualRes = await storeRef!.syncNow();
    expect(manualRes).toEqual({ state: 'conflict_local_cloud' });

    // Profile edits
    await act(async () => {
      await storeRef!.updateDisplayUnits('metric');
      await storeRef!.updateProgramStartDate('2026-12-30');
    });

    // Plan activation
    await act(async () => {
      await storeRef!.stagePreviewBlueprint(makeBlueprint('Preview Local'), intake, 'free_copy_paste');
    });
    await act(async () => {
      await storeRef!.activatePendingPreview();
    });

    // Archived plan delete
    await act(async () => {
      await storeRef!.removeArchivedPlan(archived.id);
    });

    expect(vi.mocked(syncOutbox.flushOutbox)).not.toHaveBeenCalled();
    await closeWorkspaceDb();
    expect(await listOutbox(scopeA)).toHaveLength(0);
    const plansAfter = await listPlans(scopeA);
    expect(plansAfter.some((p) => p.programName === 'Preview Local')).toBe(true);
    expect(plansAfter.some((p) => p.id === archived.id)).toBe(false);
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-30');
  });

  it('R2-06 (18): conflict protection engages immediately even while listOutbox after cloud fetch is deferred', async () => {
    const { plan, intake } = await seedLocalPlan(scopeA, 'Same ID Local');
    const cloudVariant = { ...plan, programName: 'Same ID Cloud' };
    mockFetchCloudSnapshot.mockResolvedValue({
      profile: {
        active_plan_id: plan.id,
        sync_version: 2,
        profile_data: { intake },
        updated_at: '2026-12-28T00:00:00.000Z',
      },
      plans: [
        {
          id: plan.id,
          origin: plan.origin,
          status: plan.status,
          sync_version: 2,
          schema_version: plan.schemaVersion,
          plan_data: cloudVariant as unknown as Record<string, unknown>,
          created_at: plan.createdAt,
          updated_at: '2026-12-28T00:00:00.000Z',
        },
      ],
    });

    let fetchReturned = false;
    mockFetchCloudSnapshot.mockImplementation(async () => {
      fetchReturned = true;
      return {
        profile: {
          active_plan_id: plan.id,
          sync_version: 2,
          profile_data: { intake },
          updated_at: '2026-12-28T00:00:00.000Z',
        },
        plans: [
          {
            id: plan.id,
            origin: plan.origin,
            status: plan.status,
            sync_version: 2,
            schema_version: plan.schemaVersion,
            plan_data: cloudVariant as unknown as Record<string, unknown>,
            created_at: plan.createdAt,
            updated_at: '2026-12-28T00:00:00.000Z',
          },
        ],
      };
    });

    const outboxGate = createDeferred<void>();
    let gateHit = false;
    const origListOutbox = localWorkspace.listOutbox;
    const spy = vi.spyOn(localWorkspace, 'listOutbox').mockImplementation(async (sc) => {
      const rows = await origListOutbox(sc);
      if (fetchReturned && !gateHit && sc === scopeA) {
        gateHit = true;
        await outboxGate.promise;
      }
      return rows;
    });

    try {
      renderApp('/settings');
      await waitFor(() => expect(gateHit).toBe(true));
      expect(storeRef?.workspaceStatus).toBe('ready');

      vi.mocked(syncOutbox.flushOutbox).mockClear();
      await act(async () => {
        await storeRef!.updateProgramStartDate('2026-12-29');
      });
      expect(vi.mocked(syncOutbox.flushOutbox)).not.toHaveBeenCalled();

      await act(async () => {
        outboxGate.resolve();
      });
      await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

      await closeWorkspaceDb();
      expect(await listOutbox(scopeA)).toHaveLength(0);
      expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-29');
    } finally {
      spy.mockRestore();
    }
  });

  it('R2-06 (19 & 20): edits during unresolved cloud fetch stay local and late flush cannot clear conflict', async () => {
    await seedLocalPlan(scopeA, 'Local Verifying');
    const fetchGate = createDeferred<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>();
    mockFetchCloudSnapshot.mockImplementation(() => fetchGate.promise);

    renderApp('/settings');
    await waitFor(() => expect(mockFetchCloudSnapshot).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    vi.mocked(syncOutbox.flushOutbox).mockClear();
    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-28');
    });
    expect(vi.mocked(syncOutbox.flushOutbox)).not.toHaveBeenCalled();

    // Resolve fetch as conflict: concurrent local edit must be preserved without queuing writes
    await act(async () => {
      fetchGate.resolve(makeCloudSnapshot('Remote Different'));
    });
    expect(await listOutbox(scopeA)).toHaveLength(0);
    expect((await getProfile(scopeA))?.programStartDate).toBe('2026-12-28');

    // Subsequent refresh settles into conflict_local_cloud cleanly
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));
    expect(await listOutbox(scopeA)).toHaveLength(0);
  });

  it('R2 (21, 22, 23, 24): isolates conflict per account (A -> B -> A) and releases guard after confirmed restore', async () => {
    await seedLocalPlan(scopeA, 'Local A');
    const { plan: planB, intake: intakeB } = await seedLocalPlan(scopeB, 'Matched B');
    const cloudA = makeCloudSnapshot('Cloud A');
    const cloudB = makeMatchingSnapshot(planB, intakeB);

    mockFetchCloudSnapshot.mockImplementation(async (uid) =>
      uid === uidB ? cloudB : cloudA
    );

    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    // Switch A -> B: B must not inherit A's conflict guard
    await act(async () => {
      emitSignIn({ id: uidB, email: 'b@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    // B can legitimately sync edits
    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-31');
    });
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    // Switch B -> A: A re-enters conflict protection cleanly
    await act(async () => {
      emitSignIn({ id: uidA, email: 'a@example.com' });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidA));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    // Confirm restore resolves conflict and enables subsequent legitimate sync
    const prompt = await storeRef!.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;
    await act(async () => {
      const res = await storeRef!.restoreFromCloud({
        confirmationToken: prompt.confirmationToken,
      });
      expect(res).toEqual({ status: 'restored' });
    });
    expect(storeRef?.syncBadgeState).toBe('backed_up');

    await act(async () => {
      await storeRef!.updateProgramStartDate('2027-01-04');
    });
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    await closeWorkspaceDb();
    expect((await listPlans(scopeA)).map((p) => p.programName)).toEqual(['Cloud A']);
    expect((await getProfile(scopeA))?.programStartDate).toBe('2027-01-04');
    expect(await listScopeExerciseLogs(scopeA)).toHaveLength(1);
  });
});
