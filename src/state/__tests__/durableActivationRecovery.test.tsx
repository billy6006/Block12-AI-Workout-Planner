import { act, render, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCHEMA_VERSION } from '@block12/plan-schema';
import type { PlanDocument } from '../../plans/planDocument.ts';
import {
  activatePendingPreviewAtomically,
  clearWorkspace,
  closeWorkspaceDb,
  enqueueActivationOutboxAndClearRecovery,
  getPendingActivationRecovery,
  getProfile,
  listOutbox,
  saveAndActivatePlan,
  saveConfirmedIntake,
  setPendingPreview,
  type CloudPlanRow,
  type CloudProfileRow,
  type ProfileRecord,
} from '../../services/localWorkspace.ts';
import { enqueuePlanActivationSync, flushOutbox } from '../../services/syncOutbox.ts';
import { makeAccountPlan } from '../../test/workoutFixtures.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';

function toCloudSnapshot(
  profile: ProfileRecord,
  plans: PlanDocument[]
): { profile: CloudProfileRow; plans: CloudPlanRow[] } {
  return {
    profile: {
      active_plan_id: profile.activePlanId,
      sync_version: profile.syncVersion,
      profile_data: {
        ...(profile.intake ? { intake: profile.intake } : {}),
      },
      updated_at: profile.updatedAt,
    },
    plans: plans.map((p) => ({
      id: p.id,
      origin: p.origin,
      status: p.status,
      sync_version: p.syncVersion,
      schema_version: SCHEMA_VERSION,
      plan_data: p as unknown as Record<string, unknown>,
      created_at: p.createdAt,
      updated_at: p.updatedAt,
    })),
  };
}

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

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: () => mockGetSession(),
      signOut: () => mockSignOut(),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => undefined } } }),
    },
    rpc: (fn: string, args?: Record<string, unknown>) => mockRpc(fn, args),
  }),
}));

vi.mock('../../services/stripeClient.ts', () => ({
  reconcileSubscription: () => mockReconcile(),
}));

vi.mock('../../services/syncOutbox.ts', async () => {
  const actual = await vi.importActual<typeof import('../../services/syncOutbox.ts')>(
    '../../services/syncOutbox.ts'
  );
  return {
    ...actual,
    fetchCloudWorkspaceSnapshot: (uid: string) => mockFetchCloudSnapshot(uid),
  };
});

function StoreHarness({ onReady }: { onReady: (store: AppStoreContextValue) => void }) {
  const store = useAppStore();
  useEffect(() => {
    onReady(store);
  });
  return null;
}

describe('Package F — Durable Cross-Restart Activation Recovery', () => {
  const uidA = '33333333-3333-4333-8333-333333333333';
  const scopeA = `users/${uidA}` as const;
  const uidB = '44444444-4444-4444-8444-444444444444';
  const scopeB = `users/${uidB}` as const;

  beforeEach(async () => {
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/plan');
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    await closeWorkspaceDb();
    await clearWorkspace(scopeA);
    await clearWorkspace(scopeB);

    mockSessionUser = { id: uidA, email: 'a@example.com' };
    mockGetSession.mockImplementation(async () => ({
      data: {
        session: mockSessionUser
          ? { access_token: 'tok', user: mockSessionUser }
          : null,
      },
      error: null,
    }));
    mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2, profile_sync_version: 2, plan_sync_version: 1 }, error: null, status: 200 };
    });
  });

  afterEach(async () => {
    await closeWorkspaceDb();
  });

  it('F1: recovers pending activation across full DB close and AppStoreProvider remount', async () => {
    const prevPlan = { ...makeAccountPlan('F1 Prev'), status: 'active' as const, syncVersion: 1 };
    const newPlan = { ...makeAccountPlan('F1 New'), status: 'active' as const, syncVersion: 0 };
    await saveConfirmedIntake(scopeA, prevPlan.intake);
    await saveAndActivatePlan(scopeA, prevPlan);

    const preview = {
      scope: scopeA,
      blueprint: {
        programName: newPlan.programName,
        phases: [
          {
            startWeek: 1,
            endWeek: 2,
            phaseName: 'Base',
            sessions: [{ dayNumber: 1, focusLabel: 'Day 1', exercises: [{ name: 'Squat', sets: 3, repRange: '8-10', restSeconds: 120, progressionNote: 'Add 5 lbs.' }] }],
          },
          {
            startWeek: 3,
            endWeek: 4,
            phaseName: 'Peak',
            sessions: [{ dayNumber: 1, focusLabel: 'Day 1', exercises: [{ name: 'Squat', sets: 4, repRange: '6-8', restSeconds: 150, progressionNote: 'Add 5 lbs.' }] }],
          },
        ],
      },
      intake: newPlan.intake,
      origin: newPlan.origin,
      createdAt: new Date().toISOString(),
    };
    await setPendingPreview(preview);

    // Simulate atomic local activation succeeded, but process restarted BEFORE outbox enqueue
    const res = await activatePendingPreviewAtomically(scopeA, preview, newPlan);
    expect(res.activated).toBe(true);
    expect(await listOutbox(scopeA)).toHaveLength(0);

    // Full restart: close IndexedDB and mount a brand new AppStoreProvider (zero in-memory refs)
    // Cloud has no conflicting plan yet (e.g., first activation never reached cloud)
    await closeWorkspaceDb();
    mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'get_pro_quota_status') {
        return {
          data: { ...defaultQuota(), has_active_cloud_data: false },
          error: null,
          status: 200,
        };
      }
      return {
        data: { status: 'ok', sync_version: 2, profile_sync_version: 2, plan_sync_version: 1 },
        error: null,
        status: 200,
      };
    });
    mockFetchCloudSnapshot.mockResolvedValue({ profile: null, plans: [] });

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.workspaceStatus).toBe('ready');
      expect(latest.tierStatus).toBe('pro_active');
    });

    await act(async () => {
      await latest.syncNow();
    });

    const outboxAfter = await listOutbox(scopeA);
    const rpcCalls = mockRpc.mock.calls.filter(([fn]) => fn !== 'get_pro_quota_status');
    // Either durably enqueued OR already flushed via RPC
    expect(outboxAfter.length > 0 || rpcCalls.length > 0).toBe(true);
  });

  it('F2: durable activation recovery marker stays isolated per account scope', async () => {
    const planA = { ...makeAccountPlan('F2 A'), status: 'active' as const, syncVersion: 0 };
    const previewA = {
      scope: scopeA,
      blueprint: {
        programName: planA.programName,
        phases: [
          {
            startWeek: 1,
            endWeek: 2,
            phaseName: 'Base',
            sessions: [{ dayNumber: 1, focusLabel: 'Day 1', exercises: [{ name: 'Squat', sets: 3, repRange: '8-10', restSeconds: 120, progressionNote: 'Add 5 lbs.' }] }],
          },
          {
            startWeek: 3,
            endWeek: 4,
            phaseName: 'Peak',
            sessions: [{ dayNumber: 1, focusLabel: 'Day 1', exercises: [{ name: 'Squat', sets: 4, repRange: '6-8', restSeconds: 150, progressionNote: 'Add 5 lbs.' }] }],
          },
        ],
      },
      intake: planA.intake,
      origin: planA.origin,
      createdAt: new Date().toISOString(),
    };
    await setPendingPreview(previewA);
    await activatePendingPreviewAtomically(scopeA, previewA, planA);

    // Switch to account B — must NOT enqueue account A's activation
    mockSessionUser = { id: uidB, email: 'b@example.com' };
    mockFetchCloudSnapshot.mockResolvedValue({ profile: null, plans: [] });
    await closeWorkspaceDb();

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.workspaceStatus).toBe('ready');
      expect(latest.userId).toBe(uidB);
    });

    expect(await listOutbox(scopeB)).toHaveLength(0);
    expect(await listOutbox(scopeA)).toHaveLength(0);
  });

  it('F3: startup reports sync_failed (never backed_up) when durable recovery marker exists', async () => {
    const planA = { ...makeAccountPlan('F3 A'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, planA.intake);
    const previewA = {
      scope: scopeA,
      blueprint: {
        programName: planA.programName,
        phases: [
          {
            startWeek: 1,
            endWeek: 2,
            phaseName: 'Base',
            sessions: [{ dayNumber: 1, focusLabel: 'Day 1', exercises: [{ name: 'Squat', sets: 3, repRange: '8-10', restSeconds: 120, progressionNote: 'Add 5 lbs.' }] }],
          },
          {
            startWeek: 3,
            endWeek: 4,
            phaseName: 'Peak',
            sessions: [{ dayNumber: 1, focusLabel: 'Day 1', exercises: [{ name: 'Squat', sets: 4, repRange: '6-8', restSeconds: 150, progressionNote: 'Add 5 lbs.' }] }],
          },
        ],
      },
      intake: planA.intake,
      origin: planA.origin,
      createdAt: new Date().toISOString(),
    };
    await setPendingPreview(previewA);
    await activatePendingPreviewAtomically(scopeA, previewA, planA);
    const prof = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(prof, [planA]));
    await closeWorkspaceDb();

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.workspaceStatus).toBe('ready');
      expect(latest.tierStatus).toBe('pro_active');
      expect(latest.syncBadgeState).toBe('sync_failed');
    });
  });

  it('F4: enqueuePlanActivationSync atomically retires durable marker so restart never double-activates', async () => {
    const planA = { ...makeAccountPlan('F4 A'), status: 'active' as const, syncVersion: 0 };
    const previewA = {
      scope: scopeA,
      blueprint: {
        programName: planA.programName,
        phases: [
          {
            startWeek: 1,
            endWeek: 2,
            phaseName: 'Base',
            sessions: [{ dayNumber: 1, focusLabel: 'Day 1', exercises: [{ name: 'Squat', sets: 3, repRange: '8-10', restSeconds: 120, progressionNote: 'Add 5 lbs.' }] }],
          },
          {
            startWeek: 3,
            endWeek: 4,
            phaseName: 'Peak',
            sessions: [{ dayNumber: 1, focusLabel: 'Day 1', exercises: [{ name: 'Squat', sets: 4, repRange: '6-8', restSeconds: 150, progressionNote: 'Add 5 lbs.' }] }],
          },
        ],
      },
      intake: planA.intake,
      origin: planA.origin,
      createdAt: new Date().toISOString(),
    };
    await setPendingPreview(previewA);
    const actRes = await activatePendingPreviewAtomically(scopeA, previewA, planA);
    expect(actRes.activated).toBe(true);
    if (!actRes.activated) return;

    await enqueuePlanActivationSync(uidA, actRes.profile, actRes.plan, actRes.prunedPlanIds);
    expect(await getPendingActivationRecovery(scopeA)).toBeUndefined();

    const activationPlanIds: string[] = [];
    const flushRes = await flushOutbox(uidA, {
      callRpc: async (fn, args) => {
        if (fn === 'sync_plan_activation') {
          activationPlanIds.push(String(args.p_plan_id ?? ''));
          return {
            data: { status: 'ok', profile_sync_version: 1, plan_sync_version: 1 },
            error: null,
            status: 200,
          };
        }
        return { data: { status: 'ok', sync_version: 1 }, error: null, status: 200 };
      },
      fetchCloudSnapshot: async () => ({ profile: null, plans: [] }),
      reconcile: async () => ({ status: 'active' as const, cached: false }),
    });
    expect(flushRes.state).toBe('backed_up');
    expect(activationPlanIds).toEqual([planA.id]);

    // Close DB and remount fresh provider with matching cloud snapshot
    await closeWorkspaceDb();
    const profAfter = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(
      toCloudSnapshot(profAfter, [{ ...planA, syncVersion: 1 }])
    );

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(latest.workspaceStatus).toBe('ready');
      expect(latest.tierStatus).toBe('pro_active');
    });
    await act(async () => {
      await latest.syncNow();
    });

    const secondSessionActivations = mockRpc.mock.calls.filter(
      ([fn]) => fn === 'sync_plan_activation'
    );
    expect(secondSessionActivations).toHaveLength(0);
    expect(activationPlanIds).toHaveLength(1);
  });

  it('F5 (Sec171): synchronous error in meta store put rolls back outbox add and keeps marker intact', async () => {
    const planA = { ...makeAccountPlan('F5 Rollback'), status: 'active' as const, syncVersion: 0 };
    const previewA = {
      scope: scopeA,
      blueprint: {
        programName: planA.programName,
        phases: [
          {
            startWeek: 1,
            endWeek: 2,
            phaseName: 'Base',
            sessions: [{ dayNumber: 1, focusLabel: 'Day 1', exercises: [{ name: 'Squat', sets: 3, repRange: '8-10', restSeconds: 120, progressionNote: 'Add 5 lbs.' }] }],
          },
          {
            startWeek: 3,
            endWeek: 4,
            phaseName: 'Peak',
            sessions: [{ dayNumber: 1, focusLabel: 'Day 1', exercises: [{ name: 'Squat', sets: 4, repRange: '6-8', restSeconds: 150, progressionNote: 'Add 5 lbs.' }] }],
          },
        ],
      },
      intake: planA.intake,
      origin: planA.origin,
      createdAt: new Date().toISOString(),
    };
    await setPendingPreview(previewA);
    const actRes = await activatePendingPreviewAtomically(scopeA, previewA, planA);
    expect(actRes.activated).toBe(true);
    if (!actRes.activated) return;

    // Force synchronous InvalidStateError on IDBObjectStore.prototype.put for the meta store only
    const origPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey
    ) {
      if (this.name === 'meta') {
        throw new DOMException('Simulated synchronous meta put error', 'InvalidStateError');
      }
      return origPut.call(this, value, key);
    });

    try {
      await expect(
        enqueueActivationOutboxAndClearRecovery(
          {
            scope: scopeA,
            opType: 'activate_plan',
            payload: { planId: planA.id },
            status: 'pending',
            attempts: 0,
            nextRetryAt: null,
            createdAt: new Date().toISOString(),
          },
          planA.id
        )
      ).rejects.toThrow();
    } finally {
      putSpy.mockRestore();
    }

    await closeWorkspaceDb();
    expect(await listOutbox(scopeA)).toHaveLength(0);
    expect((await getPendingActivationRecovery(scopeA))?.planId).toBe(planA.id);
  });

  it('F6 (Sec171): two simultaneous enqueuePlanActivationSync calls deduplicate into one outbox row', async () => {
    const planA = { ...makeAccountPlan('F6 Dedup'), status: 'active' as const, syncVersion: 0 };
    const previewA = {
      scope: scopeA,
      blueprint: {
        programName: planA.programName,
        phases: [
          {
            startWeek: 1,
            endWeek: 2,
            phaseName: 'Base',
            sessions: [{ dayNumber: 1, focusLabel: 'Day 1', exercises: [{ name: 'Squat', sets: 3, repRange: '8-10', restSeconds: 120, progressionNote: 'Add 5 lbs.' }] }],
          },
          {
            startWeek: 3,
            endWeek: 4,
            phaseName: 'Peak',
            sessions: [{ dayNumber: 1, focusLabel: 'Day 1', exercises: [{ name: 'Squat', sets: 4, repRange: '6-8', restSeconds: 150, progressionNote: 'Add 5 lbs.' }] }],
          },
        ],
      },
      intake: planA.intake,
      origin: planA.origin,
      createdAt: new Date().toISOString(),
    };
    await setPendingPreview(previewA);
    const actRes = await activatePendingPreviewAtomically(scopeA, previewA, planA);
    expect(actRes.activated).toBe(true);
    if (!actRes.activated) return;

    await Promise.all([
      enqueuePlanActivationSync(uidA, actRes.profile, actRes.plan, actRes.prunedPlanIds),
      enqueuePlanActivationSync(uidA, actRes.profile, actRes.plan, actRes.prunedPlanIds),
    ]);

    const rows = await listOutbox(scopeA);
    expect(rows).toHaveLength(1);
    expect(rows[0].opType).toBe('activate_plan');
    expect(rows[0].payload.planId).toBe(planA.id);
  });
});
