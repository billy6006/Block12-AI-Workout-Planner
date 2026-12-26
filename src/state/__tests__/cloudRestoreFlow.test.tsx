import { act, renderHook } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SCHEMA_VERSION } from '@block12/plan-schema';
import { stampBlueprintToPlanDocument } from '../../plans/planDocument.ts';
import {
  clearWorkspace,
  listOutbox,
  listPlans,
  listScopeExerciseLogs,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  type CloudPlanRow,
  type CloudProfileRow,
} from '../../services/localWorkspace.ts';
import { enqueuePlanUpsertSync, enqueueProfileSync } from '../../services/syncOutbox.ts';
import { AppStoreProvider, useAppStore } from '../appStore.tsx';

const sampleIntake = {
  biologicalSex: 'male' as const,
  heightCm: 178,
  weightKg: 80,
  displayUnits: 'imperial' as const,
  primaryGoal: 'muscle_gain' as const,
  experienceLevel: 'intermediate' as const,
  trainingDaysPerWeek: 3,
  sessionLengthMinutes: 30 as const,
  equipment: ['full_gym' as const],
};

function makePlan(name: string) {
  return stampBlueprintToPlanDocument(
    {
      programName: name,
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
                name: 'Squat',
                sets: 4,
                repRange: '6-8',
                restSeconds: 150,
                progressionNote: 'Add 5 lbs.',
              },
              {
                name: 'Bench',
                sets: 4,
                repRange: '6-8',
                restSeconds: 150,
                progressionNote: 'Add 5 lbs.',
              },
            ],
          })),
        },
      ],
    },
    sampleIntake,
    'pro_ai'
  );
}

function makeCloudSnapshot(planName: string): {
  profile: CloudProfileRow;
  plans: CloudPlanRow[];
} {
  const doc = makePlan(planName);
  return {
    profile: {
      active_plan_id: doc.id,
      sync_version: 2,
      profile_data: { intake: sampleIntake },
      updated_at: new Date().toISOString(),
    },
    plans: [
      {
        id: doc.id,
        origin: 'pro_ai',
        status: 'active',
        sync_version: 2,
        schema_version: SCHEMA_VERSION,
        plan_data: doc as unknown as Record<string, unknown>,
        created_at: doc.createdAt,
        updated_at: doc.updatedAt,
      },
    ],
  };
}

let mockSessionUser: { id: string; email: string } | null = null;
const mockFetchCloudSnapshot = vi.fn<
  () => Promise<{ profile: CloudProfileRow | null; plans: CloudPlanRow[] }>
>();

vi.mock('../../services/supabaseClient.ts', () => ({
  isSupabaseConfigured: () => true,
  bindOnlineAuthRefresh: () => () => undefined,
  getSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: { session: mockSessionUser ? { user: mockSessionUser } : null },
      }),
      signOut: async () => undefined,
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
    fetchCloudWorkspaceSnapshot: () => mockFetchCloudSnapshot(),
    flushOutbox: vi.fn(async () => ({ state: 'pending_sync' as const })),
  };
});

describe('HC-02A: AppStore single-use confirmation bound to local & cloud data', () => {
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <AppStoreProvider>{children}</AppStoreProvider>
  );

  beforeEach(async () => {
    mockFetchCloudSnapshot.mockReset();
    mockSessionUser = { id: 'u-hc02a-1', email: 'one@example.com' };
    await clearWorkspace('guest');
    await clearWorkspace('users/u-hc02a-1');
    await clearWorkspace('users/u-hc02a-2');
  });

  async function seedOnePlanAndEdit(uid: string, name: string) {
    const scope = `users/${uid}` as const;
    const prof = await saveConfirmedIntake(scope, sampleIntake);
    const { plan } = await saveAndActivatePlan(scope, makePlan(name));
    await saveExerciseLog({
      scope,
      planId: plan.id,
      weekNumber: 1,
      exerciseId: plan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '10' }],
      updatedAt: new Date().toISOString(),
    });
    await enqueueProfileSync(uid, prof);
    return plan;
  }

  async function mountStore() {
    const rendered = renderHook(() => useAppStore(), { wrapper });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    return rendered;
  }

  it('blocks overwrite when a second plan and edit are added after prompt opened', async () => {
    const uid = 'u-hc02a-1';
    const scope = `users/${uid}` as const;
    await seedOnePlanAndEdit(uid, 'Plan One');
    const cloudSnap = makeCloudSnapshot('Cloud Plan');
    mockFetchCloudSnapshot.mockResolvedValue(cloudSnap);

    const { result } = await mountStore();
    const prompt = await result.current.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;

    // Add a second plan and second pending edit before confirming.
    const { plan: secondPlan } = await saveAndActivatePlan(scope, makePlan('Plan Two'));
    await enqueuePlanUpsertSync(uid, secondPlan);

    const confirmed = await result.current.restoreFromCloud({
      confirmationToken: prompt.confirmationToken,
    });
    expect(confirmed.status).toBe('blocked');
    const plans = await listPlans(scope);
    expect(plans.map((p) => p.programName).sort()).toEqual(['Plan One', 'Plan Two']);
    expect((await listOutbox(scope)).filter((e) => e.status === 'pending')).toHaveLength(2);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
  });

  it('blocks overwrite when cloud results change between prompt and confirmation', async () => {
    const uid = 'u-hc02a-1';
    const scope = `users/${uid}` as const;
    await seedOnePlanAndEdit(uid, 'Local Plan');
    mockFetchCloudSnapshot
      .mockResolvedValueOnce(makeCloudSnapshot('Cloud V1'))
      .mockResolvedValueOnce(makeCloudSnapshot('Cloud V2'));

    const { result } = await mountStore();
    const prompt = await result.current.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;

    const confirmed = await result.current.restoreFromCloud({
      confirmationToken: prompt.confirmationToken,
    });
    expect(confirmed).toMatchObject({ status: 'blocked', reason: 'confirmation_invalid' });
    expect((await listPlans(scope))[0]?.programName).toBe('Local Plan');
  });

  it('invalidates confirmation on account switch, cancellation, and double clicks', async () => {
    const uid = 'u-hc02a-1';
    const scope = `users/${uid}` as const;
    await seedOnePlanAndEdit(uid, 'Local Plan');
    const cloudSnap = makeCloudSnapshot('Cloud Plan');
    mockFetchCloudSnapshot.mockResolvedValue(cloudSnap);

    const { result } = await mountStore();

    // Cancel invalidates token
    const p1 = await result.current.restoreFromCloud();
    expect(p1.status).toBe('needs_confirmation');
    if (p1.status !== 'needs_confirmation') return;
    act(() => result.current.cancelPendingRestore());
    const afterCancel = await result.current.restoreFromCloud({
      confirmationToken: p1.confirmationToken,
    });
    expect(afterCancel).toMatchObject({ status: 'blocked', reason: 'confirmation_invalid' });

    // Account switch invalidates token
    const p2 = await result.current.restoreFromCloud();
    expect(p2.status).toBe('needs_confirmation');
    if (p2.status !== 'needs_confirmation') return;
    mockSessionUser = { id: 'u-hc02a-2', email: 'two@example.com' };
    await act(async () => {
      await result.current.refreshProStatus();
    });
    const afterSwitch = await result.current.restoreFromCloud({
      confirmationToken: p2.confirmationToken,
    });
    expect(afterSwitch).toMatchObject({ status: 'blocked', reason: 'confirmation_invalid' });

    // Double-click blocked (second concurrent call returns in_progress)
    let releaseCloud!: () => void;
    const gate = new Promise<void>((r) => {
      releaseCloud = r;
    });
    mockFetchCloudSnapshot.mockImplementation(async () => {
      await gate;
      return cloudSnap;
    });
    const call1 = result.current.restoreFromCloud();
    const call2 = result.current.restoreFromCloud();
    expect(await call2).toMatchObject({ status: 'blocked', reason: 'in_progress' });
    releaseCloud();
    await call1;
    expect((await listPlans(scope))[0]?.programName).toBe('Local Plan');
  });

  it('allows a legitimate single-use confirmed restore when local and cloud data are unchanged', async () => {
    const uid = 'u-hc02a-1';
    const scope = `users/${uid}` as const;
    await seedOnePlanAndEdit(uid, 'Local Plan');
    const cloudSnap = makeCloudSnapshot('Approved Cloud Plan');
    mockFetchCloudSnapshot.mockResolvedValue(cloudSnap);

    const { result } = await mountStore();
    const prompt = await result.current.restoreFromCloud();
    expect(prompt.status).toBe('needs_confirmation');
    if (prompt.status !== 'needs_confirmation') return;

    const confirmed = await result.current.restoreFromCloud({
      confirmationToken: prompt.confirmationToken,
    });
    expect(confirmed).toEqual({ status: 'restored' });
    expect((await listPlans(scope))[0]?.programName).toBe('Approved Cloud Plan');
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);

    // Reusing the same token fails (single-use)
    const replay = await result.current.restoreFromCloud({
      confirmationToken: prompt.confirmationToken,
    });
    expect(replay).toMatchObject({ status: 'blocked', reason: 'confirmation_invalid' });
  });
});
