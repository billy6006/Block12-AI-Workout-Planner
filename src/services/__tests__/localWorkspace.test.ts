import { describe, expect, it } from 'vitest';
import type { Blueprint, Intake } from '@block12/plan-schema';
import { stampBlueprintToPlanDocument } from '../../plans/planDocument.ts';
import {
  captureWorkspaceRevision,
  clearWorkspace,
  deleteArchivedPlan,
  exportFreeBackupJson,
  getInFlightGeneration,
  getPendingPreview,
  getProfile,
  listOutbox,
  listPlanExerciseLogs,
  listPlans,
  listScopeExerciseLogs,
  promoteGuestToUser,
  restoreCloudWorkspace,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  saveIntakeDraft,
  saveLastSelectedSession,
  setInFlightGeneration,
  setPendingPreview,
  enqueueOutbox,
  clearDeadLetter,
  type CloudPlanRow,
} from '../localWorkspace.ts';

const baseIntake: Intake = {
  biologicalSex: 'male',
  heightCm: 180,
  weightKg: 82,
  displayUnits: 'metric',
  primaryGoal: 'muscle_gain',
  experienceLevel: 'intermediate',
  trainingDaysPerWeek: 3,
  sessionLengthMinutes: 30,
  equipment: ['dumbbells'],
};

function makeBp(name = 'Plan'): Blueprint {
  const sessions = [1, 2, 3].map((dayNumber) => ({
    dayNumber,
    focusLabel: `Session ${dayNumber}`,
    exercises: [
      {
        name: 'Squat',
        sets: 3,
        repRange: '8-10',
        restSeconds: 90,
        progressionNote: 'Add 5 lbs next week when target hits.',
      },
      {
        name: 'Press',
        sets: 3,
        repRange: '8-10',
        restSeconds: 90,
        progressionNote: 'Keep elbows tucked cleanly through lockout.',
      },
      {
        name: 'Row',
        sets: 3,
        repRange: '10-12',
        restSeconds: 60,
        progressionNote: 'Pause at peak contraction for 1 second.',
      },
    ],
  }));
  return {
    programName: name,
    phases: [
      { startWeek: 1, endWeek: 2, phaseName: 'P1', sessions },
      { startWeek: 3, endWeek: 4, phaseName: 'P2', sessions },
    ],
  };
}

describe('localWorkspace IndexedDB repository', () => {
  it('rejects an unsupported duration before replacing the active plan', async () => {
    const plan = stampBlueprintToPlanDocument(makeBp(), baseIntake, 'free_copy_paste');
    await saveAndActivatePlan('guest', plan);
    await expect(saveAndActivatePlan('guest', {
      ...plan,
      weeks: [...plan.weeks, { ...plan.weeks[0], weekNumber: 5 }],
    })).rejects.toThrow();
    expect((await listPlans('guest'))[0].weeks).toEqual(plan.weeks);

    const blueprint = makeBp();
    blueprint.phases[1].endWeek = 5;
    await setPendingPreview({
      scope: 'guest', blueprint, intake: baseIntake, origin: plan.origin, createdAt: plan.createdAt,
    });
    expect(await getPendingPreview('guest')).toBeUndefined();
  });

  it('isolates guest and user workspaces and persists intake drafts', async () => {
    await saveIntakeDraft('guest', { biologicalSex: 'female', trainingDaysPerWeek: 4 });
    const draftProfile = await getProfile('guest');
    expect(draftProfile?.intakeDraft?.trainingDaysPerWeek).toBe(4);
    expect(await getProfile('users/u1')).toBeUndefined();

    await saveConfirmedIntake('guest', baseIntake);
    expect((await getProfile('guest'))?.intake?.trainingDaysPerWeek).toBe(3);
  });

  it('enforces the 20-plan cap by pruning the oldest archived plan by updatedAt', async () => {
    for (let i = 1; i <= 21; i++) {
      const ts = new Date(Date.UTC(2026, 0, i)).toISOString();
      const doc = stampBlueprintToPlanDocument(makeBp(`Plan ${i}`), baseIntake, 'free_copy_paste', ts);
      const { prunedPlanIds } = await saveAndActivatePlan('guest', doc);
      if (i <= 20) {
        expect(prunedPlanIds).toHaveLength(0);
      } else {
        expect(prunedPlanIds).toHaveLength(1);
      }
    }

    const plans = await listPlans('guest');
    expect(plans).toHaveLength(20);
    expect(plans.filter((p) => p.status === 'active')).toHaveLength(1);
    expect(plans.some((p) => p.programName === 'Plan 1')).toBe(false);

    const archived = plans.find((p) => p.status === 'archived')!;
    expect(await deleteArchivedPlan('guest', archived.id)).toBe(true);
    expect(await deleteArchivedPlan('guest', plans[0].id)).toBe(false);
  });

  it('handles guest promotion edge cases, outbox, backup export, and clearWorkspace', async () => {
    expect(await promoteGuestToUser('u-empty')).toEqual({ promoted: false });

    const doc = stampBlueprintToPlanDocument(makeBp('Guest Plan'), baseIntake, 'free_copy_paste');
    await saveAndActivatePlan('guest', doc);
    await setPendingPreview({
      scope: 'guest',
      blueprint: makeBp('Preview'),
      intake: baseIntake,
      origin: 'free_copy_paste',
      createdAt: new Date().toISOString(),
    });

    await setInFlightGeneration({
      scope: 'guest',
      idempotencyKey: 'k1',
      requestId: 'r1',
      intake: baseIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    });
    expect((await getInFlightGeneration('guest'))?.idempotencyKey).toBe('k1');

    const promoted = await promoteGuestToUser('u1');
    expect(promoted).toEqual({ promoted: true });
    expect(await listPlans('guest')).toHaveLength(0);
    expect(await listPlans('users/u1')).toHaveLength(1);
    expect((await getPendingPreview('users/u1'))?.blueprint.programName).toBe('Preview');

    const conflictDoc = stampBlueprintToPlanDocument(makeBp('New Guest'), baseIntake, 'free_copy_paste');
    await saveAndActivatePlan('guest', conflictDoc);
    expect(await promoteGuestToUser('u1')).toEqual({ promoted: false, conflict: true });
    expect(await promoteGuestToUser('u1', { forceOverwrite: true })).toEqual({ promoted: true });

    await enqueueOutbox({
      scope: 'users/u1',
      opType: 'upsert_profile',
      payload: {},
      status: 'dead_letter',
      attempts: 1,
      nextRetryAt: null,
      createdAt: new Date().toISOString(),
    });
    expect(await listOutbox('users/u1')).toHaveLength(1);
    await clearDeadLetter('users/u1');
    expect(await listOutbox('users/u1')).toHaveLength(0);

    await saveExerciseLog({
      scope: 'users/u1',
      planId: conflictDoc.id,
      weekNumber: 1,
      exerciseId: conflictDoc.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '10' }],
      updatedAt: new Date().toISOString(),
    });
    expect(await listPlanExerciseLogs('users/u1', conflictDoc.id)).toHaveLength(1);
    expect(await listScopeExerciseLogs('users/u1')).toHaveLength(1);

    const savedNav = await saveLastSelectedSession('users/u1', conflictDoc.id, 2, 3);
    expect(savedNav.lastSelectedWeek).toBe(2);
    expect(savedNav.lastSelectedDay).toBe(3);
    expect((await getProfile('users/u1'))?.lastSelectedPlanId).toBe(conflictDoc.id);

    const freshNav = await saveLastSelectedSession('users/u2', conflictDoc.id, 3, 2);
    expect(freshNav.lastSelectedWeek).toBe(3);
    expect(freshNav.lastSelectedDay).toBe(2);

    const exported = JSON.parse(await exportFreeBackupJson('users/u1'));
    expect(exported.plans).toHaveLength(1);
    expect(exported.exerciseLogs).toHaveLength(1);

    await clearWorkspace('users/u1');
    expect(await getProfile('users/u1')).toBeUndefined();
    expect(await listPlanExerciseLogs('users/u1', conflictDoc.id)).toHaveLength(0);
  });

  it('HC-02: restoreCloudWorkspace rejects incomplete inputs, empty overwrites, invalid active_plan_id, malformed plans, and concurrent edits', async () => {
    const uid = 'u-hc02-restore';
    const scope = `users/${uid}` as const;
    const plan = stampBlueprintToPlanDocument(makeBp('Keep Me'), baseIntake, 'free_copy_paste');
    await saveConfirmedIntake(scope, baseIntake);
    await saveAndActivatePlan(scope, plan);
    await saveExerciseLog({
      scope,
      planId: plan.id,
      weekNumber: 1,
      exerciseId: plan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '100', reps: '8' }],
      updatedAt: new Date().toISOString(),
    });
    await enqueueOutbox({
      scope,
      opType: 'upsert_profile',
      payload: {},
      status: 'pending',
      attempts: 0,
      nextRetryAt: null,
      createdAt: new Date().toISOString(),
    });

    const validCloudPlan = stampBlueprintToPlanDocument(
      makeBp('Cloud Four Week'),
      baseIntake,
      'pro_ai'
    );
    const toCloudRow = (
      doc: typeof validCloudPlan,
      overrides?: Partial<CloudPlanRow>
    ): CloudPlanRow => ({
      id: doc.id,
      origin: doc.origin,
      status: doc.status,
      sync_version: 2,
      schema_version: doc.schemaVersion,
      plan_data: doc as unknown as Record<string, unknown>,
      created_at: doc.createdAt,
      updated_at: doc.updatedAt,
      ...overrides,
    });

    // Incomplete array / dangling active_plan_id with empty plans
    await expect(
      restoreCloudWorkspace(uid, null, null as unknown as CloudPlanRow[])
    ).rejects.toThrow(/cloud backup is incomplete/i);

    await expect(
      restoreCloudWorkspace(
        uid,
        {
          active_plan_id: 'plan-missing',
          sync_version: 2,
          profile_data: {},
          updated_at: new Date().toISOString(),
        },
        []
      )
    ).rejects.toThrow(/active plan that is missing/i);

    // Scenario 2: nonempty plans where active_plan_id is missing, archived, or null for active plan
    const archivedRow = toCloudRow(validCloudPlan, { status: 'archived' });
    await expect(
      restoreCloudWorkspace(
        uid,
        {
          active_plan_id: '00000000-0000-4000-8000-000000000099',
          sync_version: 2,
          profile_data: {},
          updated_at: new Date().toISOString(),
        },
        [archivedRow]
      )
    ).rejects.toThrow(/active plan that is missing/i);

    await expect(
      restoreCloudWorkspace(
        uid,
        {
          active_plan_id: archivedRow.id,
          sync_version: 2,
          profile_data: {},
          updated_at: new Date().toISOString(),
        },
        [archivedRow]
      )
    ).rejects.toThrow(/not marked active/i);

    const activeRow = toCloudRow(validCloudPlan, { status: 'active' });
    await expect(
      restoreCloudWorkspace(
        uid,
        {
          active_plan_id: null,
          sync_version: 2,
          profile_data: {},
          updated_at: new Date().toISOString(),
        },
        [activeRow]
      )
    ).rejects.toThrow(/missing its active plan selection/i);

    // Scenario 3: malformed plan_data and 5-week plan rejected before replacing local data
    const malformedRow: CloudPlanRow = {
      ...activeRow,
      plan_data: { programName: 'Broken' },
    };
    await expect(
      restoreCloudWorkspace(
        uid,
        {
          active_plan_id: malformedRow.id,
          sync_version: 2,
          profile_data: {},
          updated_at: new Date().toISOString(),
        },
        [malformedRow]
      )
    ).rejects.toThrow(/four-week validation/i);

    const fiveWeekRow: CloudPlanRow = {
      ...activeRow,
      plan_data: {
        ...validCloudPlan,
        weeks: [...validCloudPlan.weeks, { ...validCloudPlan.weeks[0], weekNumber: 5 }],
      } as unknown as Record<string, unknown>,
    };
    await expect(
      restoreCloudWorkspace(
        uid,
        {
          active_plan_id: fiveWeekRow.id,
          sync_version: 2,
          profile_data: {},
          updated_at: new Date().toISOString(),
        },
        [fiveWeekRow]
      )
    ).rejects.toThrow(/four-week validation/i);

    // Scenario 1: empty cloud snapshot blocked without explicit confirmation
    await expect(restoreCloudWorkspace(uid, null, [])).rejects.toMatchObject({
      name: 'CloudRestoreBlockedError',
      reason: 'empty_cloud_snapshot',
    });

    // Pending local changes blocked without explicit confirmation
    await expect(
      restoreCloudWorkspace(
        uid,
        {
          active_plan_id: activeRow.id,
          sync_version: 2,
          profile_data: { intake: baseIntake },
          updated_at: new Date().toISOString(),
        },
        [activeRow]
      )
    ).rejects.toMatchObject({
      name: 'CloudRestoreBlockedError',
      reason: 'pending_local_changes',
    });

    // Everything local is still completely intact
    expect((await listPlans(scope))[0]?.programName).toBe('Keep Me');
    expect((await getProfile(scope))?.intake?.weightKg).toBe(82);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
    expect(await listOutbox(scope)).toHaveLength(1);

    // Scenario 5: concurrent local edit after capturing revision cancels restore even with confirmDestructiveOverwrite
    const revisionBeforeEdit = await captureWorkspaceRevision(scope);
    await saveConfirmedIntake(scope, { ...baseIntake, weightKg: 99 });
    await expect(
      restoreCloudWorkspace(uid, null, [], {
        expectedRevision: revisionBeforeEdit,
        confirmDestructiveOverwrite: true,
      })
    ).rejects.toMatchObject({
      name: 'CloudRestoreBlockedError',
      reason: 'concurrent_local_edit',
    });
    expect((await getProfile(scope))?.intake?.weightKg).toBe(99);
    expect((await listPlans(scope))[0]?.programName).toBe('Keep Me');
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
    expect(await listOutbox(scope)).toHaveLength(1);

    // Explicit destructive confirmation succeeds and still preserves exercise logs
    await restoreCloudWorkspace(uid, null, [], {
      confirmDestructiveOverwrite: true,
    });
    expect(await listPlans(scope)).toHaveLength(0);
    expect(await getProfile(scope)).toBeUndefined();
    expect(await listOutbox(scope)).toHaveLength(0);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);

    // Legitimate empty restore into an already-empty workspace succeeds without confirmation
    await restoreCloudWorkspace(uid, null, []);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
  });
});
