import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SCHEMA_VERSION } from '@block12/plan-schema';
import type { PlanDocument } from '../../plans/planDocument.ts';
import {
  captureAccountWorkspaceState,
  clearWorkspace,
  closeWorkspaceDb,
  CloudRestoreValidationError,
  decideAutoCloudRestore,
  getProfile,
  listPlans,
  MAX_PLANS_PER_SCOPE,
  restoreCloudWorkspace,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  saveIntakeDraft,
  saveRestTimerState,
  setPendingPreview,
  validateAndNormalizeCloudSnapshot,
  type CloudPlanRow,
  type CloudProfileRow,
  type ProfileRecord,
} from '../../services/localWorkspace.ts';
import { makeAccountPlan, makeIntake } from '../../test/workoutFixtures.ts';

function toCloudPlanRow(plan: PlanDocument): CloudPlanRow {
  return {
    id: plan.id,
    origin: plan.origin,
    status: plan.status,
    sync_version: plan.syncVersion,
    schema_version: SCHEMA_VERSION,
    created_at: plan.createdAt,
    updated_at: plan.updatedAt,
    plan_data: plan as unknown as Record<string, unknown>,
  };
}

function toCloudProfileRow(profile: ProfileRecord): CloudProfileRow {
  return {
    active_plan_id: profile.activePlanId,
    sync_version: profile.syncVersion,
    updated_at: profile.updatedAt,
    profile_data: {
      ...(profile.intake ? { intake: profile.intake } : {}),
      ...(profile.intakeDraft ? { intakeDraft: profile.intakeDraft } : {}),
      ...(profile.programStartDate ? { programStartDate: profile.programStartDate } : {}),
    },
  };
}

describe('Package E — B12-03B-R3 Cloud Restore Validation & Preservation', () => {
  const uid = '22222222-2222-4222-8222-222222222222';
  const scope = `users/${uid}` as const;

  beforeEach(async () => {
    await closeWorkspaceDb();
    await clearWorkspace(scope);
  });

  afterEach(async () => {
    await closeWorkspaceDb();
  });

  it('E1: rejects malformed cloud intakeDraft before mutating local workspace', async () => {
    const localPlan = { ...makeAccountPlan('E1 Local'), status: 'active' as const };
    await saveConfirmedIntake(scope, localPlan.intake);
    await saveAndActivatePlan(scope, localPlan);
    await saveIntakeDraft(scope, { injuries: 'local draft preserved' });

    const prof = (await getProfile(scope))!;
    const badProfile: CloudProfileRow = {
      ...toCloudProfileRow(prof),
      profile_data: {
        intake: localPlan.intake,
        intakeDraft: {
          trainingDaysPerWeek: 99,
        },
      },
    };
    const planRows = [toCloudPlanRow(localPlan)];

    expect(() => validateAndNormalizeCloudSnapshot(badProfile, planRows)).toThrow(
      CloudRestoreValidationError
    );
    await expect(restoreCloudWorkspace(uid, badProfile, planRows)).rejects.toThrow(
      CloudRestoreValidationError
    );

    const after = await getProfile(scope);
    expect(after?.intakeDraft?.injuries).toBe('local draft preserved');
  });

  it('E2: accepts valid partial cloud intakeDraft', () => {
    const plan = { ...makeAccountPlan('E2 Plan'), status: 'active' as const, syncVersion: 1 };
    const profRow: CloudProfileRow = {
      active_plan_id: plan.id,
      sync_version: 1,
      updated_at: new Date().toISOString(),
      profile_data: {
        intake: makeIntake(),
        intakeDraft: {
          primaryGoal: 'muscle_gain',
          equipment: ['dumbbells', 'bench'],
        },
      },
    };

    const result = validateAndNormalizeCloudSnapshot(profRow, [toCloudPlanRow(plan)]);
    expect(result.plans).toHaveLength(1);
    expect(result.profile?.profile_data.intakeDraft).toEqual({
      primaryGoal: 'muscle_gain',
      equipment: ['dumbbells', 'bench'],
    });
  });

  it('E3: rejects cloud snapshot with invalid programStartDate calendar date', () => {
    const plan = { ...makeAccountPlan('E3 Plan'), status: 'active' as const, syncVersion: 1 };
    const profRow: CloudProfileRow = {
      active_plan_id: plan.id,
      sync_version: 1,
      updated_at: new Date().toISOString(),
      profile_data: {
        intake: makeIntake(),
        programStartDate: '2026-02-30',
      },
    };

    expect(() => validateAndNormalizeCloudSnapshot(profRow, [toCloudPlanRow(plan)])).toThrow(
      CloudRestoreValidationError
    );
  });

  it('E4: rejects cloud snapshot with more than MAX_PLANS_PER_SCOPE (20) plans without pruning local plans', async () => {
    const localPlan = { ...makeAccountPlan('E4 Local'), status: 'active' as const };
    await saveConfirmedIntake(scope, localPlan.intake);
    await saveAndActivatePlan(scope, localPlan);

    const tooManyPlans: CloudPlanRow[] = Array.from({ length: MAX_PLANS_PER_SCOPE + 1 }, (_, i) => {
      const p = {
        ...makeAccountPlan(`E4 Cloud ${i + 1}`),
        status: (i === 0 ? 'active' : 'archived') as 'active' | 'archived',
        syncVersion: 1,
      };
      return toCloudPlanRow(p);
    });

    const profRow: CloudProfileRow = {
      active_plan_id: tooManyPlans[0].id,
      sync_version: 1,
      updated_at: new Date().toISOString(),
      profile_data: { intake: makeIntake() },
    };

    expect(() => validateAndNormalizeCloudSnapshot(profRow, tooManyPlans)).toThrow(
      CloudRestoreValidationError
    );
    await expect(restoreCloudWorkspace(uid, profRow, tooManyPlans)).rejects.toThrow(
      CloudRestoreValidationError
    );

    const afterPlans = await listPlans(scope);
    expect(afterPlans).toHaveLength(1);
    expect(afterPlans[0].id).toBe(localPlan.id);
  });

  it('E5: restoreCloudWorkspace preserves local-only exercise logs, pending preview, and rest timer metadata', async () => {
    const localPlan = { ...makeAccountPlan('E5 Local'), status: 'active' as const };
    const previewPlan = { ...makeAccountPlan('E5 Preview', 'free_copy_paste'), status: 'archived' as const };
    await saveConfirmedIntake(scope, localPlan.intake);
    await saveAndActivatePlan(scope, localPlan);
    await setPendingPreview({
      scope,
      blueprint: {
        programName: previewPlan.programName,
        phases: [
          {
            startWeek: 1,
            endWeek: 2,
            phaseName: 'Base',
            sessions: [
              {
                dayNumber: 1,
                focusLabel: 'Day 1',
                exercises: [
                  { name: 'Squat', sets: 3, repRange: '8-10', restSeconds: 120, progressionNote: 'Add 5 lbs.' },
                ],
              },
            ],
          },
          {
            startWeek: 3,
            endWeek: 4,
            phaseName: 'Peak',
            sessions: [
              {
                dayNumber: 1,
                focusLabel: 'Day 1',
                exercises: [
                  { name: 'Squat', sets: 4, repRange: '6-8', restSeconds: 150, progressionNote: 'Add 5 lbs.' },
                ],
              },
            ],
          },
        ],
      },
      intake: previewPlan.intake,
      origin: previewPlan.origin,
      createdAt: new Date().toISOString(),
    });
    await saveExerciseLog({
      scope,
      planId: localPlan.id,
      weekNumber: 1,
      exerciseId: 'bench-press',
      sets: [{ setNumber: 1, weight: '135', reps: '8', weightUnit: 'imperial' }],
      updatedAt: new Date().toISOString(),
    });
    await saveRestTimerState(scope, {
      planId: localPlan.id,
      exerciseName: 'Bench Press',
      totalSeconds: 90,
      remainingMs: 90_000,
      endsAt: Date.now() + 90_000,
      running: true,
      paused: false,
      completed: false,
      muted: false,
      updatedAt: Date.now(),
    });

    const cloudPlan = { ...makeAccountPlan('E5 Cloud'), status: 'active' as const, syncVersion: 2 };
    const prof = (await getProfile(scope))!;
    const cloudProfile: CloudProfileRow = {
      ...toCloudProfileRow(prof),
      active_plan_id: cloudPlan.id,
    };

    await restoreCloudWorkspace(uid, cloudProfile, [toCloudPlanRow(cloudPlan)], {
      confirmDestructiveOverwrite: true,
    });

    const state = await captureAccountWorkspaceState(scope);
    expect(state.plans.map((p) => p.id)).toEqual([cloudPlan.id]);
    expect(state.exerciseLogs).toHaveLength(1);
    expect(state.exerciseLogs[0].exerciseId).toBe('bench-press');
    expect(state.preview?.blueprint.programName).toBe(previewPlan.programName);
    expect(state.meta?.restTimer?.totalSeconds).toBe(90);
  });

  it('E6: decideAutoCloudRestore auto-restores empty local only and returns conflict_differs when local differs', async () => {
    const cloudPlan = { ...makeAccountPlan('E6 Cloud'), status: 'active' as const, syncVersion: 1 };
    const cloudProfile: CloudProfileRow = {
      active_plan_id: cloudPlan.id,
      sync_version: 1,
      updated_at: new Date().toISOString(),
      profile_data: { intake: cloudPlan.intake },
    };
    const cloudPlans = [toCloudPlanRow(cloudPlan)];

    const emptyState = await captureAccountWorkspaceState(scope);
    expect(decideAutoCloudRestore(emptyState, cloudProfile, cloudPlans)).toBe(
      'restore_empty_local'
    );

    const localPlan = { ...makeAccountPlan('E6 Local'), status: 'active' as const, syncVersion: 0 };
    await saveConfirmedIntake(scope, localPlan.intake);
    await saveAndActivatePlan(scope, localPlan);
    const localState = await captureAccountWorkspaceState(scope);
    expect(decideAutoCloudRestore(localState, cloudProfile, cloudPlans)).toBe(
      'conflict_differs'
    );
  });

  it('E7: equivalent restore without overwrite confirmation preserves local intakeDraft across DB reopen', async () => {
    const plan = { ...makeAccountPlan('E7 Plan'), status: 'active' as const, syncVersion: 1 };
    await saveConfirmedIntake(scope, plan.intake);
    await saveAndActivatePlan(scope, plan);
    await saveIntakeDraft(scope, plan.intake);
    await saveRestTimerState(scope, {
      planId: plan.id,
      exerciseName: 'Squat',
      totalSeconds: 120,
      remainingMs: 120_000,
      endsAt: Date.now() + 120_000,
      running: true,
      paused: false,
      completed: false,
      muted: false,
      updatedAt: Date.now(),
    });

    const cloudProfile: CloudProfileRow = {
      active_plan_id: plan.id,
      sync_version: 1,
      updated_at: new Date().toISOString(),
      // Cloud profile intentionally omits explicit intakeDraft
      profile_data: { intake: plan.intake },
    };
    const cloudPlans = [toCloudPlanRow(plan)];

    const stateBefore = await captureAccountWorkspaceState(scope);
    expect(decideAutoCloudRestore(stateBefore, cloudProfile, cloudPlans)).toBe(
      'keep_local_equivalent'
    );

    await restoreCloudWorkspace(uid, cloudProfile, cloudPlans);
    await closeWorkspaceDb();

    const after = await captureAccountWorkspaceState(scope);
    expect(after.profile?.intakeDraft).toEqual(plan.intake);
    expect(after.meta?.restTimer?.totalSeconds).toBe(120);
  });
});
