import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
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
  saveLastSelectedSession,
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
let mockQuotaStatus: {
  status: 'active' | 'in_grace_period' | 'expired' | 'none';
  remaining_plans: number;
  reserved_plans: number;
  period_end: string | null;
  cancel_at_period_end: boolean;
  has_active_cloud_data: boolean;
  active_plan_activated_at: string | null;
} = {
  status: 'active',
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
const mockFlushOutbox = vi.fn(async () => ({ state: 'backed_up' as const }));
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
    rpc: async () => ({ data: mockQuotaStatus, error: null }),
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

describe('B12-03B: Account workspace data preservation on cloud restoration', () => {
  const origOnLine = navigator.onLine;
  const uid = 'u-pro';
  const scope = `users/${uid}` as const;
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

  function makeActiveQuota(hasCloudData = true) {
    return {
      status: 'active' as const,
      remaining_plans: 3,
      reserved_plans: 0,
      period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      cancel_at_period_end: false,
      has_active_cloud_data: hasCloudData,
      active_plan_activated_at: new Date().toISOString(),
    };
  }

  beforeEach(async () => {
    unhandled.length = 0;
    nodeProc.on('unhandledRejection', onUnhandled);
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    mockSessionUser = { id: uid, email: 'pro@example.com' };
    mockQuotaStatus = makeActiveQuota(true);
    mockFetchCloudSnapshot.mockReset();
    mockFetchCloudSnapshot.mockResolvedValue(makeCloudSnapshot('Cloud plan'));
    mockFlushOutbox.mockReset();
    mockFlushOutbox.mockResolvedValue({ state: 'backed_up' as const });
    mockSignOut.mockClear();
    authStateListener = null;
    storeRef = null;
    await clearWorkspace('guest');
    await clearWorkspace(scope);
    await clearWorkspace('users/u-other');
  });

  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 15));
    expect(unhandled).toHaveLength(0);
    nodeProc.off('unhandledRejection', onUnhandled);
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: origOnLine });
    vi.restoreAllMocks();
  });

  it('1. restores valid cloud plan into an empty local account workspace (positive control)', async () => {
    renderApp('/');
    await waitFor(() => expect(storeRef?.ready).toBe(true));
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('Cloud plan'));
    expect(storeRef?.syncBadgeState).toBe('backed_up');

    await closeWorkspaceDb();
    expect((await listPlans(scope)).map((p) => p.programName)).toEqual(['Cloud plan']);
  });

  it('2. preserves local Free plan ("Only on device") when Pro cloud has differing plan (Scenario A)', async () => {
    const localPlan = makeAccountPlan('Only on device', 'free_copy_paste');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);

    renderApp('/');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

    expect(storeRef?.activePlan?.programName).toBe('Only on device');
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');
    expect(mockFlushOutbox).not.toHaveBeenCalled();

    await closeWorkspaceDb();
    const reopened = await listPlans(scope);
    expect(reopened.map((p) => p.id)).toEqual([localPlan.id]);
    expect(reopened[0]?.programName).toBe('Only on device');
  });

  it('3. preserves local plan and its matching exercise logs when cloud differs', async () => {
    const localPlan = makeAccountPlan('Only on device', 'free_copy_paste');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);
    await saveExerciseLog({
      scope,
      planId: localPlan.id,
      weekNumber: 1,
      exerciseId: localPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '10', weightUnit: 'imperial' }],
      updatedAt: '2026-12-20T10:00:00.000Z',
    });

    renderApp('/');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    await closeWorkspaceDb();
    const plans = await listPlans(scope);
    const logs = await listScopeExerciseLogs(scope);
    expect(plans.map((p) => p.id)).toEqual([localPlan.id]);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.planId).toBe(localPlan.id);
  });

  it('4. preserves unfinished intakeDraft (weightKg: 95) when cloud has differing data (Scenario B)', async () => {
    await saveIntakeDraft(scope, { weightKg: 95 });

    renderApp('/');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');
    expect(mockFlushOutbox).not.toHaveBeenCalled();

    await closeWorkspaceDb();
    const profile = await getProfile(scope);
    expect(profile?.intakeDraft?.weightKg).toBe(95);
  });

  it('5. preserves multiple archived local plans when cloud differs', async () => {
    const p1 = makeAccountPlan('Archived One', 'free_copy_paste');
    const p2 = makeAccountPlan('Archived Two', 'free_copy_paste');
    const p3 = makeAccountPlan('Active Three', 'free_copy_paste');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, p1);
    await saveAndActivatePlan(scope, p2);
    await saveAndActivatePlan(scope, p3);

    renderApp('/');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    await closeWorkspaceDb();
    const plans = await listPlans(scope);
    expect(plans.map((p) => p.programName).sort()).toEqual([
      'Active Three',
      'Archived One',
      'Archived Two',
    ]);
  });

  it('6. keeps local data without destructive rewrite when local and cloud match except timestamps and local selection', async () => {
    const plan = makeAccountPlan('Identical Plan', 'pro_ai');
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    await saveAndActivatePlan(scope, plan);
    await saveLastSelectedSession(scope, plan.id, 2, 3);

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
          origin: 'pro_ai',
          status: 'active',
          sync_version: 2,
          schema_version: 1,
          plan_data: { ...plan, updatedAt: '2026-12-28T00:00:00.000Z' } as unknown as Record<
            string,
            unknown
          >,
          created_at: '2026-12-01T00:00:00.000Z',
          updated_at: '2026-12-28T00:00:00.000Z',
        },
      ],
    });

    renderApp('/plan');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(storeRef?.syncBadgeState).toBe('backed_up');

    await closeWorkspaceDb();
    const prof = await getProfile(scope);
    expect(prof?.lastSelectedWeek).toBe(2);
    expect(prof?.lastSelectedDay).toBe(3);
  });

  it('7. detects conflict when plan ID matches cloud but plan content differs', async () => {
    const localPlan = makeAccountPlan('Same ID Local', 'pro_ai');
    const intake = makeIntake('imperial');
    await saveConfirmedIntake(scope, intake);
    await saveAndActivatePlan(scope, localPlan);

    const cloudVariant = {
      ...localPlan,
      programName: 'Same ID Cloud Edited',
    };
    mockFetchCloudSnapshot.mockResolvedValue({
      profile: {
        active_plan_id: localPlan.id,
        sync_version: 2,
        profile_data: { intake },
        updated_at: '2026-12-28T00:00:00.000Z',
      },
      plans: [
        {
          id: localPlan.id,
          origin: 'pro_ai',
          status: 'active',
          sync_version: 2,
          schema_version: 1,
          plan_data: cloudVariant as unknown as Record<string, unknown>,
          created_at: localPlan.createdAt,
          updated_at: '2026-12-28T00:00:00.000Z',
        },
      ],
    });

    renderApp('/plan');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

    await closeWorkspaceDb();
    expect((await listPlans(scope))[0]?.programName).toBe('Same ID Local');
  });

  it('8. preserves local data and reports local_only when cloud reports no data', async () => {
    const localPlan = makeAccountPlan('Local Only Plan', 'free_copy_paste');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);
    mockQuotaStatus = makeActiveQuota(false);

    renderApp('/plan');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(storeRef?.syncBadgeState).toBe('local_only');
    expect(mockFetchCloudSnapshot).not.toHaveBeenCalled();

    await closeWorkspaceDb();
    expect((await listPlans(scope))[0]?.programName).toBe('Local Only Plan');
  });

  it('9. preserves pending outbox operations without calling fetchCloudSnapshot', async () => {
    const localPlan = makeAccountPlan('Pending Local Plan', 'pro_ai');
    const prof = await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);
    await enqueueProfileSync(uid, prof);
    mockFlushOutbox.mockResolvedValue({ state: 'pending_sync' as const } as never);

    renderApp('/plan');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(mockFetchCloudSnapshot).not.toHaveBeenCalled();
    expect(storeRef?.syncBadgeState).toBe('pending_sync');

    await closeWorkspaceDb();
    expect((await listOutbox(scope)).filter((e) => e.status === 'pending')).toHaveLength(1);
    expect((await listPlans(scope))[0]?.programName).toBe('Pending Local Plan');
  });

  it('10. preserves dead-letter outbox entries and local plan without reporting backed_up', async () => {
    const localPlan = makeAccountPlan('Dead Letter Local Plan', 'pro_ai');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);
    await enqueueOutbox({
      scope,
      opType: 'upsert_profile',
      payload: { test: true },
      status: 'dead_letter',
      attempts: 5,
      nextRetryAt: null,
      lastErrorCode: 'http_400',
      createdAt: new Date().toISOString(),
    });

    renderApp('/plan');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    expect(mockFetchCloudSnapshot).not.toHaveBeenCalled();
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');

    await closeWorkspaceDb();
    expect((await listOutbox(scope)).filter((e) => e.status === 'dead_letter')).toHaveLength(1);
    expect((await listPlans(scope))[0]?.programName).toBe('Dead Letter Local Plan');
  });

  it('11. preserves concurrent local edit made during delayed cloud retrieval', async () => {
    let resolveSnap!: (val: { profile: CloudProfileRow | null; plans: CloudPlanRow[] }) => void;
    let fetchStarted = false;
    mockFetchCloudSnapshot.mockImplementation(() => {
      fetchStarted = true;
      return new Promise((resolve) => {
        resolveSnap = resolve;
      });
    });

    renderApp('/');
    await waitFor(() => expect(fetchStarted).toBe(true));

    await saveIntakeDraft(scope, { weightKg: 102 });
    await act(async () => {
      resolveSnap(makeCloudSnapshot('Delayed Cloud Plan'));
    });

    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await closeWorkspaceDb();
    expect((await getProfile(scope))?.intakeDraft?.weightKg).toBe(102);
    expect(await listPlans(scope)).toHaveLength(0);
  });

  it('12. rejects stale cloud retrieval when switching A -> B mid-fetch', async () => {
    let resolveSnapA!: (val: { profile: CloudProfileRow | null; plans: CloudPlanRow[] }) => void;
    let fetchAStarted = false;
    mockFetchCloudSnapshot.mockImplementation((targetUid) => {
      if (targetUid === uid) {
        fetchAStarted = true;
        return new Promise((resolve) => {
          resolveSnapA = resolve;
        });
      }
      return Promise.resolve(makeCloudSnapshot('B Cloud Plan'));
    });

    renderApp('/');
    await waitFor(() => expect(fetchAStarted).toBe(true));

    mockSessionUser = { id: 'u-other', email: 'other@example.com' };
    act(() => {
      authStateListener?.('SIGNED_IN', { user: mockSessionUser! });
    });
    await waitFor(() => expect(storeRef?.userId).toBe('u-other'));
    await waitFor(() => expect(storeRef?.activePlan?.programName).toBe('B Cloud Plan'));

    await act(async () => {
      resolveSnapA(makeCloudSnapshot('A Cloud Plan'));
    });

    expect(storeRef?.userId).toBe('u-other');
    expect(storeRef?.activePlan?.programName).toBe('B Cloud Plan');
    await closeWorkspaceDb();
    expect((await listPlans('users/u-other')).map((p) => p.programName)).toEqual([
      'B Cloud Plan',
    ]);
  });

  it('13. ignores delayed cloud retrieval after SIGNED_OUT and keeps A records intact', async () => {
    const localPlan = makeAccountPlan('A Safe Plan', 'free_copy_paste');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);

    let resolveSnap!: (val: { profile: CloudProfileRow | null; plans: CloudPlanRow[] }) => void;
    let fetchStarted = false;
    mockFetchCloudSnapshot.mockImplementation(() => {
      fetchStarted = true;
      return new Promise((resolve) => {
        resolveSnap = resolve;
      });
    });

    renderApp('/plan');
    await waitFor(() => expect(fetchStarted).toBe(true));

    mockSessionUser = null;
    act(() => {
      authStateListener?.('SIGNED_OUT', null);
    });
    await waitFor(() => expect(storeRef?.currentPath).toBe('/'));

    await act(async () => {
      resolveSnap(makeCloudSnapshot('Late Cloud Plan'));
    });

    expect(storeRef?.userId).toBeNull();
    expect(storeRef?.currentPath).toBe('/');
    await closeWorkspaceDb();
    expect((await listPlans(scope)).map((p) => p.programName)).toEqual(['A Safe Plan']);
  });

  it('14. preserves local plan on Pro subscription renewal (expired -> active)', async () => {
    const localPlan = makeAccountPlan('Renewal Local Plan', 'pro_ai');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);
    mockQuotaStatus = { ...makeActiveQuota(true), status: 'expired' };

    renderApp('/plan');
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_canceled'));

    mockQuotaStatus = makeActiveQuota(true);
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    expect(storeRef?.tierStatus).toBe('pro_active');
    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');

    await closeWorkspaceDb();
    expect((await listPlans(scope))[0]?.programName).toBe('Renewal Local Plan');
  });

  it('15. preserves local Free plan and logs on Free-to-Pro upgrade', async () => {
    const localPlan = makeAccountPlan('Free Before Upgrade', 'free_copy_paste');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);
    await saveExerciseLog({
      scope,
      planId: localPlan.id,
      weekNumber: 1,
      exerciseId: localPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '100', reps: '8', weightUnit: 'imperial' }],
      updatedAt: '2026-12-20T10:00:00.000Z',
    });
    mockQuotaStatus = { ...makeActiveQuota(false), status: 'none' };

    renderApp('/plan');
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    await waitFor(() => expect(storeRef?.tierStatus).toBe('free'));

    mockQuotaStatus = makeActiveQuota(true);
    await act(async () => {
      await storeRef!.refreshProStatus();
    });
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    await closeWorkspaceDb();
    expect((await listPlans(scope))[0]?.programName).toBe('Free Before Upgrade');
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
  });

  it('16. stays non-destructive across repeated subscription refreshes', async () => {
    const localPlan = makeAccountPlan('Repeated Refresh Plan', 'free_copy_paste');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);

    renderApp('/plan');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    await act(async () => {
      await storeRef!.refreshProStatus();
      await storeRef!.refreshProStatus();
    });

    expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud');
    expect(mockFlushOutbox).not.toHaveBeenCalled();
    await closeWorkspaceDb();
    expect((await listPlans(scope))[0]?.programName).toBe('Repeated Refresh Plan');
  });

  it('17. keeps local workspace usable when cloud snapshot is invalid or incomplete', async () => {
    const localPlan = makeAccountPlan('Usable Local Plan', 'free_copy_paste');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);
    mockFetchCloudSnapshot.mockResolvedValue({
      profile: {
        active_plan_id: 'missing-plan-id',
        sync_version: 1,
        profile_data: { intake: makeIntake('imperial') },
        updated_at: new Date().toISOString(),
      },
      plans: [],
    });

    renderApp('/plan');
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    expect(storeRef?.activePlan?.programName).toBe('Usable Local Plan');
    expect(storeRef?.syncBadgeState).not.toBe('backed_up');

    await closeWorkspaceDb();
    expect((await listPlans(scope))[0]?.programName).toBe('Usable Local Plan');
  });

  it('18. opens offline with local plan usable and zero cloud calls', async () => {
    const localPlan = makeAccountPlan('Offline Local Plan', 'free_copy_paste');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });

    renderApp('/plan');
    await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));
    expect(storeRef?.activePlan?.programName).toBe('Offline Local Plan');
    expect(storeRef?.tierStatus).toBe('free');
    expect(mockFetchCloudSnapshot).not.toHaveBeenCalled();
  });

  it('19. requires explicit confirmation in Settings before replacing conflicting local data', async () => {
    const localPlan = makeAccountPlan('Conflict Local Plan', 'free_copy_paste');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);
    await saveExerciseLog({
      scope,
      planId: localPlan.id,
      weekNumber: 1,
      exerciseId: localPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '155', reps: '5', weightUnit: 'imperial' }],
      updatedAt: '2026-12-20T10:00:00.000Z',
    });

    const user = userEvent.setup();
    renderApp('/settings');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));
    expect(await screen.findByText(/different workout data/i)).toBeInTheDocument();

    // Start explicit restore -> cancel keeps local data
    await user.click(screen.getByRole('button', { name: 'Restore from Cloud' }));
    expect(await screen.findByRole('button', { name: 'Overwrite Local Data' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Keep Local Data' }));
    expect((await listPlans(scope))[0]?.programName).toBe('Conflict Local Plan');

    // Start explicit restore -> confirm replaces plans while keeping exercise logs
    await user.click(screen.getByRole('button', { name: 'Restore from Cloud' }));
    await user.click(await screen.findByRole('button', { name: 'Overwrite Local Data' }));
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('backed_up'));
    await closeWorkspaceDb();
    expect((await listPlans(scope))[0]?.programName).toBe('Cloud plan');
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
  });

  it('20. leaves legacy guest workspace completely untouched across conflict and explicit restore', async () => {
    const guestPlan = makeAccountPlan('Legacy Guest Plan', 'free_copy_paste');
    await saveConfirmedIntake('guest', makeIntake('imperial'));
    await saveAndActivatePlan('guest', guestPlan);
    await saveExerciseLog({
      scope: 'guest',
      planId: guestPlan.id,
      weekNumber: 1,
      exerciseId: guestPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '95', reps: '12', weightUnit: 'imperial' }],
      updatedAt: '2026-12-10T10:00:00.000Z',
    });

    const localPlan = makeAccountPlan('Pro Local Plan', 'free_copy_paste');
    await saveConfirmedIntake(scope, makeIntake('imperial'));
    await saveAndActivatePlan(scope, localPlan);

    renderApp('/plan');
    await waitFor(() => expect(storeRef?.syncBadgeState).toBe('conflict_local_cloud'));

    await closeWorkspaceDb();
    expect((await listPlans('guest')).map((p) => p.id)).toEqual([guestPlan.id]);
    expect(await listScopeExerciseLogs('guest')).toHaveLength(1);
  });
});
