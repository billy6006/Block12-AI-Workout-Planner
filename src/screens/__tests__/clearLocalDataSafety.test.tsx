import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React, { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App.tsx';
import {
  clearWorkspace,
  closeWorkspaceDb,
  enqueueOutbox,
  getPendingPreview,
  getProfile,
  listOutbox,
  listPlans,
  listScopeExerciseLogs,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  saveIntakeDraft,
  setPendingPreview,
  type CloudPlanRow,
  type CloudProfileRow,
} from '../../services/localWorkspace.ts';
import { enqueueProfileSync } from '../../services/syncOutbox.ts';
import { AppStoreProvider, useAppStore, type AppStoreContextValue } from '../../state/appStore.tsx';
import { makeAccountPlan, makeIntake } from '../../test/workoutFixtures.ts';

let mockSessionUser: { id: string; email: string } | null = null;
const mockRpc = vi.fn<
  (
    fn: string,
    args?: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message?: string; status?: number } | null; status?: number }>
>();
const mockInvoke = vi.fn<
  (
    fn: string,
    opts?: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message?: string } | null }>
>();
const mockFetchCloudSnapshot = vi.fn<
  (uid: string) => Promise<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>
>();
const mockReconcile = vi.fn(async () => ({ status: 'active' as const, cached: false }));
const mockSignOut = vi.fn(async () => ({ error: null }));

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
      onAuthStateChange: () => ({
        data: { subscription: { unsubscribe: () => undefined } },
      }),
    },
    rpc: (fn: string, args?: Record<string, unknown>) => mockRpc(fn, args),
    functions: {
      invoke: (fn: string, opts?: Record<string, unknown>) => mockInvoke(fn, opts),
    },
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

function makeQuota(status: 'none' | 'active' | 'expired') {
  return {
    status,
    remaining_plans: status === 'active' ? 3 : 0,
    reserved_plans: 0,
    period_end:
      status === 'none'
        ? null
        : new Date(Date.now() + (status === 'active' ? 30 : -5) * 86_400_000).toISOString(),
    cancel_at_period_end: false,
    has_active_cloud_data: status === 'active',
    active_plan_activated_at: status === 'active' ? new Date().toISOString() : null,
  };
}

describe('B12-03B-CLEAR: Local data deletion protection and accurate warnings', () => {
  const uidA = 'u-clear-a';
  const scopeA = `users/${uidA}` as const;
  const uidB = 'u-clear-b';
  const scopeB = `users/${uidB}` as const;
  let storeRef: AppStoreContextValue | null = null;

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

  async function seedRichWorkspace(scope: `users/${string}`, label: string) {
    const intake = makeIntake('imperial');
    const archivedPlan = {
      ...makeAccountPlan(`${label} Archived`, 'pro_ai'),
      status: 'archived' as const,
      updatedAt: '2026-12-01T10:00:00.000Z',
    };
    const activePlan = makeAccountPlan(`${label} Active`, 'pro_ai');
    await saveConfirmedIntake(scope, intake);
    await saveAndActivatePlan(scope, archivedPlan);
    await saveAndActivatePlan(scope, activePlan);
    await saveIntakeDraft(scope, { ...intake, injuries: `${label} shoulder note` });

    const exerciseId = activePlan.weeks[0].sessions[0].exercises[0].exerciseId;
    await saveExerciseLog({
      scope,
      planId: activePlan.id,
      weekNumber: 1,
      exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '8', weightUnit: 'imperial' }],
      updatedAt: '2026-12-10T10:00:00.000Z',
    });

    const profile = (await getProfile(scope))!;
    const pendingId =
      scope === scopeA ? await enqueueProfileSync(uidA, profile) : await enqueueProfileSync(uidB, profile);
    const deadLetterId = await enqueueOutbox({
      scope,
      opType: 'upsert_profile',
      payload: { profileData: { intake }, activePlanId: activePlan.id },
      status: 'dead_letter',
      attempts: 5,
      nextRetryAt: null,
      lastErrorCode: 'http_400',
      createdAt: '2026-12-11T00:00:00.000Z',
    });

    await setPendingPreview({
      scope,
      blueprint: {
        programName: `${label} Preview`,
        phases: ['Base', 'Peak'].map((phaseName, index) => ({
          startWeek: 1 + index * 2,
          endWeek: 2 + index * 2,
          phaseName,
          sessions: [1, 2, 3].map((dayNumber) => ({
            dayNumber,
            focusLabel: `Day ${dayNumber}`,
            exercises: ['Squat', 'Bench'].map((name) => ({
              name,
              sets: 3,
              repRange: '8-10',
              restSeconds: 120,
              progressionNote: 'Add 5 lbs.',
            })),
          })),
        })),
      },
      intake,
      origin: 'pro_ai',
      createdAt: '2026-12-12T00:00:00.000Z',
    });

    return { intake, activePlan, archivedPlan, exerciseId, pendingId, deadLetterId };
  }

  async function seedLegacyGuest() {
    const intake = makeIntake('imperial');
    const guestPlan = makeAccountPlan('Legacy Guest Plan', 'free_copy_paste');
    await saveConfirmedIntake('guest', intake);
    await saveAndActivatePlan('guest', guestPlan);
    await saveExerciseLog({
      scope: 'guest',
      planId: guestPlan.id,
      weekNumber: 1,
      exerciseId: guestPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '95', reps: '12', weightUnit: 'imperial' }],
      updatedAt: '2026-12-05T10:00:00.000Z',
    });
    return guestPlan;
  }

  function makeMatchingSnapshot(
    plan: ReturnType<typeof makeAccountPlan>,
    intake = makeIntake('imperial')
  ) {
    return {
      profile: {
        active_plan_id: plan.id,
        sync_version: 1,
        profile_data: { intake },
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

  beforeEach(async () => {
    storeRef = null;
    mockSessionUser = { id: uidA, email: 'clear-a@example.com' };
    mockRpc.mockReset();
    mockInvoke.mockReset();
    mockFetchCloudSnapshot.mockReset();
    mockReconcile.mockReset();
    mockSignOut.mockReset();
    mockReconcile.mockResolvedValue({ status: 'active', cached: false });
    mockSignOut.mockResolvedValue({ error: null });
    mockInvoke.mockResolvedValue({ data: null, error: null });
    await clearWorkspace(scopeA);
    await clearWorkspace(scopeB);
    await clearWorkspace('guest');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    {
      label: 'Free',
      quotaStatus: 'none' as const,
      expectedTier: 'free' as const,
      tierPattern: /not synced to the cloud/i,
    },
    {
      label: 'Active Pro',
      quotaStatus: 'active' as const,
      expectedTier: 'pro_active' as const,
      tierPattern: /Pro cloud backup currently covers eligible plans and profile data/i,
    },
    {
      label: 'Expired Pro',
      quotaStatus: 'expired' as const,
      expectedTier: 'pro_canceled' as const,
      tierPattern: /Cloud backup is paused while Pro is inactive/i,
    },
  ])(
    'shows truthful local storage and export import-limitation disclosures for $label accounts (1, 2, 3, 27)',
    async ({ quotaStatus, expectedTier, tierPattern }) => {
      const { activePlan, intake } = await seedRichWorkspace(scopeA, `Warn-${expectedTier}`);
      mockRpc.mockImplementation(async (fn) => {
        if (fn === 'get_pro_quota_status') {
          return { data: makeQuota(quotaStatus), error: null, status: 200 };
        }
        return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
      });
      mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(activePlan, intake));

      renderSettings();
      await waitFor(() => expect(storeRef?.tierStatus).toBe(expectedTier));
      await waitFor(() => expect(screen.getByText('Local Backup & Data')).toBeInTheDocument());

      expect(screen.queryByText(/Free plans stay inside browser storage/i)).not.toBeInTheDocument();
      expect(screen.getByText(/workout history, including.*sets, weights and reps/i)).toBeInTheDocument();
      expect(screen.getByText(/saved in this browser on this device/i)).toBeInTheDocument();
      expect(screen.getByText(/permanently remove workout history and unsynced changes/i)).toBeInTheDocument();
      expect(screen.getByText(tierPattern)).toBeInTheDocument();
      expect(
        screen.getByText(/Importing an account backup back into the app is not available yet/i)
      ).toBeInTheDocument();
      expect(screen.getByText(/profile, setup answers, saved workout plans, and exercise logs/i)).toBeInTheDocument();
    }
  );

  it('displays accurate accessible confirmation warning, changes no records on open or cancel, and preserves data after reopen (4-11, 28)', async () => {
    await seedRichWorkspace(scopeA, 'CancelCheck');
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: makeQuota('active'), error: null, status: 200 };
      }
      return { data: null, error: { message: 'Network unavailable', status: 503 }, status: 503 };
    });

    const user = userEvent.setup();
    renderSettings();
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    await user.click(await screen.findByRole('button', { name: 'Clear local data' }));

    const dialog = screen.getByRole('alertdialog', { name: 'Confirm clearing local data' });
    expect(dialog).toHaveTextContent(/Clear this account's local data\?/i);
    expect(dialog).toHaveTextContent('clear-a@example.com');
    expect(dialog).toHaveTextContent(/this browser on this device/i);
    expect(dialog).toHaveTextContent(/active and archived plans/i);
    expect(dialog).toHaveTextContent(/setup answers/i);
    expect(dialog).toHaveTextContent(/workout history/i);
    expect(dialog).toHaveTextContent(/sets, weights, reps/i);
    expect(dialog).toHaveTextContent(/pending or failed sync changes/i);
    expect(dialog).toHaveTextContent(/permanently lost/i);
    expect(dialog).toHaveTextContent(/account and existing cloud records will not be deleted/i);
    expect(dialog).not.toHaveTextContent(/Free plans/i);

    const deleteBtn = screen.getByRole('button', { name: 'Delete local data' });
    const cancelBtn = screen.getByRole('button', { name: 'Cancel' });
    expect(deleteBtn).toBeEnabled();
    expect(cancelBtn).toBeEnabled();

    expect(await listPlans(scopeA)).toHaveLength(2);
    expect(await listScopeExerciseLogs(scopeA)).toHaveLength(1);
    expect(await listOutbox(scopeA)).toHaveLength(2);
    expect(await getPendingPreview(scopeA)).toBeDefined();

    await user.click(cancelBtn);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

    await closeWorkspaceDb();
    expect(await listPlans(scopeA)).toHaveLength(2);
    expect(await listScopeExerciseLogs(scopeA)).toHaveLength(1);
    expect(await listOutbox(scopeA)).toHaveLength(2);
    expect(await getPendingPreview(scopeA)).toBeDefined();
    expect((await getProfile(scopeA))?.intakeDraft?.injuries).toBe('CancelCheck shoulder note');
  });

  it('clears only the active account local records while preserving Account B, legacy guest, auth session, and zero cloud/account delete calls (12-24, 29)', async () => {
    const seededA = await seedRichWorkspace(scopeA, 'ClearA');
    const seededB = await seedRichWorkspace(scopeB, 'KeepB');
    const guestPlan = await seedLegacyGuest();

    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: makeQuota('active'), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 2 }, error: null, status: 200 };
    });
    mockFetchCloudSnapshot.mockResolvedValue(makeMatchingSnapshot(seededA.activePlan, seededA.intake));

    const user = userEvent.setup();
    renderSettings();
    await waitFor(() => expect(storeRef?.tierStatus).toBe('pro_active'));

    mockRpc.mockClear();
    mockInvoke.mockClear();

    await user.click(await screen.findByRole('button', { name: 'Clear local data' }));
    await user.click(screen.getByRole('button', { name: 'Delete local data' }));

    await waitFor(() => expect(storeRef?.currentPath).toBe('/intake'));
    expect(storeRef?.userId).toBe(uidA);
    expect(storeRef?.userEmail).toBe('clear-a@example.com');
    expect(mockRpc.mock.calls.filter(([fn]) => fn.includes('delete'))).toHaveLength(0);
    expect(mockInvoke).not.toHaveBeenCalled();

    await closeWorkspaceDb();
    expect(await getProfile(scopeA)).toBeUndefined();
    expect(await listPlans(scopeA)).toHaveLength(0);
    expect(await listScopeExerciseLogs(scopeA)).toHaveLength(0);
    expect(await listOutbox(scopeA)).toHaveLength(0);
    expect(await getPendingPreview(scopeA)).toBeUndefined();

    expect((await listPlans(scopeB)).map((p) => p.id)).toContain(seededB.activePlan.id);
    expect((await listPlans(scopeB)).map((p) => p.id)).toContain(seededB.archivedPlan.id);
    expect(await listScopeExerciseLogs(scopeB)).toHaveLength(1);

    expect((await listPlans('guest')).map((p) => p.id)).toEqual([guestPlan.id]);
    expect(await listScopeExerciseLogs('guest')).toHaveLength(1);
  });

  it('exports profile, plans, and exercise logs to JSON without modifying persisted records (25, 26)', async () => {
    const seeded = await seedRichWorkspace(scopeA, 'ExportCheck');
    mockRpc.mockImplementation(async (fn) => {
      if (fn === 'get_pro_quota_status') {
        return { data: makeQuota('none'), error: null, status: 200 };
      }
      return { data: { status: 'ok', sync_version: 1 }, error: null, status: 200 };
    });

    let capturedBlob: Blob | null = null;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createSpy = vi.fn((blob: Blob) => {
      capturedBlob = blob;
      return 'blob:mock-backup';
    });
    const revokeSpy = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createSpy });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeSpy });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    try {
      const user = userEvent.setup();
      renderSettings();
      await waitFor(() => expect(storeRef?.workspaceStatus).toBe('ready'));

      await user.click(await screen.findByRole('button', { name: 'Export local backup (.json)' }));
      await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-backup');
      expect(capturedBlob).not.toBeNull();

      const text = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(capturedBlob!);
      });
      const parsed = JSON.parse(text) as {
        profile: { intake?: unknown; intakeDraft?: { injuries?: string } } | null;
        plans: Array<{ id: string }>;
        exerciseLogs: Array<{ sets: Array<{ weight: string; reps: string }> }>;
      };

      expect(parsed.profile?.intakeDraft?.injuries).toBe('ExportCheck shoulder note');
      expect(parsed.plans.map((p) => p.id)).toContain(seeded.activePlan.id);
      expect(parsed.plans.map((p) => p.id)).toContain(seeded.archivedPlan.id);
      expect(parsed.exerciseLogs).toHaveLength(1);
      expect(parsed.exerciseLogs[0].sets[0]).toMatchObject({ weight: '135', reps: '8' });

      expect(await listPlans(scopeA)).toHaveLength(2);
      expect(await listScopeExerciseLogs(scopeA)).toHaveLength(1);
      expect(await listOutbox(scopeA)).toHaveLength(2);
      expect(await getPendingPreview(scopeA)).toBeDefined();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: origCreateObjectURL,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        value: origRevokeObjectURL,
      });
    }
  });
});
