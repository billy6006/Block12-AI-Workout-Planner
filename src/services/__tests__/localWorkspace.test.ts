import { describe, expect, it, vi } from 'vitest';
import type { Blueprint, Intake } from '@block12/plan-schema';
import { stampBlueprintToPlanDocument } from '../../plans/planDocument.ts';
import {
  activatePendingPreviewAtomically,
  captureAccountWorkspaceState,
  captureWorkspaceRevision,
  clearPendingPreview,
  clearWorkspace,
  closeWorkspaceDb,
  decideAutoCloudRestore,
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

    await expect(restoreCloudWorkspace(uid, null, [])).rejects.toMatchObject({
      name: 'CloudRestoreBlockedError',
      reason: 'empty_cloud_snapshot',
    });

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

    expect((await listPlans(scope))[0]?.programName).toBe('Keep Me');
    expect((await getProfile(scope))?.intake?.weightKg).toBe(82);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
    expect(await listOutbox(scope)).toHaveLength(1);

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

    await restoreCloudWorkspace(uid, null, [], {
      confirmDestructiveOverwrite: true,
    });
    expect(await listPlans(scope)).toHaveLength(0);
    expect(await getProfile(scope)).toBeUndefined();
    expect(await listOutbox(scope)).toHaveLength(0);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);

    await restoreCloudWorkspace(uid, null, []);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
  });

  it('R2-05: decideAutoCloudRestore compares programStartDate bidirectionally while preserving local selection preferences', async () => {
    const basePlan = stampBlueprintToPlanDocument(makeBp('Same'), baseIntake, 'pro_ai');
    const makeCloud = (programStartDate?: string) => ({
      profile: {
        active_plan_id: basePlan.id,
        sync_version: 1,
        profile_data: {
          intake: baseIntake,
          ...(programStartDate !== undefined ? { programStartDate } : {}),
        },
        updated_at: '2026-12-20T00:00:00.000Z',
      },
      plans: [
        {
          id: basePlan.id,
          origin: basePlan.origin,
          status: basePlan.status,
          sync_version: 1,
          schema_version: basePlan.schemaVersion,
          plan_data: basePlan as unknown as Record<string, unknown>,
          created_at: basePlan.createdAt,
          updated_at: basePlan.updatedAt,
        },
      ],
    });

    const cases: Array<{
      label: string;
      scope: `users/${string}`;
      localDate?: string;
      cloudDate?: string;
      expected: 'conflict_differs' | 'keep_local_equivalent';
    }> = [
      { label: 'local only', scope: 'users/r2-05-1', localDate: '2026-12-29', expected: 'conflict_differs' },
      { label: 'cloud only', scope: 'users/r2-05-2', cloudDate: '2026-12-29', expected: 'conflict_differs' },
      { label: 'differing', scope: 'users/r2-05-3', localDate: '2026-12-29', cloudDate: '2026-12-30', expected: 'conflict_differs' },
      { label: 'matching', scope: 'users/r2-05-4', localDate: '2026-12-29', cloudDate: '2026-12-29', expected: 'keep_local_equivalent' },
      { label: 'both absent', scope: 'users/r2-05-5', expected: 'keep_local_equivalent' },
    ];

    for (const c of cases) {
      await clearWorkspace(c.scope);
      await saveConfirmedIntake(c.scope, baseIntake);
      await saveAndActivatePlan(c.scope, basePlan);
      await saveLastSelectedSession(c.scope, basePlan.id, 3, 2);
      if (c.localDate !== undefined) {
        const dbProfile = await getProfile(c.scope);
        expect(dbProfile).toBeDefined();
        await saveConfirmedIntake(c.scope, baseIntake);
        await saveAndActivatePlan(c.scope, basePlan);
        await saveLastSelectedSession(c.scope, basePlan.id, 3, 2);
        const { saveProgramStartDate } = await import('../localWorkspace.ts');
        await saveProgramStartDate(c.scope, c.localDate);
      }
      const state = await captureAccountWorkspaceState(c.scope);
      const snap = makeCloud(c.cloudDate);
      expect(decideAutoCloudRestore(state, snap.profile, snap.plans), c.label).toBe(c.expected);
    }
  });

  it('R2-B-12: workspace change counters stay scoped and bounded at 64 scopes', async () => {
    const {
      getOutboxEnqueueSeq,
      getWorkspaceContentSeq,
      getWorkspaceDataSeq,
      saveProgramStartDate,
    } = await import('../localWorkspace.ts');
    const scopeA = 'users/r2b12-scope-a' as const;
    const scopeB = 'users/r2b12-scope-b' as const;
    const aDataBefore = getWorkspaceDataSeq(scopeA);
    const aContentBefore = getWorkspaceContentSeq(scopeA);
    const bDataBefore = getWorkspaceDataSeq(scopeB);
    const bEnqueueBefore = getOutboxEnqueueSeq(scopeB);

    await saveProgramStartDate(scopeA, '2026-12-28');
    await saveProgramStartDate(scopeA, '2026-12-29');

    expect(getWorkspaceDataSeq(scopeA)).toBe(aDataBefore + 2);
    expect(getWorkspaceContentSeq(scopeA)).toBe(aContentBefore + 2);
    expect(getWorkspaceDataSeq(scopeB)).toBe(bDataBefore);
    expect(getOutboxEnqueueSeq(scopeB)).toBe(bEnqueueBefore);

    for (let i = 0; i < 70; i += 1) {
      await saveProgramStartDate(`users/r2b12-lru-${i}`, '2026-12-28');
    }
    expect(getWorkspaceDataSeq('users/r2b12-lru-0')).toBe(0);
    expect(getWorkspaceDataSeq('users/r2b12-lru-69')).toBeGreaterThanOrEqual(1);
  });

  it('Package C: two independent activatePendingPreviewAtomically consumers commit once and reject replaced/discarded previews', async () => {
    const scope = 'users/pkg-c-atomic' as const;
    await clearWorkspace(scope);
    const preview = {
      scope,
      blueprint: makeBp('Atomic Preview'),
      intake: baseIntake,
      origin: 'pro_ai' as const,
      createdAt: '2026-12-29T10:00:00.000Z',
    };
    await setPendingPreview(preview);
    const planA = stampBlueprintToPlanDocument(preview.blueprint, preview.intake, preview.origin);
    const planB = stampBlueprintToPlanDocument(preview.blueprint, preview.intake, preview.origin);

    const [resA, resB] = await Promise.all([
      activatePendingPreviewAtomically(scope, preview, planA),
      activatePendingPreviewAtomically(scope, preview, planB),
    ]);
    const winners = [resA, resB].filter((r) => r.activated);
    expect(winners).toHaveLength(1);
    expect(await listPlans(scope)).toHaveLength(1);
    expect(await getPendingPreview(scope)).toBeUndefined();

    const replaced = { ...preview, createdAt: '2026-12-29T10:05:00.000Z' };
    await setPendingPreview(replaced);
    const staleTry = await activatePendingPreviewAtomically(
      scope,
      preview,
      stampBlueprintToPlanDocument(preview.blueprint, preview.intake, preview.origin)
    );
    expect(staleTry.activated).toBe(false);
    expect((await getPendingPreview(scope))?.createdAt).toBe('2026-12-29T10:05:00.000Z');
  });

  it('Package D: local pending_preview and in_flight_generation do not cause false sync conflicts when synchronized fields match cloud', async () => {
    const scope = 'users/pkg-d-false-conflict' as const;
    await clearWorkspace(scope);
    await saveConfirmedIntake(scope, baseIntake);
    const plan = stampBlueprintToPlanDocument(makeBp('Synced Plan'), baseIntake, 'pro_ai');
    await saveAndActivatePlan(scope, plan);

    const matchingCloudProfile = {
      active_plan_id: plan.id,
      sync_version: 1,
      profile_data: { intake: baseIntake, intakeDraft: baseIntake },
      updated_at: plan.updatedAt,
    };
    const matchingCloudPlans: CloudPlanRow[] = [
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
    ];

    await setInFlightGeneration({
      scope,
      idempotencyKey: 'idem-pkg-d',
      requestId: 'req-pkg-d',
      intake: baseIntake,
      createdAt: '2026-12-29T10:00:00.000Z',
      expiresAt: '2026-12-29T10:15:00.000Z',
    });
    const withInFlight = await captureAccountWorkspaceState(scope);
    expect(decideAutoCloudRestore(withInFlight, matchingCloudProfile, matchingCloudPlans)).toBe(
      'keep_local_equivalent'
    );

    await setPendingPreview({
      scope,
      blueprint: makeBp('Generated Preview'),
      intake: baseIntake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:01:00.000Z',
    });
    const withPreview = await captureAccountWorkspaceState(scope);
    expect(decideAutoCloudRestore(withPreview, matchingCloudProfile, matchingCloudPlans)).toBe(
      'keep_local_equivalent'
    );
    expect(
      decideAutoCloudRestore(withPreview, matchingCloudProfile, matchingCloudPlans, {
        knownConflict: true,
      })
    ).toBe('keep_local_equivalent');

    const divergentCloud = matchingCloudPlans.map((cp) => ({
      ...cp,
      plan_data: { ...cp.plan_data, programName: 'Different Cloud Plan' },
    }));
    expect(decideAutoCloudRestore(withPreview, matchingCloudProfile, divergentCloud)).toBe(
      'conflict_differs'
    );
    expect(
      decideAutoCloudRestore(withPreview, matchingCloudProfile, divergentCloud, {
        knownConflict: true,
      })
    ).toBe('conflict_differs');

    const previewOnlyScope = 'users/pkg-d-preview-only' as const;
    await clearWorkspace(previewOnlyScope);
    await setPendingPreview({
      scope: previewOnlyScope,
      blueprint: makeBp('Only Preview'),
      intake: baseIntake,
      origin: 'pro_ai',
      createdAt: '2026-12-29T10:02:00.000Z',
    });
    const previewOnlyState = await captureAccountWorkspaceState(previewOnlyScope);
    expect(decideAutoCloudRestore(previewOnlyState, matchingCloudProfile, matchingCloudPlans)).toBe(
      'conflict_differs'
    );
  });

  it('R1 C1: synchronous delete failure, async request failure, and abort roll back activatePendingPreviewAtomically completely', async () => {
    const scopeEmpty = 'users/r1-c1-empty' as const;
    await clearWorkspace(scopeEmpty);
    const previewOnly = {
      scope: scopeEmpty,
      blueprint: makeBp('Atomic Empty'),
      intake: baseIntake,
      origin: 'pro_ai' as const,
      createdAt: '2026-12-29T10:00:00.000Z',
    };
    await setPendingPreview(previewOnly);

    const origDelete = IDBObjectStore.prototype.delete;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    const proc = (globalThis as {
      process?: {
        on: (event: string, listener: (reason: unknown) => void) => void;
        off: (event: string, listener: (reason: unknown) => void) => void;
      };
    }).process;
    proc?.on('unhandledRejection', onUnhandled);
    const deleteSpy = vi
      .spyOn(IDBObjectStore.prototype, 'delete')
      .mockImplementation(function (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
        if (this.name === 'pending_preview') {
          throw new DOMException('Simulated delete error', 'InvalidStateError');
        }
        return origDelete.call(this, key);
      });

    try {
      const plan = stampBlueprintToPlanDocument(previewOnly.blueprint, baseIntake, 'pro_ai');
      await expect(activatePendingPreviewAtomically(scopeEmpty, previewOnly, plan)).rejects.toThrow(
        /Simulated delete error/i
      );
    } finally {
      deleteSpy.mockRestore();
      proc?.off('unhandledRejection', onUnhandled);
    }

    await closeWorkspaceDb();
    expect(unhandled).toHaveLength(0);
    expect(await listPlans(scopeEmpty)).toHaveLength(0);
    expect(await getProfile(scopeEmpty)).toBeUndefined();
    expect((await getPendingPreview(scopeEmpty))?.blueprint.programName).toBe('Atomic Empty');

    const retryPlan = stampBlueprintToPlanDocument(previewOnly.blueprint, baseIntake, 'pro_ai');
    const retryRes = await activatePendingPreviewAtomically(scopeEmpty, previewOnly, retryPlan);
    expect(retryRes.activated).toBe(true);
    await closeWorkspaceDb();
    expect(await listPlans(scopeEmpty)).toHaveLength(1);
    expect(await getPendingPreview(scopeEmpty)).toBeUndefined();

    const scopeFull = 'users/r1-c1-full' as const;
    await clearWorkspace(scopeFull);
    await saveConfirmedIntake(scopeFull, baseIntake);
    let lastPlan = stampBlueprintToPlanDocument(makeBp('Cap-0'), baseIntake, 'pro_ai');
    for (let i = 0; i < 20; i++) {
      const p = stampBlueprintToPlanDocument(makeBp(`Cap-${i}`), baseIntake, 'pro_ai');
      p.createdAt = new Date(Date.UTC(2026, 0, i + 1)).toISOString();
      p.updatedAt = new Date(Date.UTC(2026, 0, i + 1)).toISOString();
      await saveAndActivatePlan(scopeFull, p);
      lastPlan = p;
    }
    await saveExerciseLog({
      scope: scopeFull,
      planId: lastPlan.id,
      weekNumber: 1,
      exerciseId: lastPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '225', reps: '5', weightUnit: 'imperial' }],
      updatedAt: '2026-12-20T00:00:00.000Z',
    });
    const manualPreview = {
      scope: scopeFull,
      blueprint: makeBp('Manual-21'),
      intake: baseIntake,
      origin: 'free_copy_paste' as const,
      createdAt: '2026-12-29T11:00:00.000Z',
    };
    await setPendingPreview(manualPreview);

    const origDelete2 = IDBObjectStore.prototype.delete;
    const syncSpy = vi
      .spyOn(IDBObjectStore.prototype, 'delete')
      .mockImplementation(function (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
        if (this.name === 'pending_preview') {
          throw new DOMException('Simulated full delete error', 'InvalidStateError');
        }
        return origDelete2.call(this, key);
      });
    try {
      const plan21 = stampBlueprintToPlanDocument(manualPreview.blueprint, baseIntake, 'free_copy_paste');
      await expect(
        activatePendingPreviewAtomically(scopeFull, manualPreview, plan21)
      ).rejects.toThrow(/Simulated full delete error/i);
    } finally {
      syncSpy.mockRestore();
    }

    await closeWorkspaceDb();
    const afterFullFail = await listPlans(scopeFull);
    expect(afterFullFail).toHaveLength(20);
    expect(afterFullFail.find((p) => p.status === 'active')?.programName).toBe('Cap-19');
    expect((await getProfile(scopeFull))?.activePlanId).toBe(lastPlan.id);
    expect((await listScopeExerciseLogs(scopeFull))[0].sets[0].weight).toBe('225');
    expect((await getPendingPreview(scopeFull))?.blueprint.programName).toBe('Manual-21');

    const origPut = IDBObjectStore.prototype.put;
    const abortSpy = vi
      .spyOn(IDBObjectStore.prototype, 'put')
      .mockImplementation(function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey
      ) {
        if (this.name === 'profiles') {
          this.transaction.abort();
          return origPut.call(this, value, key);
        }
        return origPut.call(this, value, key);
      });
    try {
      const planAbort = stampBlueprintToPlanDocument(manualPreview.blueprint, baseIntake, 'free_copy_paste');
      await expect(
        activatePendingPreviewAtomically(scopeFull, manualPreview, planAbort)
      ).rejects.toThrow();
    } finally {
      abortSpy.mockRestore();
    }

    await closeWorkspaceDb();
    expect((await listPlans(scopeFull)).find((p) => p.status === 'active')?.programName).toBe('Cap-19');
    expect((await getPendingPreview(scopeFull))?.blueprint.programName).toBe('Manual-21');

    const twoConsumers = await Promise.all([
      activatePendingPreviewAtomically(
        scopeFull,
        manualPreview,
        stampBlueprintToPlanDocument(manualPreview.blueprint, baseIntake, 'free_copy_paste')
      ),
      activatePendingPreviewAtomically(
        scopeFull,
        manualPreview,
        stampBlueprintToPlanDocument(manualPreview.blueprint, baseIntake, 'free_copy_paste')
      ),
    ]);
    expect(twoConsumers.filter((r) => r.activated)).toHaveLength(1);
    expect((await listPlans(scopeFull))).toHaveLength(20);
    expect((await listPlans(scopeFull)).find((p) => p.status === 'active')?.programName).toBe('Manual-21');

    await setPendingPreview(manualPreview);
    await clearPendingPreview(scopeFull);
    const discarded = await activatePendingPreviewAtomically(
      scopeFull,
      manualPreview,
      stampBlueprintToPlanDocument(manualPreview.blueprint, baseIntake, 'free_copy_paste')
    );
    expect(discarded.activated).toBe(false);
  });
});
