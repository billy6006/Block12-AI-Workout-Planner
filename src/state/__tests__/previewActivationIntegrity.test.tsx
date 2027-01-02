import { act, render, waitFor } from '@testing-library/react';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import {
  clearWorkspace,
  closeWorkspaceDb,
  getPendingPreview,
  listOutbox,
  listPlans,
  listScopeExerciseLogs,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  setPendingPreview,
  type CloudPlanRow,
  type CloudProfileRow,
  type PendingPreviewRecord,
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
            ? { access_token: `tok-${mockSessionUser.id}`, user: mockSessionUser }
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

const { mockEnqueuePlanActivationSync, enqueueHolder, listPlansFault } = vi.hoisted(() => ({
  mockEnqueuePlanActivationSync: vi.fn(),
  enqueueHolder: {
    actual: null as null | ((...args: unknown[]) => Promise<unknown>),
  },
  listPlansFault: {
    rejectNext: false,
    error: new Error('Simulated listPlans read failure'),
  },
}));

vi.mock('../../services/localWorkspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/localWorkspace.ts')>();
  return {
    ...actual,
    listPlans: async (scopeArg: Parameters<typeof actual.listPlans>[0]) => {
      if (listPlansFault.rejectNext) {
        listPlansFault.rejectNext = false;
        throw listPlansFault.error;
      }
      return actual.listPlans(scopeArg);
    },
  };
});

vi.mock('../../services/syncOutbox.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/syncOutbox.ts')>();
  enqueueHolder.actual = actual.enqueuePlanActivationSync as (...args: unknown[]) => Promise<unknown>;
  return {
    ...actual,
    fetchCloudWorkspaceSnapshot: (uid: string) => mockFetchCloudSnapshot(uid),
    enqueuePlanActivationSync: (...args: Parameters<typeof actual.enqueuePlanActivationSync>) =>
      mockEnqueuePlanActivationSync(...args),
  };
});

function makeValidBlueprint(programName: string) {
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

function activeQuota(hasActiveCloudData: boolean) {
  return {
    status: 'active' as const,
    remaining_plans: 3,
    reserved_plans: 0,
    period_end: '2027-02-01T00:00:00.000Z',
    cancel_at_period_end: false,
    has_active_cloud_data: hasActiveCloudData,
    active_plan_activated_at: hasActiveCloudData ? '2026-12-01T00:00:00.000Z' : null,
  };
}

describe('Package C: Single-use preview activation integrity', () => {
  const uid = 'u-pkg-c';
  const scope = `users/${uid}` as const;
  let storeRef: AppStoreContextValue | null = null;

  const StoreSpy: React.FC = () => {
    const store = useAppStore();
    useEffect(() => {
      storeRef = store;
    });
    return null;
  };

  function renderAt(path: string) {
    window.history.pushState({}, '', path);
    return render(
      <AppStoreProvider>
        <StoreSpy />
        <App />
      </AppStoreProvider>
    );
  }

  beforeEach(async () => {
    storeRef = null;
    mockSessionUser = { id: uid, email: 'pkgc@example.com' };
    mockRpc.mockReset();
    listPlansFault.rejectNext = false;
    mockFetchCloudSnapshot.mockReset();
    mockEnqueuePlanActivationSync.mockReset();
    mockEnqueuePlanActivationSync.mockImplementation((...args) =>
      enqueueHolder.actual!(...args)
    );
    mockReconcile.mockReset();
    mockReconcile.mockResolvedValue({ status: 'active', cached: false });
    mockFetchCloudSnapshot.mockResolvedValue({ profile: null, plans: [] });
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: activeQuota(false), error: null };
      }
      return { data: { status: 'ok', sync_version: 1 }, error: null };
    });
    await clearWorkspace(scope);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
  });

  it('activates a pending preview exactly once on simultaneous direct store calls and double clicks', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    const preview: PendingPreviewRecord = {
      scope,
      blueprint: makeValidBlueprint('Single-Use Plan'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    };
    await setPendingPreview(preview);

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.pendingPreview?.blueprint.programName).toBe('Single-Use Plan'));

    let results: Array<unknown> = [];
    await act(async () => {
      results = await Promise.all([
        storeRef!.activatePendingPreview(),
        storeRef!.activatePendingPreview(),
      ]);
    });

    const succeeded = results.filter(Boolean);
    expect(succeeded).toHaveLength(1);

    await waitFor(() => expect(storeRef?.currentPath).toBe('/plan'));
    await closeWorkspaceDb();

    const plans = await listPlans(scope);
    expect(plans).toHaveLength(1);
    expect(plans[0].status).toBe('active');
    expect(plans[0].weeks).toHaveLength(4);
    expect(await getPendingPreview(scope)).toBeUndefined();

    const outbox = await listOutbox(scope);
    const activationRows = outbox.filter((e) => e.opType === 'activate_plan');
    expect(activationRows.length).toBeLessThanOrEqual(1);
    view.unmount();
  });

  it('respects 20-plan cap, prunes oldest archived plan, and preserves existing workout logs on activation', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    let currentPlan = makeAccountPlan('Seed-0', 'pro_ai');
    for (let i = 0; i < 20; i++) {
      const p = makeAccountPlan(`Seed-${i}`, 'pro_ai');
      p.createdAt = new Date(Date.UTC(2026, 0, i + 1)).toISOString();
      p.updatedAt = new Date(Date.UTC(2026, 0, i + 1)).toISOString();
      await saveAndActivatePlan(scope, p);
      currentPlan = p;
    }
    await saveExerciseLog({
      scope,
      planId: currentPlan.id,
      weekNumber: 1,
      exerciseId: currentPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '185', reps: '5', weightUnit: 'imperial' }],
      updatedAt: '2026-12-20T00:00:00.000Z',
    });
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('Plan-21'),
      intake,
      origin: 'free_copy_paste',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    await act(async () => {
      const res = await storeRef!.activatePendingPreview();
      expect(res).toBeTruthy();
    });
    await closeWorkspaceDb();

    const plans = await listPlans(scope);
    expect(plans).toHaveLength(20);
    expect(plans.filter((p) => p.status === 'active')).toHaveLength(1);
    expect(plans.find((p) => p.status === 'active')?.programName).toBe('Plan-21');
    const logs = await listScopeExerciseLogs(scope);
    expect(logs).toHaveLength(1);
    expect(logs[0].sets[0].weight).toBe('185');
    view.unmount();
  });

  it('Package C: disables Activate Plan button immediately on click and ignores rapid double click', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('Double-Click Plan'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    const btn = await view.findByRole('button', { name: /^activate plan$/i });
    await act(async () => {
      btn.click();
      btn.click();
    });
    await waitFor(() => expect(storeRef?.currentPath).toBe('/plan'));
    await closeWorkspaceDb();
    const plans = await listPlans(scope);
    expect(plans).toHaveLength(1);
    view.unmount();
  });

  it('R1 C2: rejected enqueuePlanActivationSync from Account A never mutates Account B badge or blocks B activation', async () => {
    const uidB = 'u-pkg-c-b';
    const scopeB = `users/${uidB}` as const;
    await clearWorkspace(scopeB);

    const intakeA = makeIntake('imperial');
    await saveConfirmedIntake(scope, intakeA);
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('Plan-A'),
      intake: intakeA,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    const intakeB = makeIntake('metric');
    await saveConfirmedIntake(scopeB, intakeB);
    const planBActive = makeAccountPlan('Plan-B-Cloud', 'pro_ai');
    planBActive.intake = intakeB;
    await saveAndActivatePlan(scopeB, planBActive);
    await setPendingPreview({
      scope: scopeB,
      blueprint: makeValidBlueprint('Plan-B'),
      intake: intakeB,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:05:00.000Z',
    });

    mockFetchCloudSnapshot.mockImplementation(async (targetUid) => {
      if (targetUid === uidB) {
        return {
          profile: {
            active_plan_id: planBActive.id,
            sync_version: 1,
            profile_data: { intake: intakeB, intakeDraft: intakeB },
            updated_at: planBActive.updatedAt,
          },
          plans: [
            {
              id: planBActive.id,
              origin: planBActive.origin,
              status: planBActive.status,
              sync_version: 1,
              schema_version: planBActive.schemaVersion,
              plan_data: planBActive as unknown as Record<string, unknown>,
              created_at: planBActive.createdAt,
              updated_at: planBActive.updatedAt,
            },
          ],
        };
      }
      return { profile: null, plans: [] };
    });
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: activeQuota(mockSessionUser?.id === uidB), error: null };
      }
      return { data: { status: 'ok', sync_version: 1 }, error: null };
    });

    let enqueueAEntered!: () => void;
    const enqueueAStarted = new Promise<void>((res) => {
      enqueueAEntered = res;
    });
    let rejectEnqueueA!: (err: Error) => void;
    const enqueueAGate = new Promise<number>((_res, rej) => {
      rejectEnqueueA = rej;
    });

    mockEnqueuePlanActivationSync.mockImplementation(async (...args) => {
      if (args[0] === uid) {
        enqueueAEntered();
        return enqueueAGate;
      }
      return enqueueHolder.actual!(...args);
    });

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    let activationAPromise!: Promise<unknown>;
    await act(async () => {
      activationAPromise = storeRef!.activatePendingPreview();
      await enqueueAStarted;
    });

    await act(async () => {
      mockSessionUser = { id: uidB, email: 'pkgc-b@example.com' };
      authStateListener?.('SIGNED_IN', { user: mockSessionUser });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    await act(async () => {
      rejectEnqueueA(new Error('Simulated A enqueue failure'));
      await activationAPromise;
    });

    expect(storeRef?.userId).toBe(uidB);
    expect(storeRef?.syncBadgeState).toBe('backed_up');

    await act(async () => {
      const bPlan = await storeRef!.activatePendingPreview();
      expect(bPlan).toBeTruthy();
    });
    await waitFor(() => expect(storeRef?.currentPath).toBe('/plan'));
    expect(mockEnqueuePlanActivationSync.mock.calls.filter(([id]) => id === uid)).toHaveLength(1);
    expect(mockEnqueuePlanActivationSync.mock.calls.filter(([id]) => id === uidB)).toHaveLength(1);
    view.unmount();
  });

  it('R1 C2: same-account enqueuePlanActivationSync failure sets sync_failed without uncommitting or reactivating plan', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('Same-User-Enqueue-Fail'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    mockEnqueuePlanActivationSync.mockRejectedValueOnce(new Error('Outbox write failed'));

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    await act(async () => {
      const res = await storeRef!.activatePendingPreview();
      expect(res).toBeTruthy();
    });
    expect(storeRef?.syncBadgeState).toBe('sync_failed');
    expect(storeRef?.currentPath).toBe('/plan');
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(1);

    await closeWorkspaceDb();
    expect(await listPlans(scope)).toHaveLength(1);
    expect(await getPendingPreview(scope)).toBeUndefined();
    view.unmount();
  });

  it('R2-01 (1): discarding stale preview Original never deletes replacement Newer', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    const original: PendingPreviewRecord = {
      scope,
      blueprint: makeValidBlueprint('Original'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    };
    const newer: PendingPreviewRecord = {
      scope,
      blueprint: makeValidBlueprint('Newer'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:05:00.000Z',
    };
    await setPendingPreview(original);

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() =>
      expect(view.getByRole('heading', { name: 'Original' })).toBeTruthy()
    );

    await setPendingPreview(newer);
    const discardBtn = view.getByRole('button', { name: /^discard$/i });
    await act(async () => {
      discardBtn.click();
    });

    await closeWorkspaceDb();
    const persisted = await getPendingPreview(scope);
    expect(persisted?.blueprint.programName).toBe('Newer');
    expect(persisted?.createdAt).toBe('2026-12-29T10:05:00.000Z');
    view.unmount();
  });

  it('R2-01 (2): stale activation attempt followed by discard never deletes replacement Newer', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    const original: PendingPreviewRecord = {
      scope,
      blueprint: makeValidBlueprint('Original'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    };
    const newer: PendingPreviewRecord = {
      scope,
      blueprint: makeValidBlueprint('Newer'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:05:00.000Z',
    };
    await setPendingPreview(original);

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() =>
      expect(view.getByRole('heading', { name: 'Original' })).toBeTruthy()
    );

    await setPendingPreview(newer);
    const retainedDiscard = storeRef!.discardPreview;
    await act(async () => {
      const res = await storeRef!.activatePendingPreview();
      expect(res).toBeNull();
    });
    await act(async () => {
      await retainedDiscard();
    });

    await closeWorkspaceDb();
    const persisted = await getPendingPreview(scope);
    expect(persisted?.blueprint.programName).toBe('Newer');
    expect(persisted?.createdAt).toBe('2026-12-29T10:05:00.000Z');
    view.unmount();
  });

  it('R2-02: local commit followed by failed listPlans read still enqueues once, shows local-save message, and retries to /plan', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('Original'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() =>
      expect(view.getByRole('heading', { name: 'Original' })).toBeTruthy()
    );

    listPlansFault.rejectNext = true;
    await act(async () => {
      const res = await storeRef!.activatePendingPreview();
      expect(res?.programName).toBe('Original');
    });

    expect(storeRef?.workspaceStatus).toBe('error');
    expect(storeRef?.workspaceError).toMatch(/saved on this device/i);
    expect(storeRef?.workspaceError).not.toMatch(/cloud backup/i);
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(1);

    await act(async () => {
      await storeRef!.retryWorkspaceLoad();
    });

    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await waitFor(() => expect(storeRef?.currentPath).toBe('/plan'));
    expect(storeRef?.activePlan?.programName).toBe('Original');
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(1);

    await closeWorkspaceDb();
    const persistedPlans = await listPlans(scope);
    expect(persistedPlans).toHaveLength(1);
    expect(persistedPlans[0].programName).toBe('Original');
    view.unmount();
  });

  it('R3-02: concurrent retryWorkspaceLoad calls coalesce into a single recovery enqueue', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('R3-Coalesce'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() =>
      expect(view.getByRole('heading', { name: 'R3-Coalesce' })).toBeTruthy()
    );

    mockEnqueuePlanActivationSync.mockRejectedValueOnce(new Error('Initial enqueue failed'));
    listPlansFault.rejectNext = true;

    await act(async () => {
      const res = await storeRef!.activatePendingPreview();
      expect(res?.programName).toBe('R3-Coalesce');
    });

    expect(storeRef?.workspaceStatus).toBe('error');
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(1);

    const recordedPlanIds: string[] = [];
    let releaseRetryGate!: () => void;
    const retryGate = new Promise<void>((res) => {
      releaseRetryGate = res;
    });
    let retryEntered!: () => void;
    const retryStarted = new Promise<void>((res) => {
      retryEntered = res;
    });

    mockEnqueuePlanActivationSync.mockImplementation(async (...args) => {
      const planArg = args[2] as { id: string };
      recordedPlanIds.push(planArg.id);
      retryEntered();
      await retryGate;
      return enqueueHolder.actual!(...args);
    });

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    await act(async () => {
      p1 = storeRef!.retryWorkspaceLoad();
      p2 = storeRef!.retryWorkspaceLoad();
      await retryStarted;
      releaseRetryGate();
      await Promise.all([p1, p2]);
    });

    expect(recordedPlanIds).toHaveLength(1);
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(storeRef?.currentPath).toBe('/plan'));

    await closeWorkspaceDb();
    const persisted = await listPlans(scope);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].programName).toBe('R3-Coalesce');
    expect(await getPendingPreview(scope)).toBeUndefined();
    view.unmount();
  });

  it('R3A (1): failed enqueue with successful hydration recovers via Settings Sync now', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('R3A-Case1'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    const activationCalls: string[] = [];
    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: activeQuota(false), error: null };
      }
      if (fn === 'sync_plan_activation') {
        activationCalls.push(String(args?.p_plan_id ?? ''));
        return {
          data: { status: 'ok', profile_sync_version: 1, plan_sync_version: 1 },
          error: null,
        };
      }
      return { data: { status: 'ok', sync_version: 1 }, error: null };
    });

    mockEnqueuePlanActivationSync.mockRejectedValueOnce(new Error('Simulated outbox failure'));

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    await act(async () => {
      const res = await storeRef!.activatePendingPreview();
      expect(res?.programName).toBe('R3A-Case1');
    });
    expect(storeRef?.syncBadgeState).toBe('sync_failed');
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(1);
    expect(activationCalls).toHaveLength(0);

    await act(async () => {
      storeRef!.navigate('/settings');
    });
    const syncBtn = await view.findByRole('button', { name: /^sync now$/i });
    await act(async () => {
      syncBtn.click();
    });

    await waitFor(() => expect(activationCalls).toHaveLength(1));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(2);

    await closeWorkspaceDb();
    expect(await listPlans(scope)).toHaveLength(1);
    expect(await listOutbox(scope)).toHaveLength(0);
    view.unmount();
  });

  it('R3A (2): failed enqueue + listPlans fault + failed recovery enqueue recovers via Sync now', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('R3A-Case2'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    const activationCalls: string[] = [];
    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: activeQuota(false), error: null };
      }
      if (fn === 'sync_plan_activation') {
        activationCalls.push(String(args?.p_plan_id ?? ''));
        return {
          data: { status: 'ok', profile_sync_version: 1, plan_sync_version: 1 },
          error: null,
        };
      }
      return { data: { status: 'ok', sync_version: 1 }, error: null };
    });

    mockEnqueuePlanActivationSync
      .mockRejectedValueOnce(new Error('Initial enqueue failure'))
      .mockRejectedValueOnce(new Error('Retry enqueue failure'));

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    listPlansFault.rejectNext = true;
    await act(async () => {
      await storeRef!.activatePendingPreview();
    });
    expect(storeRef?.workspaceStatus).toBe('error');
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(1);

    await act(async () => {
      await storeRef!.retryWorkspaceLoad();
    });
    await waitFor(() => expect(storeRef?.currentPath).toBe('/plan'));
    expect(storeRef?.syncBadgeState).toBe('sync_failed');
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(2);
    expect(activationCalls).toHaveLength(0);

    await act(async () => {
      await storeRef!.syncNow();
    });

    await waitFor(() => expect(activationCalls).toHaveLength(1));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(3);

    await closeWorkspaceDb();
    expect(await listPlans(scope)).toHaveLength(1);
    expect(await listOutbox(scope)).toHaveLength(0);
    view.unmount();
  });

  it('R3A (3): deliberate second retryWorkspaceLoad after failed recovery enqueue sends activation once', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('R3A-Case3'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    const activationCalls: string[] = [];
    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: activeQuota(false), error: null };
      }
      if (fn === 'sync_plan_activation') {
        activationCalls.push(String(args?.p_plan_id ?? ''));
        return {
          data: { status: 'ok', profile_sync_version: 1, plan_sync_version: 1 },
          error: null,
        };
      }
      return { data: { status: 'ok', sync_version: 1 }, error: null };
    });

    mockEnqueuePlanActivationSync
      .mockRejectedValueOnce(new Error('Initial enqueue failure'))
      .mockRejectedValueOnce(new Error('Retry enqueue failure'));

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    listPlansFault.rejectNext = true;
    await act(async () => {
      await storeRef!.activatePendingPreview();
    });
    await act(async () => {
      await storeRef!.retryWorkspaceLoad();
    });
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(2);
    expect(activationCalls).toHaveLength(0);

    await act(async () => {
      await storeRef!.retryWorkspaceLoad();
    });

    await waitFor(() => expect(activationCalls).toHaveLength(1));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(3);

    await closeWorkspaceDb();
    expect(await listPlans(scope)).toHaveLength(1);
    expect(await listOutbox(scope)).toHaveLength(0);
    view.unmount();
  });

  it('R3A (4): updateProgramStartDate after failed activation enqueue never sends sync_profile before sync_plan_activation', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('R3A-Case4'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    const activatedIds = new Set<string>();
    const rpcOrder: string[] = [];
    let profileRejected409 = false;
    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: activeQuota(false), error: null };
      }
      rpcOrder.push(fn);
      if (fn === 'sync_plan_activation') {
        activatedIds.add(String(args?.p_plan_id ?? ''));
        return {
          data: { status: 'ok', profile_sync_version: 1, plan_sync_version: 1 },
          error: null,
        };
      }
      if (fn === 'sync_profile') {
        const refPlanId = args?.p_active_plan_id ? String(args.p_active_plan_id) : null;
        if (refPlanId && !activatedIds.has(refPlanId)) {
          profileRejected409 = true;
          return {
            data: { error_code: 'missing_plan' },
            error: { message: 'FK violation', status: 409 },
            status: 409,
          };
        }
        return { data: { status: 'ok', sync_version: 2 }, error: null };
      }
      return { data: { status: 'ok', sync_version: 1 }, error: null };
    });

    mockEnqueuePlanActivationSync.mockRejectedValueOnce(new Error('Initial enqueue failure'));

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    await act(async () => {
      await storeRef!.activatePendingPreview();
    });
    expect(storeRef?.syncBadgeState).toBe('sync_failed');

    await act(async () => {
      await storeRef!.updateProgramStartDate('2026-12-30');
    });

    await waitFor(() => expect(rpcOrder).toContain('sync_plan_activation'));
    await waitFor(() => expect(rpcOrder).toContain('sync_profile'));
    expect(profileRejected409).toBe(false);
    expect(rpcOrder.indexOf('sync_plan_activation')).toBeLessThan(rpcOrder.indexOf('sync_profile'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    await closeWorkspaceDb();
    expect(await listPlans(scope)).toHaveLength(1);
    const outbox = await listOutbox(scope);
    expect(outbox.filter((r) => r.status === 'dead_letter')).toHaveLength(0);
    view.unmount();
  });

  it('R3B (1): late rejection of Account A initial enqueue never clears Account B recovery state', async () => {
    const uidB = 'u-r3b-b';
    const scopeB = `users/${uidB}` as const;
    await clearWorkspace(scopeB);

    const intakeA = makeIntake('imperial');
    await saveConfirmedIntake(scope, intakeA);
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('R3B-Plan-A'),
      intake: intakeA,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    const intakeB = makeIntake('metric');
    await saveConfirmedIntake(scopeB, intakeB);
    await setPendingPreview({
      scope: scopeB,
      blueprint: makeValidBlueprint('R3B-Plan-B'),
      intake: intakeB,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:05:00.000Z',
    });

    let aEnqueueEntered!: () => void;
    const aEnqueueStarted = new Promise<void>((res) => {
      aEnqueueEntered = res;
    });
    let rejectEnqueueA!: (err: Error) => void;
    const enqueueAGate = new Promise<number>((_res, rej) => {
      rejectEnqueueA = rej;
    });
    let rejectNextB = true;

    mockEnqueuePlanActivationSync.mockImplementation(async (...args) => {
      if (args[0] === uid) {
        aEnqueueEntered();
        return enqueueAGate;
      }
      if (args[0] === uidB && rejectNextB) {
        rejectNextB = false;
        throw new Error('Simulated B enqueue failure');
      }
      return enqueueHolder.actual!(...args);
    });

    const activationRpcPlanIds: string[] = [];
    let ver = 0;
    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: activeQuota(false), error: null };
      }
      if (fn === 'sync_plan_activation') {
        ver += 1;
        activationRpcPlanIds.push(String(args?.p_plan_id ?? ''));
        return {
          data: { status: 'ok', profile_sync_version: ver, plan_sync_version: ver },
          error: null,
        };
      }
      return { data: { status: 'ok', sync_version: ver }, error: null };
    });

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() =>
      expect(view.getByRole('heading', { name: 'R3B-Plan-A' })).toBeTruthy()
    );

    let actAPromise!: Promise<unknown>;
    await act(async () => {
      actAPromise = storeRef!.activatePendingPreview();
      await aEnqueueStarted;
    });

    await act(async () => {
      mockSessionUser = { id: uidB, email: 'r3b-b@example.com' };
      authStateListener?.('SIGNED_IN', { user: mockSessionUser });
    });
    await waitFor(() => expect(storeRef?.userId).toBe(uidB));
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await act(async () => {
      storeRef!.navigate('/preview');
    });
    await waitFor(() =>
      expect(view.getByRole('heading', { name: 'R3B-Plan-B' })).toBeTruthy()
    );

    await act(async () => {
      await storeRef!.activatePendingPreview();
    });
    expect(storeRef?.syncBadgeState).toBe('sync_failed');

    await act(async () => {
      rejectEnqueueA(new Error('Late A enqueue failure'));
      await actAPromise;
    });

    await act(async () => {
      await storeRef!.syncNow();
    });

    await waitFor(() => expect(activationRpcPlanIds).toHaveLength(1));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));

    await closeWorkspaceDb();
    const plansA = await listPlans(scope);
    const plansB = await listPlans(scopeB);
    expect(plansA).toHaveLength(1);
    expect(plansB).toHaveLength(1);
    expect(activationRpcPlanIds).toEqual([plansB[0].id]);
    expect(await listOutbox(scopeB)).toHaveLength(0);
    view.unmount();
  });

  it('R3B (2): visibilitychange resume plus visible Retry button sends the activation only once', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('R3B-Resume-Retry'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    let rpcEntered!: () => void;
    const rpcStarted = new Promise<void>((res) => {
      rpcEntered = res;
    });
    let releaseRpc!: () => void;
    const rpcGate = new Promise<void>((res) => {
      releaseRpc = res;
    });
    const activationRpcPlanIds: string[] = [];
    let ver = 0;

    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: activeQuota(false), error: null };
      }
      if (fn === 'sync_plan_activation') {
        activationRpcPlanIds.push(String(args?.p_plan_id ?? ''));
        rpcEntered();
        await rpcGate;
        ver += 1;
        return {
          data: { status: 'ok', profile_sync_version: ver, plan_sync_version: ver },
          error: null,
        };
      }
      return { data: { status: 'ok', sync_version: ver }, error: null };
    });

    mockEnqueuePlanActivationSync.mockRejectedValueOnce(new Error('Initial enqueue failure'));

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    listPlansFault.rejectNext = true;
    await act(async () => {
      await storeRef!.activatePendingPreview();
    });
    expect(storeRef?.workspaceStatus).toBe('error');

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await rpcStarted;
    });

    const retryBtn = await view.findByRole('button', { name: /^retry$/i });
    await act(async () => {
      retryBtn.click();
    });
    await waitFor(() => expect(storeRef?.currentPath).toBe('/plan'));

    const outboxWhileHeld = await listOutbox(scope);
    expect(outboxWhileHeld.filter((r) => r.opType === 'activate_plan')).toHaveLength(1);

    await act(async () => {
      releaseRpc();
    });

    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    expect(activationRpcPlanIds).toHaveLength(1);

    await closeWorkspaceDb();
    expect(await listPlans(scope)).toHaveLength(1);
    expect(await listOutbox(scope)).toHaveLength(0);
    expect(await getPendingPreview(scope)).toBeUndefined();
    view.unmount();
  });

  it.each(['saved plan', 'newer preview', 'settings'])(
    'R3B (2): background acknowledgment before Retry respects the %s',
    async (destination) => {
      const intake = makeIntake('imperial');
      await saveConfirmedIntake(scope, intake);
      const preview: PendingPreviewRecord = {
        scope,
        blueprint: makeValidBlueprint('Recovered plan'),
        intake,
        origin: 'pro_ai',
        createdAt: '2026-12-29T10:00:00.000Z',
      };
      await setPendingPreview(preview);
      mockEnqueuePlanActivationSync.mockRejectedValueOnce(new Error('Initial enqueue failure'));
      mockRpc.mockImplementation(async (fn) => ({
        data: fn === 'get_pro_quota_status'
          ? activeQuota(false)
          : { status: 'ok', profile_sync_version: 1, plan_sync_version: 1 },
        error: null,
      }));
      const view = renderAt('/preview');
      await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
      listPlansFault.rejectNext = true;
      await act(async () => {
        await storeRef!.activatePendingPreview();
      });
      expect(view.getByRole('button', { name: 'Retry' })).toBeTruthy();
      if (destination === 'newer preview') {
        await setPendingPreview({ ...preview, blueprint: makeValidBlueprint('New preview') });
      } else if (destination === 'settings') {
        act(() => storeRef!.navigate('/settings'));
      }
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
      expect(storeRef?.workspaceStatus).toBe('ready');
      expect(storeRef?.activePlan?.programName).toBe('Recovered plan');
      expect(mockRpc.mock.calls.filter(([fn]) => fn === 'sync_plan_activation')).toHaveLength(1);
      if (destination === 'newer preview') {
        expect(storeRef?.currentPath).toBe('/preview');
        expect(view.getByRole('heading', { name: 'New preview' })).toBeTruthy();
      } else {
        expect(storeRef?.currentPath).toBe(destination === 'settings' ? '/settings' : '/plan');
        expect(view.queryByText(/no workout plan is waiting/i)).toBeNull();
      }
      view.unmount();
      await closeWorkspaceDb();
      expect(await listPlans(scope)).toHaveLength(1);
      expect(await listOutbox(scope)).toHaveLength(0);
    }
  );

  it('R3B (3): three coalesced Sync now clicks preserve backed_up acknowledgment and empty unverified queue stays local_only', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    await setPendingPreview({
      scope,
      blueprint: makeValidBlueprint('R3B-Coalesced-Ack'),
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:00:00.000Z',
    });

    let rpcEntered!: () => void;
    const rpcStarted = new Promise<void>((res) => {
      rpcEntered = res;
    });
    let releaseRpc!: () => void;
    const rpcGate = new Promise<void>((res) => {
      releaseRpc = res;
    });
    const activationRpcPlanIds: string[] = [];
    let ver = 0;

    mockRpc.mockImplementation(async (fn, args) => {
      if (fn === 'get_pro_quota_status') {
        return { data: activeQuota(false), error: null };
      }
      if (fn === 'sync_plan_activation') {
        activationRpcPlanIds.push(String(args?.p_plan_id ?? ''));
        rpcEntered();
        await rpcGate;
        ver += 1;
        return {
          data: { status: 'ok', profile_sync_version: ver, plan_sync_version: ver },
          error: null,
        };
      }
      return { data: { status: 'ok', sync_version: ver }, error: null };
    });

    mockEnqueuePlanActivationSync.mockRejectedValueOnce(new Error('Initial enqueue failure'));

    const view = renderAt('/preview');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    await act(async () => {
      await storeRef!.activatePendingPreview();
    });
    expect(storeRef?.syncBadgeState).toBe('sync_failed');

    await act(async () => {
      storeRef!.navigate('/settings');
    });
    const syncBtn = await view.findByRole('button', { name: /^sync now$/i });
    await act(async () => {
      syncBtn.click();
      syncBtn.click();
      syncBtn.click();
      await rpcStarted;
    });

    expect((await listOutbox(scope)).filter((r) => r.opType === 'activate_plan')).toHaveLength(1);

    await act(async () => {
      releaseRpc();
    });

    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    expect(activationRpcPlanIds).toHaveLength(1);

    await closeWorkspaceDb();
    expect(await listPlans(scope)).toHaveLength(1);
    expect(await listOutbox(scope)).toHaveLength(0);
    view.unmount();

    const uidEmpty = 'u-r3b-empty-ctrl';
    const scopeEmpty = `users/${uidEmpty}` as const;
    await clearWorkspace(scopeEmpty);
    await saveConfirmedIntake(scopeEmpty, makeIntake('imperial'));
    mockSessionUser = { id: uidEmpty, email: 'empty@example.com' };
    const viewEmpty = renderAt('/settings');
    await waitFor(() => expect(storeRef?.userId).toBe(uidEmpty));
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(storeRef?.syncBadgeState).toBe('local_only');
    await act(async () => {
      await storeRef!.syncNow();
    });
    expect(storeRef?.syncBadgeState).toBe('local_only');
    viewEmpty.unmount();
  });
});
