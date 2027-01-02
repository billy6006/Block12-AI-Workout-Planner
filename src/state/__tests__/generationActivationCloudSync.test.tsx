import { act, render, waitFor } from '@testing-library/react';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import {
  clearWorkspace,
  closeWorkspaceDb,
  getInFlightGeneration,
  getPendingPreview,
  listPlans,
  saveAndActivatePlan,
  saveConfirmedIntake,
  setInFlightGeneration,
  type CloudPlanRow,
  type CloudProfileRow,
} from '../../services/localWorkspace.ts';
import { generateProPlan } from '../../services/proGenerationService.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../appStore.tsx';
import { makeAccountPlan, makeIntake } from '../../test/workoutFixtures.ts';

let mockSessionUser: { id: string; email: string } | null = null;
const mockRpc = vi.fn<
  (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message?: string; status?: number } | null }>
>();
const mockFetchCloudSnapshot = vi.fn<
  (uid: string) => Promise<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>
>();
const { mockEnqueuePlanActivationSync, enqueueHolder } = vi.hoisted(() => ({
  mockEnqueuePlanActivationSync: vi.fn(),
  enqueueHolder: {
    actual: null as null | ((...args: unknown[]) => Promise<unknown>),
  },
}));
const mockReconcile = vi.fn<() => Promise<{ status: string; cached: boolean }>>();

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
      onAuthStateChange: () => ({
        data: { subscription: { unsubscribe: () => undefined } },
      }),
    },
    rpc: (fn: string, args?: Record<string, unknown>) => mockRpc(fn, args),
  }),
}));

vi.mock('../../services/stripeClient.ts', () => ({
  reconcileSubscription: () => mockReconcile(),
}));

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

function makeQuota(hasActiveCloudData: boolean) {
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

function makeSnapshot(plan: ReturnType<typeof makeAccountPlan>, intake = makeIntake('imperial')) {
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

describe('Package D mounted: generation to activation cloud sync integrity', () => {
  const uid = 'u-pkg-d-mounted';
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
    mockSessionUser = { id: uid, email: 'pkgd@example.com' };
    mockRpc.mockReset();
    mockFetchCloudSnapshot.mockReset();
    mockEnqueuePlanActivationSync.mockReset();
    mockEnqueuePlanActivationSync.mockImplementation((...args) =>
      enqueueHolder.actual!(...args)
    );
    mockReconcile.mockReset();
    mockReconcile.mockResolvedValue({ status: 'active', cached: false });
    await clearWorkspace(scope);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('matching cloud data during generation and preview avoids false conflict and syncs single activation', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    const activePlan = makeAccountPlan('Synced-Active', 'pro_ai');
    await saveAndActivatePlan(scope, activePlan);
    await setInFlightGeneration({
      scope,
      idempotencyKey: 'idem-pkg-d-in-flight',
      requestId: 'req-pkg-d-in-flight',
      intake,
      createdAt: '2026-12-29T10:00:00.000Z',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    mockFetchCloudSnapshot.mockResolvedValue(makeSnapshot(activePlan, intake));
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: makeQuota(true), error: null };
      }
      return { data: { status: 'ok', sync_version: 2, profile_sync_version: 2, plan_sync_version: 2 }, error: null };
    });

    const view = renderAt('/plan');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    expect(await getInFlightGeneration(scope)).toBeTruthy();

    await act(async () => {
      const gen = await generateProPlan(uid, intake, {
        customDeps: {
          supabaseUrl: 'https://proj.supabase.co',
          anonKey: 'anon-key',
          isOnline: () => true,
          getAccessToken: async () => 'jwt',
          sleep: async () => {},
          ...storeRef!.createProGenerationGuard(uid),
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                blueprint: makeValidBlueprint('Next-AI-Plan'),
                request_id: 'req-pkg-d-in-flight',
                schema_version: 1,
              }),
              { status: 200 }
            ),
        },
      });
      expect(gen.ok).toBe(true);
    });

    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    expect(await getPendingPreview(scope)).toBeTruthy();

    await act(async () => {
      await storeRef!.hydrateUserPreview();
      storeRef!.navigate('/preview');
    });
    await waitFor(() => expect(storeRef?.pendingPreview?.blueprint.programName).toBe('Next-AI-Plan'));

    const activateBtn = await view.findByRole('button', { name: /^activate plan$/i });
    await act(async () => {
      activateBtn.click();
    });

    await waitFor(() => expect(storeRef?.currentPath).toBe('/plan'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(1);

    await closeWorkspaceDb();
    const plans = await listPlans(scope);
    expect(plans).toHaveLength(2);
    expect(plans.find((p) => p.status === 'active')?.programName).toBe('Next-AI-Plan');
    expect(await getPendingPreview(scope)).toBeUndefined();
    view.unmount();
  });

  it('divergent cloud plan preserves conflict_local_cloud, known conflict, and preview discard safety', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    const localPlan = makeAccountPlan('Local-Active', 'pro_ai');
    await saveAndActivatePlan(scope, localPlan);
    const divergentCloud = makeSnapshot(localPlan, intake);
    divergentCloud.plans[0].plan_data = {
      ...divergentCloud.plans[0].plan_data,
      programName: 'Cloud-Different',
    };

    mockFetchCloudSnapshot.mockResolvedValue(divergentCloud);
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: makeQuota(true), error: null };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null };
    });

    const view = renderAt('/plan');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

    await act(async () => {
      await storeRef!.stagePreviewBlueprint(makeValidBlueprint('Discardable'), intake, 'pro_ai');
    });
    await waitFor(() => expect(storeRef?.currentPath).toBe('/preview'));
    await act(async () => {
      await storeRef!.discardPreview();
    });

    await closeWorkspaceDb();
    expect(await getPendingPreview(scope)).toBeUndefined();
    expect((await listPlans(scope)).find((p) => p.status === 'active')?.programName).toBe(
      'Local-Active'
    );
    view.unmount();
  });

  it('no-cloud control generates, previews, and activates cleanly', async () => {
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    mockFetchCloudSnapshot.mockResolvedValue({ profile: null, plans: [] });
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: makeQuota(false), error: null };
      }
      return { data: { status: 'ok', sync_version: 1, profile_sync_version: 1, plan_sync_version: 1 }, error: null };
    });

    const view = renderAt('/pro');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    await act(async () => {
      const gen = await generateProPlan(uid, intake, {
        customDeps: {
          supabaseUrl: 'https://proj.supabase.co',
          anonKey: 'anon-key',
          isOnline: () => true,
          getAccessToken: async () => 'jwt',
          sleep: async () => {},
          ...storeRef!.createProGenerationGuard(uid),
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                blueprint: makeValidBlueprint('No-Cloud-First'),
                request_id: 'req-no-cloud',
                schema_version: 1,
              }),
              { status: 200 }
            ),
        },
      });
      expect(gen.ok).toBe(true);
      await storeRef!.hydrateUserPreview();
      storeRef!.navigate('/preview');
    });

    await waitFor(() => expect(storeRef?.pendingPreview?.blueprint.programName).toBe('No-Cloud-First'));
    await act(async () => {
      await storeRef!.activatePendingPreview();
    });
    await waitFor(() => expect(storeRef?.currentPath).toBe('/plan'));
    expect(mockEnqueuePlanActivationSync).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});
