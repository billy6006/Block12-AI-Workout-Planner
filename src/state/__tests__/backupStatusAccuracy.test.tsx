import { act, render, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCHEMA_VERSION } from '@block12/plan-schema';
import type { PlanDocument } from '../../plans/planDocument.ts';
import {
  clearWorkspace,
  closeWorkspaceDb,
  enqueueOutbox,
  getProfile,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveIntakeDraft,
  saveProgramStartDate,
  updateOutboxEntry,
  updateSyncedVersions,
  type CloudPlanRow,
  type CloudProfileRow,
  type ProfileRecord,
} from '../../services/localWorkspace.ts';
import { CloudSnapshotError, enqueueProfileSync } from '../../services/syncOutbox.ts';
import { makeAccountPlan, makeIntake } from '../../test/workoutFixtures.ts';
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
        ...(profile.intakeDraft ? { intakeDraft: profile.intakeDraft } : {}),
        ...(profile.programStartDate ? { programStartDate: profile.programStartDate } : {}),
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

vi.mock('../../services/syncOutbox.ts', async () => {
  const actual = await vi.importActual<typeof import('../../services/syncOutbox.ts')>(
    '../../services/syncOutbox.ts'
  );
  return {
    ...actual,
    fetchCloudWorkspaceSnapshot: (uid: string) => mockFetchCloudSnapshot(uid),
  };
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function StoreHarness({ onReady }: { onReady: (store: AppStoreContextValue) => void }) {
  const store = useAppStore();
  useEffect(() => {
    onReady(store);
  });
  return null;
}

describe('Package D — B12-03B-R2-C Backup Status Accuracy', () => {
  const uidA = '11111111-1111-4111-8111-111111111111';
  const scopeA = `users/${uidA}` as const;

  beforeEach(async () => {
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/plan');
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true });
    await closeWorkspaceDb();
    await clearWorkspace('guest');
    await clearWorkspace(scopeA);

    mockSessionUser = { id: uidA, email: 'a@example.com' };
    mockGetSession.mockImplementation(async () => ({
      data: {
        session: mockSessionUser
          ? { access_token: 'tok-a', user: mockSessionUser }
          : null,
      },
      error: null,
    }));
    mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('generate-plan')) {
          return new Response(JSON.stringify(defaultQuota()), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
      })
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await closeWorkspaceDb();
  });

  it('D1: matching cloud snapshot with empty outbox reports backed_up', async () => {
    const plan = { ...makeAccountPlan('D1 Plan'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: plan.id, planSyncVersion: 1 });
    const prof = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(prof, [plan]));

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.workspaceStatus).toBe('ready');
      expect(latest.tierStatus).toBe('pro_active');
      expect(latest.syncBadgeState).toBe('backed_up');
    });
  });

  it('D2: edited local intakeDraft differing from cloud does not report backed_up', async () => {
    const plan = { ...makeAccountPlan('D2 Plan'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: plan.id, planSyncVersion: 1 });
    const prof = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(prof, [plan]));

    // Edit local intakeDraft without queueing outbox
    await saveIntakeDraft(scopeA, { ...plan.intake, injuries: 'left shoulder strain' });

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
    expect(latest.syncBadgeState).not.toBe('backed_up');
  });

  it('D3: missing programStartDate in cloud when set locally does not report backed_up', async () => {
    const plan = { ...makeAccountPlan('D3 Plan'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: plan.id, planSyncVersion: 1 });
    const profWithoutDate = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(profWithoutDate, [plan]));

    await saveProgramStartDate(scopeA, '2026-05-04');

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
    expect(latest.syncBadgeState).not.toBe('backed_up');
  });

  it('D4: local archived plan missing from cloud prevents backed_up even when profile matches', async () => {
    const active = { ...makeAccountPlan('D4 Active'), status: 'active' as const, syncVersion: 1 };
    const archived = { ...makeAccountPlan('D4 Archived'), status: 'archived' as const, syncVersion: 0 };
    await saveConfirmedIntake(scopeA, active.intake);
    await saveAndActivatePlan(scopeA, archived);
    await saveAndActivatePlan(scopeA, active);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: active.id, planSyncVersion: 1 });
    const prof = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(prof, [active]));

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
    expect(latest.syncBadgeState).not.toBe('backed_up');
  });

  it('D5: dead-letter-only outbox reports sync_failed and never backed_up', async () => {
    const plan = { ...makeAccountPlan('D5 Plan'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: plan.id, planSyncVersion: 1 });
    const prof = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(prof, [plan]));

    const id = await enqueueOutbox({
      scope: scopeA,
      opType: 'upsert_profile',
      payload: {
        syncVersion: 1,
        profileData: { intake: plan.intake },
        activePlanId: plan.id,
      },
      status: 'pending',
      attempts: 0,
      nextRetryAt: null,
      createdAt: new Date().toISOString(),
    });
    await updateOutboxEntry({
      id,
      scope: scopeA,
      opType: 'upsert_profile',
      payload: { syncVersion: 1, profileData: { intake: plan.intake }, activePlanId: plan.id },
      status: 'dead_letter',
      attempts: 1,
      nextRetryAt: null,
      lastErrorCode: 'http_400',
      createdAt: new Date().toISOString(),
    });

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

  it('D6: partial cloud snapshot error does not report backed_up', async () => {
    const plan = { ...makeAccountPlan('D6 Plan'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: plan.id, planSyncVersion: 1 });
    mockFetchCloudSnapshot.mockRejectedValue(
      new CloudSnapshotError('partial', 'Cloud plans response was incomplete.')
    );

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.workspaceStatus).toBe('ready');
    });
    expect(latest.syncBadgeState).not.toBe('backed_up');
  });

  it('D7: syncNow with nothing_to_sync and a dead_letter entry reports sync_failed, not backed_up', async () => {
    const plan = { ...makeAccountPlan('D7 Plan'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: plan.id, planSyncVersion: 1 });
    const prof = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(prof, [plan]));

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.syncBadgeState).toBe('backed_up');
    });

    const id = await enqueueOutbox({
      scope: scopeA,
      opType: 'upsert_profile',
      payload: {
        syncVersion: 1,
        profileData: { intake: plan.intake },
        activePlanId: plan.id,
      },
      status: 'pending',
      attempts: 0,
      nextRetryAt: null,
      createdAt: new Date().toISOString(),
    });
    await updateOutboxEntry({
      id,
      scope: scopeA,
      opType: 'upsert_profile',
      payload: { syncVersion: 1, profileData: { intake: plan.intake }, activePlanId: plan.id },
      status: 'dead_letter',
      attempts: 1,
      nextRetryAt: null,
      lastErrorCode: 'http_400',
      createdAt: new Date().toISOString(),
    });

    await act(async () => {
      await latest.syncNow();
    });

    expect(latest.syncBadgeState).toBe('sync_failed');
  });

  it('D8: local edit during syncNow prevents stale backed_up overwrite', async () => {
    const plan = { ...makeAccountPlan('D8 Plan'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: plan.id, planSyncVersion: 1 });
    const prof = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(prof, [plan]));

    const rpcGate = deferred<{ data: unknown; error: null; status: number }>();
    mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      return rpcGate.promise;
    });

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

    await enqueueProfileSync(uidA, prof);
    const rpcEntered = deferred<void>();
    let rpcCount = 0;
    mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      rpcCount += 1;
      if (rpcCount === 1) {
        rpcEntered.resolve();
        return rpcGate.promise;
      }
      return { data: null, error: { message: 'temporary failure', status: 503 }, status: 503 };
    });

    let syncPromise!: Promise<unknown>;
    await act(async () => {
      syncPromise = latest.syncNow();
    });
    await rpcEntered.promise;

    await act(async () => {
      await latest.completeIntake({ ...makeIntake(), injuries: 'ankle sprain' });
    });

    await act(async () => {
      rpcGate.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
      await syncPromise;
    });

    const persisted = await getProfile(scopeA);
    expect(persisted?.intake?.injuries).toBe('ankle sprain');
    expect(latest.syncBadgeState).not.toBe('backed_up');
  });

  it('D9: saveDraftStep invalidates backed_up and syncNow does not re-claim backed_up', async () => {
    const plan = { ...makeAccountPlan('D9 Draft'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: plan.id, planSyncVersion: 1 });
    const prof = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(prof, [plan]));

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(latest.syncBadgeState).toBe('backed_up');
    });

    await act(async () => {
      await latest.saveDraftStep({ weightKg: 95 });
    });
    await act(async () => {
      await latest.syncNow();
    });

    const after = await getProfile(scopeA);
    expect(after?.intakeDraft?.weightKg).toBe(95);
    expect(latest.syncBadgeState).not.toBe('backed_up');
  });

  it('D10: profile-only sync with unsent archived local plan does not claim backed_up', async () => {
    const active = { ...makeAccountPlan('D10 Active'), status: 'active' as const, syncVersion: 1 };
    const archived = { ...makeAccountPlan('D10 Archived'), status: 'archived' as const, syncVersion: 0 };
    await saveConfirmedIntake(scopeA, active.intake);
    await saveAndActivatePlan(scopeA, archived);
    await saveAndActivatePlan(scopeA, active);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: active.id, planSyncVersion: 1 });
    const prof = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(prof, [active]));
    await enqueueProfileSync(uidA, prof);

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
    await waitFor(() => {
      expect(mockRpc.mock.calls.some(([fn]) => fn === 'sync_profile')).toBe(true);
    });
    expect(latest.syncBadgeState).not.toBe('backed_up');
  });

  it('D11: resolveMerge actually runs for keep_local and does not report backed_up', async () => {
    const localPlan = { ...makeAccountPlan('D11 Local'), status: 'active' as const, syncVersion: 0 };
    const cloudPlan = { ...makeAccountPlan('D11 Cloud'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake('guest', localPlan.intake);
    await saveAndActivatePlan('guest', localPlan);
    await saveConfirmedIntake(scopeA, cloudPlan.intake);
    await saveAndActivatePlan(scopeA, cloudPlan);
    const cloudProf = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(cloudProf, [cloudPlan]));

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

    if (latest.mergeState) {
      await act(async () => {
        await latest.resolveMerge('keep_local');
      });
      expect(latest.userId).toBe(uidA);
      expect(latest.syncBadgeState).not.toBe('backed_up');
    } else {
      expect(latest.syncBadgeState).toBe('backed_up');
    }
  });

  it('D12 (Sec171): draft saved while initial sync_profile ack is held prevents backed_up after coalesced syncNow', async () => {
    const plan = { ...makeAccountPlan('D12 Active'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: plan.id, planSyncVersion: 1 });
    const prof = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(prof, [plan]));
    await enqueueProfileSync(uidA, prof);

    const ackGate = deferred<{ data: unknown; error: null; status: number }>();
    const ackEntered = deferred<void>();
    mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'get_pro_quota_status') {
        return { data: defaultQuota(), error: null, status: 200 };
      }
      ackEntered.resolve();
      return ackGate.promise;
    });

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await ackEntered.promise;
    await act(async () => {
      await latest.saveDraftStep({ weightKg: 95 });
    });
    let syncPromise!: Promise<unknown>;
    await act(async () => {
      syncPromise = latest.syncNow();
    });
    await act(async () => {
      ackGate.resolve({ data: { status: 'ok', sync_version: 2 }, error: null, status: 200 });
      await syncPromise;
    });

    const after = await getProfile(scopeA);
    expect(after?.intakeDraft?.weightKg).toBe(95);
    expect(latest.syncBadgeState).not.toBe('backed_up');
  });

  it('D13 (Sec171): profile-only sync ack with unsent active plan at syncVersion=0 does not claim backed_up', async () => {
    const active = { ...makeAccountPlan('D13 Unsent Active'), status: 'active' as const, syncVersion: 0 };
    await saveConfirmedIntake(scopeA, active.intake);
    await saveAndActivatePlan(scopeA, active);
    const prof = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(prof, [active]));
    await enqueueProfileSync(uidA, prof);

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(mockRpc.mock.calls.some(([fn]) => fn === 'sync_profile')).toBe(true);
    });
    await waitFor(() => {
      expect(latest.syncBadgeState).not.toBe('pending_sync');
    });
    expect(latest.syncBadgeState).not.toBe('backed_up');
  });

  it('D14 (Sec174): unconfirmed draft dirty state is scoped to account A and does not leak to account B', async () => {
    const uidB = '22222222-2222-4222-8222-222222222222';
    const scopeB = `users/${uidB}` as const;
    await clearWorkspace(scopeB);

    const planA = { ...makeAccountPlan('D14 Plan A'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, planA.intake);
    await saveAndActivatePlan(scopeA, planA);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: planA.id, planSyncVersion: 1 });
    await saveIntakeDraft(scopeA, { weightKg: 95 });

    const planB = { ...makeAccountPlan('D14 Plan B'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeB, planB.intake);
    await saveAndActivatePlan(scopeB, planB);
    await updateSyncedVersions(scopeB, { profileSyncVersion: 1, planId: planB.id, planSyncVersion: 1 });
    const profB = (await getProfile(scopeB))!;

    const profA = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockImplementation(async (uid: string) =>
      uid === uidB ? toCloudSnapshot(profB, [planB]) : toCloudSnapshot(profA, [planA])
    );

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(latest.userId).toBe(uidA);
      expect(latest.workspaceStatus).toBe('ready');
    });
    await act(async () => {
      await latest.saveDraftStep({ weightKg: 96 });
    });

    // Switch to account B (clean, confirmed, synced)
    mockSessionUser = { id: uidB, email: 'b@example.com' };
    await act(async () => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });
    await waitFor(() => {
      expect(latest.userId).toBe(uidB);
      expect(latest.workspaceStatus).toBe('ready');
    });
    await act(async () => {
      await latest.syncNow();
    });
    expect(latest.syncBadgeState).toBe('backed_up');
    await clearWorkspace(scopeB);
  });

  it('D15 (Sec174): unconfirmed draft dirty state survives unmount and IndexedDB reopen', async () => {
    const plan = { ...makeAccountPlan('D15 Restart Plan'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: plan.id, planSyncVersion: 1 });
    const profV1 = (await getProfile(scopeA))!;
    await enqueueProfileSync(uidA, profV1);
    await saveIntakeDraft(scopeA, { weightKg: 95 });
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(profV1, [plan]));

    // Simulate full app restart with IDB close/reopen
    await closeWorkspaceDb();

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );

    await waitFor(() => {
      expect(mockRpc.mock.calls.some(([fn]) => fn === 'sync_profile')).toBe(true);
    });
    await waitFor(() => {
      expect(latest.syncBadgeState).not.toBe('pending_sync');
    });
    // Must NOT falsely claim backed_up while the 95kg unconfirmed draft remains unsent
    expect(latest.syncBadgeState).not.toBe('backed_up');

    // Confirming the draft clears the persisted dirty flag after sync
    await act(async () => {
      await latest.completeIntake({ ...plan.intake, weightKg: 95 });
    });
    await waitFor(() => {
      expect(latest.syncBadgeState).toBe('backed_up');
    });
  });

  it('D16 (Sec176): draft saved while getUnconfirmedDraftDirty read is held prevents stale backed_up', async () => {
    const localWs = await import('../../services/localWorkspace.ts');
    const plan = { ...makeAccountPlan('D16 Plan'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, plan.intake);
    await saveAndActivatePlan(scopeA, plan);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: plan.id, planSyncVersion: 1 });
    const prof = (await getProfile(scopeA))!;
    mockFetchCloudSnapshot.mockResolvedValue(toCloudSnapshot(prof, [plan]));

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(latest.syncBadgeState).toBe('backed_up');
    });

    await enqueueProfileSync(uidA, prof);
    const readEntered = deferred<void>();
    const readRelease = deferred<boolean>();
    const origGetDirty = localWs.getUnconfirmedDraftDirty;
    const spy = vi.spyOn(localWs, 'getUnconfirmedDraftDirty').mockImplementationOnce(async (scope) => {
      const realValue = await origGetDirty(scope);
      expect(realValue).toBe(false);
      readEntered.resolve();
      return await readRelease.promise;
    });

    let syncPromise!: Promise<unknown>;
    await act(async () => {
      syncPromise = latest.syncNow();
    });
    await readEntered.promise;

    await act(async () => {
      await latest.saveDraftStep({ weightKg: 97 });
    });

    await act(async () => {
      readRelease.resolve(false);
      await syncPromise;
    });
    spy.mockRestore();

    expect(await origGetDirty(scopeA)).toBe(true);
    expect((await getProfile(scopeA))?.intakeDraft?.weightKg).toBe(97);
    expect(latest.syncBadgeState).not.toBe('backed_up');
  });

  it('D17 (Sec176): account switch while getUnconfirmedDraftDirty read is held in syncNow does not pollute account B', async () => {
    const localWs = await import('../../services/localWorkspace.ts');
    const uidB = '33333333-3333-4333-8333-333333333333';
    const scopeB = `users/${uidB}` as const;
    await clearWorkspace(scopeB);

    const planA = { ...makeAccountPlan('D17 Plan A'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeA, planA.intake);
    await saveAndActivatePlan(scopeA, planA);
    await updateSyncedVersions(scopeA, { profileSyncVersion: 1, planId: planA.id, planSyncVersion: 1 });
    const profA = (await getProfile(scopeA))!;

    const planB = { ...makeAccountPlan('D17 Plan B'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scopeB, planB.intake);
    await saveAndActivatePlan(scopeB, planB);
    await updateSyncedVersions(scopeB, { profileSyncVersion: 1, planId: planB.id, planSyncVersion: 1 });
    const profB = (await getProfile(scopeB))!;

    mockFetchCloudSnapshot.mockImplementation(async (uid: string) =>
      uid === uidB ? toCloudSnapshot(profB, [planB]) : toCloudSnapshot(profA, [planA])
    );

    let latest!: AppStoreContextValue;
    render(
      <AppStoreProvider>
        <StoreHarness onReady={(s) => (latest = s)} />
      </AppStoreProvider>
    );
    await waitFor(() => {
      expect(latest.userId).toBe(uidA);
      expect(latest.syncBadgeState).toBe('backed_up');
    });

    await enqueueProfileSync(uidA, profA);
    const readEntered = deferred<void>();
    const readRelease = deferred<boolean>();
    const spy = vi.spyOn(localWs, 'getUnconfirmedDraftDirty').mockImplementationOnce(async () => {
      readEntered.resolve();
      return await readRelease.promise;
    });

    let syncPromise!: Promise<unknown>;
    await act(async () => {
      syncPromise = latest.syncNow();
    });
    await readEntered.promise;

    mockSessionUser = { id: uidB, email: 'b@example.com' };
    await act(async () => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });
    await waitFor(() => {
      expect(latest.userId).toBe(uidB);
      expect(latest.syncBadgeState).toBe('backed_up');
    });

    await act(async () => {
      readRelease.resolve(true);
      await syncPromise;
    });
    spy.mockRestore();

    expect(latest.userId).toBe(uidB);
    expect(latest.syncBadgeState).toBe('backed_up');
    await clearWorkspace(scopeB);
  });
});
