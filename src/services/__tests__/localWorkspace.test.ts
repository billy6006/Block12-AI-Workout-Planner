import { describe, expect, it } from 'vitest';
import type { Blueprint, Intake } from '@block12/plan-schema';
import { stampBlueprintToPlanDocument } from '../../plans/planDocument.ts';
import {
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
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  saveIntakeDraft,
  saveLastSelectedSession,
  setInFlightGeneration,
  setPendingPreview,
  enqueueOutbox,
  clearDeadLetter,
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
});
