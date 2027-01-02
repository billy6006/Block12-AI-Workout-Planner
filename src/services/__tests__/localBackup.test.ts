import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
  BlueprintSchema,
  SCHEMA_VERSION,
  validateBlueprintInvariants,
  type Blueprint,
  type DisplayUnits,
  type Intake,
} from '@block12/plan-schema';
import { stampBlueprintToPlanDocument } from '../../plans/planDocument.ts';
import { makeIntake, makeWorkoutPlan } from '../../test/workoutFixtures.ts';
import { buildWorkoutSchedule } from '../../plans/workoutCalendar.ts';
import { formatCompactVolume } from '../../plans/unitFormat.ts';
import {
  clearWorkspace,
  closeWorkspaceDb,
  deleteArchivedPlan,
  enqueueOutbox,
  exportFreeBackupJson,
  getInFlightGeneration,
  getPendingPreview,
  getProfile,
  listOutbox,
  listPlans,
  listScopeExerciseLogs,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  saveIntakeDraft,
  saveLastSelectedSession,
  saveProgramStartDate,
  saveRestTimerState,
  getRestTimerState,
  setInFlightGeneration,
  setPendingPreview,
  type ExerciseLogRecord,
  type StoredPlanRecord,
} from '../localWorkspace.ts';
import {
  cancelLocalBackupRestore,
  captureGuestBackupRevision,
  computeBackupLifetimeVolume,
  LocalBackupRestoreBlockedError,
  LocalBackupValidationError,
  MAX_LOCAL_BACKUP_BYTES,
  parseAndValidateLocalBackup,
  prepareLocalBackupRestore,
  restoreLocalBackup,
} from '../localBackup.ts';

function makeBackupObject(overrides: Record<string, unknown> = {}) {
  return {
    exportedAt: '2026-12-20T12:00:00.000Z',
    schemaVersion: SCHEMA_VERSION,
    profile: null,
    plans: [],
    exerciseLogs: [],
    ...overrides,
  };
}

function makeStoredPlan(
  name: string,
  status: 'active' | 'archived' = 'active',
  units: DisplayUnits = 'imperial',
  updatedAt = '2026-12-10T10:00:00.000Z'
): StoredPlanRecord {
  const doc = makeWorkoutPlan(name, units);
  return {
    ...doc,
    scope: 'guest',
    status,
    createdAt: updatedAt,
    updatedAt,
    activatedAt: updatedAt,
  };
}

async function seedGuestRichWorkspace(units: DisplayUnits = 'imperial') {
  const archivedPlan = makeStoredPlan('Archived Block', 'archived', units, '2026-11-01T10:00:00.000Z');
  const activePlan = makeStoredPlan('Current Block', 'active', units, '2026-12-01T10:00:00.000Z');
  const deletedPlanId = '11111111-1111-4111-8111-111111111111';
  const deletedExId = '22222222-2222-4222-8222-222222222222';

  await saveConfirmedIntake('guest', makeIntake(units));
  await saveAndActivatePlan('guest', archivedPlan);
  await saveAndActivatePlan('guest', activePlan);
  await saveProgramStartDate('guest', '2026-12-01');
  await saveLastSelectedSession('guest', activePlan.id, 2, 2);

  const activeEx0 = activePlan.weeks[0].sessions[0].exercises[0];
  const activeEx1 = activePlan.weeks[0].sessions[0].exercises[1];

  const logs: ExerciseLogRecord[] = [
    {
      scope: 'guest',
      planId: activePlan.id,
      weekNumber: 1,
      exerciseId: activeEx0.exerciseId,
      sets: [
        { setNumber: 1, weight: '25,5', reps: '10', weightUnit: units },
        { setNumber: 2, weight: 'BW', reps: '12', weightUnit: units },
      ],
      updatedAt: '2026-12-02T15:00:00.000Z',
    },
    {
      scope: 'guest',
      planId: activePlan.id,
      weekNumber: 1,
      exerciseId: activeEx1.exerciseId,
      sets: [
        { setNumber: 1, weight: '0', reps: '15', weightUnit: units },
        { setNumber: 2, weight: '', reps: '' },
      ],
      updatedAt: '2026-12-02T15:10:00.000Z',
    },
    {
      scope: 'guest',
      planId: deletedPlanId,
      weekNumber: 3,
      exerciseId: deletedExId,
      sets: [
        { setNumber: 1, weight: '100', reps: '8' },
        { setNumber: 2, weight: '50', reps: '6', weightUnit: units === 'imperial' ? 'metric' : 'imperial' },
      ],
      updatedAt: '2026-10-15T12:00:00.000Z',
    },
  ];
  for (const log of logs) {
    await saveExerciseLog(log);
  }
  return { archivedPlan, activePlan, deletedPlanId, logs };
}

describe('B12-02A: localBackup engine', () => {
  beforeEach(async () => {
    cancelLocalBackupRestoreSafe();
    if (typeof localStorage !== 'undefined' && typeof localStorage.clear === 'function') {
      localStorage.clear();
    }
    await clearWorkspace('guest');
    await clearWorkspace('users/u1');
    await clearWorkspace('users/u-isolated');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cancelLocalBackupRestoreSafe();
  });

  function cancelLocalBackupRestoreSafe() {
    try {
      cancelLocalBackupRestore();
    } catch {
      return;
    }
  }

  it('exports a consistent snapshot inside a single readonly IndexedDB transaction', async () => {
    await seedGuestRichWorkspace('imperial');
    const txSpy = vi.spyOn(IDBDatabase.prototype, 'transaction');

    const json = await exportFreeBackupJson('guest');
    const readonlyCalls = txSpy.mock.calls.filter(([, mode]) => mode === 'readonly');
    expect(readonlyCalls).toHaveLength(1);
    const storeNames = [...(readonlyCalls[0][0] as Iterable<string>)].sort();
    expect(storeNames).toEqual(['exercise_logs', 'plans', 'profiles']);

    const parsed = JSON.parse(json);
    expect(parsed.schemaVersion).toBe(SCHEMA_VERSION);
    expect(parsed.plans).toHaveLength(2);
    expect(parsed.exerciseLogs).toHaveLength(3);
  });

  it('rejects oversized, malformed, non-object, prototype-polluting, and unknown-property backups', () => {
    expect(() => parseAndValidateLocalBackup('')).toThrow(LocalBackupValidationError);
    expect(() => parseAndValidateLocalBackup('   ')).toThrow(LocalBackupValidationError);
    expect(() => parseAndValidateLocalBackup('{not json')).toThrow(LocalBackupValidationError);
    expect(() => parseAndValidateLocalBackup('[]')).toThrow(LocalBackupValidationError);
    expect(() => parseAndValidateLocalBackup('null')).toThrow(LocalBackupValidationError);
    expect(() => parseAndValidateLocalBackup('"hello"')).toThrow(LocalBackupValidationError);

    const oversizedAscii = ' '.repeat(MAX_LOCAL_BACKUP_BYTES + 1);
    expect(() => parseAndValidateLocalBackup(oversizedAscii)).toThrow(/size limit/i);

    const oversizedUtf8 = `"${'é'.repeat(Math.floor(MAX_LOCAL_BACKUP_BYTES / 2) + 1)}"`;
    expect(() => parseAndValidateLocalBackup(oversizedUtf8)).toThrow(/size limit/i);

    const protoPayload = `{"exportedAt":"2026-12-20T12:00:00.000Z","schemaVersion":1,"profile":null,"plans":[],"exerciseLogs":[],"__proto__":{"polluted":true}}`;
    expect(() => parseAndValidateLocalBackup(protoPayload)).toThrow(LocalBackupValidationError);

    expect(() =>
      parseAndValidateLocalBackup(JSON.stringify(makeBackupObject({ schemaVersion: 99 })))
    ).toThrow(LocalBackupValidationError);

    expect(() =>
      parseAndValidateLocalBackup(JSON.stringify(makeBackupObject({ exportedAt: 'not-a-date' })))
    ).toThrow(LocalBackupValidationError);

    expect(() =>
      parseAndValidateLocalBackup(JSON.stringify(makeBackupObject({ extra: true })))
    ).toThrow(LocalBackupValidationError);
  });

  it('rejects account-scoped backups from exportFreeBackupJson and forged records', async () => {
    const plan = makeStoredPlan('User Plan', 'active', 'imperial');
    await saveConfirmedIntake('users/u1', makeIntake('imperial'));
    await saveAndActivatePlan('users/u1', makeWorkoutPlan('User Plan', 'imperial'));
    const accountJson = await exportFreeBackupJson('users/u1');
    expect(() => parseAndValidateLocalBackup(accountJson)).toThrow(/guest/i);

    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            profile: {
              scope: 'users/u1',
              schemaVersion: SCHEMA_VERSION,
              syncVersion: 0,
              activePlanId: null,
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
          })
        )
      )
    ).toThrow(LocalBackupValidationError);

    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            plans: [{ ...plan, scope: 'users/u1', status: 'archived' }],
            profile: {
              scope: 'guest',
              schemaVersion: SCHEMA_VERSION,
              syncVersion: 0,
              activePlanId: null,
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
          })
        )
      )
    ).toThrow(LocalBackupValidationError);

    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            exerciseLogs: [
              {
                scope: 'users/u1',
                planId: plan.id,
                weekNumber: 1,
                exerciseId: plan.weeks[0].sessions[0].exercises[0].exerciseId,
                sets: [{ setNumber: 1, weight: '100', reps: '10' }],
                updatedAt: '2026-12-10T10:00:00.000Z',
              },
            ],
          })
        )
      )
    ).toThrow(LocalBackupValidationError);
  });

  it('validates profile drafts, confirmed intake, calendar dates, plans, and active_plan_id rules', () => {
    const validDraft = makeBackupObject({
      profile: {
        scope: 'guest',
        schemaVersion: SCHEMA_VERSION,
        syncVersion: 0,
        activePlanId: null,
        intakeDraft: {
          biologicalSex: 'female',
          heightCm: 0,
          weightKg: 0,
          displayUnits: 'metric',
          equipment: [],
          injuries: '',
        },
        programStartDate: '2028-02-29',
        lastSelectedWeek: 4,
        lastSelectedDay: 6,
        updatedAt: '2026-12-10T10:00:00.000Z',
      },
    });
    expect(parseAndValidateLocalBackup(JSON.stringify(validDraft)).profile?.programStartDate).toBe(
      '2028-02-29'
    );

    const invalidDate = makeBackupObject({
      profile: {
        scope: 'guest',
        schemaVersion: SCHEMA_VERSION,
        syncVersion: 0,
        activePlanId: null,
        programStartDate: '2026-02-31',
        updatedAt: '2026-12-10T10:00:00.000Z',
      },
    });
    expect(() => parseAndValidateLocalBackup(JSON.stringify(invalidDate))).toThrow(
      LocalBackupValidationError
    );

    const badDraftEquip = makeBackupObject({
      profile: {
        scope: 'guest',
        schemaVersion: SCHEMA_VERSION,
        syncVersion: 0,
        activePlanId: null,
        intakeDraft: { equipment: ['bodyweight_only', 'dumbbells'] },
        updatedAt: '2026-12-10T10:00:00.000Z',
      },
    });
    expect(() => parseAndValidateLocalBackup(JSON.stringify(badDraftEquip))).toThrow(
      LocalBackupValidationError
    );

    const badDraftDup = makeBackupObject({
      profile: {
        scope: 'guest',
        schemaVersion: SCHEMA_VERSION,
        syncVersion: 0,
        activePlanId: null,
        intakeDraft: { equipment: ['dumbbells', 'dumbbells'] },
        updatedAt: '2026-12-10T10:00:00.000Z',
      },
    });
    expect(() => parseAndValidateLocalBackup(JSON.stringify(badDraftDup))).toThrow(
      LocalBackupValidationError
    );

    const plan = makeStoredPlan('P1', 'active');
    const threeWeekPlan = { ...plan, weeks: plan.weeks.slice(0, 3) };
    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            profile: {
              scope: 'guest',
              schemaVersion: SCHEMA_VERSION,
              syncVersion: 0,
              activePlanId: plan.id,
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
            plans: [threeWeekPlan],
          })
        )
      )
    ).toThrow(LocalBackupValidationError);

    const twentyOnePlans = Array.from({ length: 21 }, (_, idx) =>
      makeStoredPlan(`Plan ${idx + 1}`, idx === 0 ? 'active' : 'archived')
    );
    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            profile: {
              scope: 'guest',
              schemaVersion: SCHEMA_VERSION,
              syncVersion: 0,
              activePlanId: twentyOnePlans[0].id,
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
            plans: twentyOnePlans,
          })
        )
      )
    ).toThrow(/20/);

    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(makeBackupObject({ profile: null, plans: [plan] }))
      )
    ).toThrow(LocalBackupValidationError);

    const secondActive = makeStoredPlan('P2', 'active');
    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            profile: {
              scope: 'guest',
              schemaVersion: SCHEMA_VERSION,
              syncVersion: 0,
              activePlanId: plan.id,
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
            plans: [plan, secondActive],
          })
        )
      )
    ).toThrow(/active/i);

    const archivedOnly = makeStoredPlan('Arch', 'archived');
    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            profile: {
              scope: 'guest',
              schemaVersion: SCHEMA_VERSION,
              syncVersion: 0,
              activePlanId: archivedOnly.id,
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
            plans: [archivedOnly],
          })
        )
      )
    ).toThrow(LocalBackupValidationError);

    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            profile: {
              scope: 'guest',
              schemaVersion: SCHEMA_VERSION,
              syncVersion: 0,
              activePlanId: null,
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
            plans: [plan],
          })
        )
      )
    ).toThrow(LocalBackupValidationError);

    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            profile: {
              scope: 'guest',
              schemaVersion: SCHEMA_VERSION,
              syncVersion: 0,
              activePlanId: plan.id,
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
            plans: [plan, plan],
          })
        )
      )
    ).toThrow(/duplicate/i);
  });

  it('rejects duplicate session/exercise IDs and duplicate or invalid exercise logs while preserving valid historical logs', () => {
    const plan = makeStoredPlan('Dup Check', 'active');
    const dupSessionPlan = structuredClone(plan);
    dupSessionPlan.weeks[1].sessions[0].sessionId = dupSessionPlan.weeks[0].sessions[0].sessionId;
    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            profile: {
              scope: 'guest',
              schemaVersion: SCHEMA_VERSION,
              syncVersion: 0,
              activePlanId: dupSessionPlan.id,
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
            plans: [dupSessionPlan],
          })
        )
      )
    ).toThrow(/duplicate/i);

    const dupExercisePlan = structuredClone(plan);
    dupExercisePlan.weeks[0].sessions[0].exercises[1].exerciseId =
      dupExercisePlan.weeks[0].sessions[0].exercises[0].exerciseId;
    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            profile: {
              scope: 'guest',
              schemaVersion: SCHEMA_VERSION,
              syncVersion: 0,
              activePlanId: dupExercisePlan.id,
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
            plans: [dupExercisePlan],
          })
        )
      )
    ).toThrow(/duplicate/i);

    const baseLog = {
      scope: 'guest' as const,
      planId: '33333333-3333-4333-8333-333333333333',
      weekNumber: 2,
      exerciseId: '44444444-4444-4444-8444-444444444444',
      sets: [
        { setNumber: 1, weight: '25,5', reps: '8' },
        { setNumber: 2, weight: 'bodyweight', reps: '10', weightUnit: 'metric' as const },
        { setNumber: 3, weight: '0', reps: '12', weightUnit: 'imperial' as const },
        { setNumber: 4, weight: '25abc', reps: '' },
      ],
      updatedAt: '2026-12-01T12:00:00.000Z',
    };
    const valid = parseAndValidateLocalBackup(
      JSON.stringify(makeBackupObject({ exerciseLogs: [baseLog] }))
    );
    expect(valid.exerciseLogs).toEqual([baseLog]);

    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(makeBackupObject({ exerciseLogs: [baseLog, baseLog] }))
      )
    ).toThrow(/duplicate/i);

    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(makeBackupObject({ exerciseLogs: [{ ...baseLog, weekNumber: 5 }] }))
      )
    ).toThrow(LocalBackupValidationError);

    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            exerciseLogs: [
              {
                ...baseLog,
                sets: [{ setNumber: 2, weight: '100', reps: '5' }],
              },
            ],
          })
        )
      )
    ).toThrow(LocalBackupValidationError);
  });

  it('produces an accurate read-only preview including historical logs, draft info, and overwrite warnings', async () => {
    await seedGuestRichWorkspace('imperial');
    const rawJson = await exportFreeBackupJson('guest');

    const preview = await prepareLocalBackupRestore(rawJson, { activeScope: 'guest' });
    expect(preview.canRestore).toBe(true);
    expect(preview.blockReasons).toEqual([]);
    expect(preview.confirmationToken).toBeTruthy();
    expect(preview.planCounts).toEqual({ total: 2, active: 1, archived: 1 });
    expect(preview.activePlan?.programName).toBe('Current Block');
    expect(preview.historicalLogs).toEqual({ logRecords: 1, deletedPlanCount: 1 });
    expect(preview.exerciseHistory.logRecords).toBe(3);
    expect(preview.exerciseHistory.totalSets).toBe(6);
    expect(preview.exerciseHistory.completedSets).toBe(5);
    expect(preview.exerciseHistory.incompleteSets).toBe(1);
    expect(preview.exerciseHistory.lifetimeVolumeCompact).toBe(
      formatCompactVolume(preview.exerciseHistory.lifetimeVolume)
    );
    expect(preview.draftInfo).toEqual({
      hasIntakeDraft: true,
      hasConfirmedIntake: true,
      hasProgramStartDate: true,
      lastSelectedWeek: 2,
      lastSelectedDay: 2,
    });
    expect(preview.existingWorkspace.planCount).toBe(2);
    expect(preview.overwriteWarnings.length).toBeGreaterThan(0);

    const emptyPreview = await prepareLocalBackupRestore(JSON.stringify(makeBackupObject()), {
      activeScope: 'guest',
    });
    expect(emptyPreview.overwriteWarnings.some((w) => /empty/i.test(w))).toBe(true);
  });

  it('blocks restoration for non-guest scope, previews, in-flight generation, outbox, and caller flags', async () => {
    const rawJson = JSON.stringify(makeBackupObject());

    const nonGuest = await prepareLocalBackupRestore(rawJson, { activeScope: 'users/u1' });
    expect(nonGuest.canRestore).toBe(false);
    expect(nonGuest.blockReasons).toContain('not_guest_scope');
    expect(nonGuest.confirmationToken).toBeNull();

    const flagBlocked = await prepareLocalBackupRestore(rawJson, {
      activeScope: 'guest',
      hasPendingWrites: true,
      hasUnfinishedWork: true,
    });
    expect(flagBlocked.canRestore).toBe(false);
    expect(flagBlocked.blockReasons).toEqual(
      expect.arrayContaining(['pending_writes', 'unfinished_work'])
    );

    const validPreview = await prepareLocalBackupRestore(rawJson, { activeScope: 'guest' });
    expect(validPreview.confirmationToken).toBeTruthy();

    await setPendingPreview({
      scope: 'guest',
      blueprint: {
        programName: 'Preview',
        phases: [
          {
            startWeek: 1,
            endWeek: 2,
            phaseName: 'Base',
            sessions: [1, 2, 3].map((dayNumber) => ({
              dayNumber,
              focusLabel: `Day ${dayNumber}`,
              exercises: [
                {
                  name: 'Squat',
                  sets: 2,
                  repRange: '8-12',
                  restSeconds: 90,
                  progressionNote: 'Add 5 lbs.',
                },
              ],
            })),
          },
          {
            startWeek: 3,
            endWeek: 4,
            phaseName: 'Peak',
            sessions: [1, 2, 3].map((dayNumber) => ({
              dayNumber,
              focusLabel: `Day ${dayNumber}`,
              exercises: [
                {
                  name: 'Squat',
                  sets: 2,
                  repRange: '8-12',
                  restSeconds: 90,
                  progressionNote: 'Add 5 lbs.',
                },
              ],
            })),
          },
        ],
      },
      intake: makeIntake('imperial'),
      origin: 'free_copy_paste',
      createdAt: '2026-12-20T12:00:00.000Z',
    });

    await expect(
      restoreLocalBackup({
        rawJson,
        confirmationToken: validPreview.confirmationToken!,
        activeScope: 'guest',
      })
    ).rejects.toMatchObject({
      name: 'LocalBackupRestoreBlockedError',
      reason: 'concurrent_workspace_change',
    });

    const blockedByPreview = await prepareLocalBackupRestore(rawJson, { activeScope: 'guest' });
    expect(blockedByPreview.blockReasons).toContain('pending_preview');

    await clearWorkspace('guest');
    await setInFlightGeneration({
      scope: 'guest',
      idempotencyKey: 'idem-1',
      requestId: 'req-1',
      intake: makeIntake('imperial'),
      createdAt: '2026-12-20T12:00:00.000Z',
      expiresAt: '2026-12-20T12:15:00.000Z',
    });
    const blockedByInFlight = await prepareLocalBackupRestore(rawJson, { activeScope: 'guest' });
    expect(blockedByInFlight.blockReasons).toContain('in_flight_generation');

    await clearWorkspace('guest');
    await enqueueOutbox({
      scope: 'guest',
      opType: 'upsert_profile',
      payload: {},
      status: 'pending',
      attempts: 0,
      nextRetryAt: null,
      createdAt: '2026-12-20T12:00:00.000Z',
    });
    const blockedByOutbox = await prepareLocalBackupRestore(rawJson, { activeScope: 'guest' });
    expect(blockedByOutbox.blockReasons).toContain('pending_outbox');
  });

  it('rejects invalid/canceled/stale tokens, backup mismatch, workspace switch, concurrent edits, and double/concurrent restores', async () => {
    const { activePlan } = await seedGuestRichWorkspace('imperial');
    const rawJson = await exportFreeBackupJson('guest');

    await expect(
      restoreLocalBackup({
        rawJson,
        confirmationToken: 'missing-token',
        activeScope: 'guest',
      })
    ).rejects.toMatchObject({ reason: 'confirmation_invalid' });

    const first = await prepareLocalBackupRestore(rawJson, { activeScope: 'guest' });
    cancelLocalBackupRestore();
    await expect(
      restoreLocalBackup({
        rawJson,
        confirmationToken: first.confirmationToken!,
        activeScope: 'guest',
      })
    ).rejects.toMatchObject({ reason: 'confirmation_invalid' });

    const older = await prepareLocalBackupRestore(rawJson, { activeScope: 'guest' });
    await prepareLocalBackupRestore(rawJson, { activeScope: 'guest' });
    await expect(
      restoreLocalBackup({
        rawJson,
        confirmationToken: older.confirmationToken!,
        activeScope: 'guest',
      })
    ).rejects.toMatchObject({ reason: 'confirmation_invalid' });

    const forMismatch = await prepareLocalBackupRestore(rawJson, { activeScope: 'guest' });
    await expect(
      restoreLocalBackup({
        rawJson: JSON.stringify(makeBackupObject()),
        confirmationToken: forMismatch.confirmationToken!,
        activeScope: 'guest',
      })
    ).rejects.toMatchObject({ reason: 'backup_mismatch' });

    const forSwitch = await prepareLocalBackupRestore(rawJson, { activeScope: 'guest' });
    await expect(
      restoreLocalBackup({
        rawJson,
        confirmationToken: forSwitch.confirmationToken!,
        activeScope: 'guest',
        getActiveScope: () => 'users/u1',
      })
    ).rejects.toMatchObject({ reason: 'not_guest_scope' });

    const forConcurrentEdit = await prepareLocalBackupRestore(rawJson, { activeScope: 'guest' });
    await saveExerciseLog({
      scope: 'guest',
      planId: activePlan.id,
      weekNumber: 2,
      exerciseId: activePlan.weeks[1].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '5' }],
      updatedAt: '2026-12-21T10:00:00.000Z',
    });
    const rev = await captureGuestBackupRevision();
    expect(rev.logFingerprints).toHaveLength(4);
    await expect(
      restoreLocalBackup({
        rawJson,
        confirmationToken: forConcurrentEdit.confirmationToken!,
        activeScope: 'guest',
      })
    ).rejects.toMatchObject({ reason: 'concurrent_workspace_change' });

    const forRace = await prepareLocalBackupRestore(rawJson, { activeScope: 'guest' });
    const outcomes = await Promise.allSettled([
      restoreLocalBackup({
        rawJson,
        confirmationToken: forRace.confirmationToken!,
        activeScope: 'guest',
      }),
      restoreLocalBackup({
        rawJson,
        confirmationToken: forRace.confirmationToken!,
        activeScope: 'guest',
      }),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      LocalBackupRestoreBlockedError
    );

    await expect(
      restoreLocalBackup({
        rawJson,
        confirmationToken: forRace.confirmationToken!,
        activeScope: 'guest',
      })
    ).rejects.toMatchObject({ reason: 'confirmation_invalid' });
  });

  it('rolls back atomically on mid-transaction put error and explicit abort inside a single readwrite transaction', async () => {
    const { activePlan } = await seedGuestRichWorkspace('imperial');
    const beforeExport = JSON.parse(await exportFreeBackupJson('guest'));
    const backupJson = JSON.stringify(makeBackupObject({
      profile: {
        scope: 'guest',
        schemaVersion: SCHEMA_VERSION,
        syncVersion: 0,
        activePlanId: makeStoredPlan('Replacement').id,
        updatedAt: '2026-12-22T10:00:00.000Z',
      },
      plans: [],
    }));
    void backupJson;

    const replacementPlan = makeStoredPlan('Replacement Plan', 'active', 'metric');
    const replacementJson = JSON.stringify(
      makeBackupObject({
        profile: {
          scope: 'guest',
          schemaVersion: SCHEMA_VERSION,
          syncVersion: 0,
          activePlanId: replacementPlan.id,
          intake: makeIntake('metric'),
          updatedAt: '2026-12-22T10:00:00.000Z',
        },
        plans: [replacementPlan],
        exerciseLogs: [
          {
            scope: 'guest',
            planId: replacementPlan.id,
            weekNumber: 1,
            exerciseId: replacementPlan.weeks[0].sessions[0].exercises[0].exerciseId,
            sets: [{ setNumber: 1, weight: '50', reps: '10', weightUnit: 'metric' }],
            updatedAt: '2026-12-22T10:00:00.000Z',
          },
        ],
      })
    );

    const preview1 = await prepareLocalBackupRestore(replacementJson, { activeScope: 'guest' });
    const txSpy = vi.spyOn(IDBDatabase.prototype, 'transaction');
    const origPut = IDBObjectStore.prototype.put;
    let putCalls = 0;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
      key
    ) {
      putCalls++;
      if (this.name === 'plans') {
        throw new Error('Simulated disk write failure');
      }
      return origPut.call(this, value, key);
    });

    await expect(
      restoreLocalBackup({
        rawJson: replacementJson,
        confirmationToken: preview1.confirmationToken!,
        activeScope: 'guest',
      })
    ).rejects.toThrow(/Simulated disk write failure/);
    expect(putCalls).toBeGreaterThan(0);

    const rwCalls = txSpy.mock.calls.filter(([, mode]) => mode === 'readwrite');
    expect(rwCalls).toHaveLength(1);
    putSpy.mockRestore();

    const afterErrExport = JSON.parse(await exportFreeBackupJson('guest'));
    expect(afterErrExport.profile).toEqual(beforeExport.profile);
    expect(afterErrExport.plans).toEqual(beforeExport.plans);
    expect(afterErrExport.exerciseLogs).toEqual(beforeExport.exerciseLogs);

    const preview2 = await prepareLocalBackupRestore(replacementJson, { activeScope: 'guest' });
    const abortSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
      key
    ) {
      if (this.name === 'exercise_logs') {
        this.transaction.abort();
        throw new DOMException('Transaction aborted', 'AbortError');
      }
      return origPut.call(this, value, key);
    });

    await expect(
      restoreLocalBackup({
        rawJson: replacementJson,
        confirmationToken: preview2.confirmationToken!,
        activeScope: 'guest',
      })
    ).rejects.toThrow();
    abortSpy.mockRestore();

    const afterAbortExport = JSON.parse(await exportFreeBackupJson('guest'));
    expect(afterAbortExport.profile).toEqual(beforeExport.profile);
    expect(afterAbortExport.plans).toEqual(beforeExport.plans);
    expect(afterAbortExport.exerciseLogs).toEqual(beforeExport.exerciseLogs);
    expect((await getProfile('guest'))?.activePlanId).toBe(activePlan.id);
  });

  it('preserves unrelated account workspaces completely and never enqueues cloud sync', async () => {
    await seedGuestRichWorkspace('imperial');

    const accountPlan = {
      ...makeStoredPlan('Account Plan', 'active', 'metric'),
      scope: 'users/u-isolated' as const,
    };
    await saveConfirmedIntake('users/u-isolated', makeIntake('metric'));
    await saveAndActivatePlan('users/u-isolated', accountPlan);
    await saveExerciseLog({
      scope: 'users/u-isolated',
      planId: accountPlan.id,
      weekNumber: 1,
      exerciseId: accountPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '80', reps: '8', weightUnit: 'metric' }],
      updatedAt: '2026-12-10T10:00:00.000Z',
    });
    await enqueueOutbox({
      scope: 'users/u-isolated',
      opType: 'upsert_profile',
      payload: { keep: true },
      status: 'pending',
      attempts: 0,
      nextRetryAt: null,
      createdAt: '2026-12-10T10:00:00.000Z',
    });
    await setInFlightGeneration({
      scope: 'users/u-isolated',
      idempotencyKey: 'acct-key',
      requestId: 'acct-req',
      intake: makeIntake('metric'),
      createdAt: '2026-12-10T10:00:00.000Z',
      expiresAt: '2026-12-10T10:15:00.000Z',
    });

    const beforeAcctProfile = await getProfile('users/u-isolated');
    const beforeAcctPlans = await listPlans('users/u-isolated');
    const beforeAcctLogs = await listScopeExerciseLogs('users/u-isolated');
    const beforeAcctOutbox = await listOutbox('users/u-isolated');
    const beforeAcctInFlight = await getInFlightGeneration('users/u-isolated');
    const beforeAcctPreview = await getPendingPreview('users/u-isolated');

    await saveRestTimerState('guest', {
      planId: 'old-guest-plan',
      exerciseName: 'Squat',
      totalSeconds: 90,
      remainingMs: 45_000,
      endsAt: null,
      running: false,
      paused: true,
      completed: false,
      muted: false,
      updatedAt: 1000,
    });
    const hasLocalStorage =
      typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function';
    if (hasLocalStorage) {
      localStorage.setItem('block12:rest_timer:guest:old-guest-plan', '{"muted":false}');
      localStorage.setItem('block12:rest_timer:users/u-isolated:keep', '{"muted":true}');
    }

    const emptyJson = JSON.stringify(makeBackupObject());
    const preview = await prepareLocalBackupRestore(emptyJson, { activeScope: 'guest' });
    await restoreLocalBackup({
      rawJson: emptyJson,
      confirmationToken: preview.confirmationToken!,
      activeScope: 'guest',
    });

    expect(await getProfile('guest')).toBeUndefined();
    expect(await listPlans('guest')).toHaveLength(0);
    expect(await listScopeExerciseLogs('guest')).toHaveLength(0);
    expect(await listOutbox('guest')).toHaveLength(0);
    expect(await getRestTimerState('guest')).toBeUndefined();
    if (hasLocalStorage) {
      expect(localStorage.getItem('block12:rest_timer:guest:old-guest-plan')).toBeNull();
      expect(localStorage.getItem('block12:rest_timer:users/u-isolated:keep')).toBe(
        '{"muted":true}'
      );
    }

    expect(await getProfile('users/u-isolated')).toEqual(beforeAcctProfile);
    expect(await listPlans('users/u-isolated')).toEqual(beforeAcctPlans);
    expect(await listScopeExerciseLogs('users/u-isolated')).toEqual(beforeAcctLogs);
    expect(await listOutbox('users/u-isolated')).toEqual(beforeAcctOutbox);
    expect(await getInFlightGeneration('users/u-isolated')).toEqual(beforeAcctInFlight);
    expect(await getPendingPreview('users/u-isolated')).toEqual(beforeAcctPreview);
  });

  it('round-trips export -> mutate -> restore -> reopen DB -> export with identical records, schedule, and lifetime volume', async () => {
    for (const units of ['imperial', 'metric'] as const) {
      await clearWorkspace('guest');
      const { activePlan, archivedPlan } = await seedGuestRichWorkspace(units);
      const originalJson = await exportFreeBackupJson('guest');
      const originalParsed = JSON.parse(originalJson);
      const originalVolume = computeBackupLifetimeVolume(originalParsed.exerciseLogs, units, units);
      const originalSchedule = buildWorkoutSchedule(
        activePlan,
        originalParsed.exerciseLogs,
        originalParsed.profile.programStartDate,
        '2026-12-20'
      );

      await deleteArchivedPlan('guest', archivedPlan.id);
      await saveIntakeDraft('guest', { trainingDaysPerWeek: 6 });

      const preview = await prepareLocalBackupRestore(originalJson, { activeScope: 'guest' });
      expect(preview.canRestore).toBe(true);
      await restoreLocalBackup({
        rawJson: originalJson,
        confirmationToken: preview.confirmationToken!,
        activeScope: 'guest',
      });

      await closeWorkspaceDb();

      const reexportedJson = await exportFreeBackupJson('guest');
      const reexportedParsed = JSON.parse(reexportedJson);
      expect(reexportedParsed.schemaVersion).toBe(originalParsed.schemaVersion);
      expect(reexportedParsed.profile).toEqual(originalParsed.profile);
      expect(
        [...reexportedParsed.plans].sort((a: StoredPlanRecord, b: StoredPlanRecord) =>
          a.id.localeCompare(b.id)
        )
      ).toEqual(
        [...originalParsed.plans].sort((a: StoredPlanRecord, b: StoredPlanRecord) =>
          a.id.localeCompare(b.id)
        )
      );
      const sortLogs = (rows: ExerciseLogRecord[]) =>
        [...rows].sort((a, b) =>
          `${a.planId}:${a.weekNumber}:${a.exerciseId}`.localeCompare(
            `${b.planId}:${b.weekNumber}:${b.exerciseId}`
          )
        );
      expect(sortLogs(reexportedParsed.exerciseLogs)).toEqual(
        sortLogs(originalParsed.exerciseLogs)
      );

      const restoredVolume = computeBackupLifetimeVolume(
        reexportedParsed.exerciseLogs,
        units,
        units
      );
      expect(restoredVolume).toBeCloseTo(originalVolume, 6);

      const restoredActive = reexportedParsed.plans.find(
        (p: StoredPlanRecord) => p.status === 'active'
      )!;
      const restoredSchedule = buildWorkoutSchedule(
        restoredActive,
        reexportedParsed.exerciseLogs,
        reexportedParsed.profile.programStartDate,
        '2026-12-20'
      );
      expect(restoredSchedule).toEqual(originalSchedule);
    }
  });

  it('Section 56 #1: invalidates canceled/superseded async previews, guards mid-write scope switch/cancel, and detects timer meta changes', async () => {
    const { activePlan } = await seedGuestRichWorkspace('imperial');
    const beforeExport = JSON.parse(await exportFreeBackupJson('guest'));
    const emptyJson = JSON.stringify(makeBackupObject());

    const previewPromise = prepareLocalBackupRestore(emptyJson, { activeScope: 'guest' });
    cancelLocalBackupRestore();
    const canceledPreview = await previewPromise;
    expect(canceledPreview.canRestore).toBe(false);
    expect(canceledPreview.confirmationToken).toBeNull();
    expect(canceledPreview.blockReasons).toContain('confirmation_invalid');

    const p1Promise = prepareLocalBackupRestore(emptyJson, { activeScope: 'guest' });
    const p2Promise = prepareLocalBackupRestore(emptyJson, { activeScope: 'guest' });
    const [p1, p2] = await Promise.all([p1Promise, p2Promise]);
    expect(p1.canRestore).toBe(false);
    expect(p1.confirmationToken).toBeNull();
    expect(p2.canRestore).toBe(true);
    expect(p2.confirmationToken).toBeTruthy();

    let liveScope: 'guest' | 'users/other' = 'guest';
    const origDelete = IDBObjectStore.prototype.delete;
    const switchSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
      this: IDBObjectStore,
      key
    ) {
      const req = origDelete.call(this, key);
      if (this.name === 'profiles') {
        req.addEventListener('success', () => {
          liveScope = 'users/other';
        });
      }
      return req;
    });

    await expect(
      restoreLocalBackup({
        rawJson: emptyJson,
        confirmationToken: p2.confirmationToken!,
        activeScope: 'guest',
        getActiveScope: () => liveScope,
      })
    ).rejects.toMatchObject({ reason: 'not_guest_scope' });
    switchSpy.mockRestore();

    await closeWorkspaceDb();
    const afterSwitch = JSON.parse(await exportFreeBackupJson('guest'));
    expect(afterSwitch.profile).toEqual(beforeExport.profile);
    expect(afterSwitch.plans).toEqual(beforeExport.plans);
    expect(afterSwitch.exerciseLogs).toEqual(beforeExport.exerciseLogs);

    const pCancelMid = await prepareLocalBackupRestore(emptyJson, { activeScope: 'guest' });
    const cancelSpy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
      this: IDBObjectStore,
      key
    ) {
      const req = origDelete.call(this, key);
      if (this.name === 'profiles') {
        req.addEventListener('success', () => {
          cancelLocalBackupRestore();
        });
      }
      return req;
    });

    await expect(
      restoreLocalBackup({
        rawJson: emptyJson,
        confirmationToken: pCancelMid.confirmationToken!,
        activeScope: 'guest',
      })
    ).rejects.toMatchObject({ reason: 'confirmation_invalid' });
    cancelSpy.mockRestore();

    await closeWorkspaceDb();
    const afterCancelMid = JSON.parse(await exportFreeBackupJson('guest'));
    expect(afterCancelMid.profile).toEqual(beforeExport.profile);
    expect(afterCancelMid.plans).toEqual(beforeExport.plans);
    expect(afterCancelMid.exerciseLogs).toEqual(beforeExport.exerciseLogs);

    const pTimer = await prepareLocalBackupRestore(emptyJson, { activeScope: 'guest' });
    await saveRestTimerState('guest', {
      planId: activePlan.id,
      exerciseName: 'Goblet Squat',
      totalSeconds: 90,
      remainingMs: 30_000,
      endsAt: null,
      running: false,
      paused: true,
      completed: false,
      muted: false,
      updatedAt: 2000,
    });

    await expect(
      restoreLocalBackup({
        rawJson: emptyJson,
        confirmationToken: pTimer.confirmationToken!,
        activeScope: 'guest',
      })
    ).rejects.toMatchObject({ reason: 'concurrent_workspace_change' });

    await closeWorkspaceDb();
    expect((await getRestTimerState('guest'))?.remainingMs).toBe(30_000);
    expect((await listPlans('guest')).length).toBe(2);

    const cleanRetry = await prepareLocalBackupRestore(emptyJson, { activeScope: 'guest' });
    expect(cleanRetry.canRestore).toBe(true);
    await restoreLocalBackup({
      rawJson: emptyJson,
      confirmationToken: cleanRetry.confirmationToken!,
      activeScope: 'guest',
    });
    expect(await listPlans('guest')).toHaveLength(0);
    expect(await getRestTimerState('guest')).toBeUndefined();
  });

  it('Section 56 #2: rejects broken plan/week/day/exercise/set relationships while preserving historical and partial logs', () => {
    const plan = makeStoredPlan('Relation Check', 'active', 'imperial');
    const profile = {
      scope: 'guest' as const,
      schemaVersion: SCHEMA_VERSION,
      syncVersion: 0,
      activePlanId: plan.id,
      intake: plan.intake,
      updatedAt: '2026-12-10T10:00:00.000Z',
    };
    const w1Ex0 = plan.weeks[0].sessions[0].exercises[0];

    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            profile,
            plans: [plan],
            exerciseLogs: [
              {
                scope: 'guest',
                planId: plan.id,
                weekNumber: 1,
                exerciseId: '99999999-9999-4999-8999-999999999999',
                sets: [{ setNumber: 1, weight: '100', reps: '10' }],
                updatedAt: '2026-12-10T10:00:00.000Z',
              },
            ],
          })
        )
      )
    ).toThrow(/exercise/i);

    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            profile,
            plans: [plan],
            exerciseLogs: [
              {
                scope: 'guest',
                planId: plan.id,
                weekNumber: 2,
                exerciseId: w1Ex0.exerciseId,
                sets: [{ setNumber: 1, weight: '100', reps: '10' }],
                updatedAt: '2026-12-10T10:00:00.000Z',
              },
            ],
          })
        )
      )
    ).toThrow(/exercise/i);

    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(
          makeBackupObject({
            profile,
            plans: [plan],
            exerciseLogs: [
              {
                scope: 'guest',
                planId: plan.id,
                weekNumber: 1,
                exerciseId: w1Ex0.exerciseId,
                sets: [
                  { setNumber: 1, weight: '20', reps: '10' },
                  { setNumber: 2, weight: '20', reps: '10' },
                  { setNumber: 3, weight: '50', reps: '10' },
                ],
                updatedAt: '2026-12-10T10:00:00.000Z',
              },
            ],
          })
        )
      )
    ).toThrow(/sets/i);

    const dupDayPlan = structuredClone(plan);
    dupDayPlan.weeks[0].sessions[1].dayNumber = 1;
    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(makeBackupObject({ profile, plans: [dupDayPlan] }))
      )
    ).toThrow(/day/i);

    const mismatchDaysPlan = structuredClone(plan);
    mismatchDaysPlan.intake = { ...mismatchDaysPlan.intake, trainingDaysPerWeek: 5 };
    expect(() =>
      parseAndValidateLocalBackup(
        JSON.stringify(makeBackupObject({ profile, plans: [mismatchDaysPlan] }))
      )
    ).toThrow(/session/i);

    const validPartialAndHistorical = parseAndValidateLocalBackup(
      JSON.stringify(
        makeBackupObject({
          profile,
          plans: [plan],
          exerciseLogs: [
            {
              scope: 'guest',
              planId: plan.id,
              weekNumber: 1,
              exerciseId: w1Ex0.exerciseId,
              sets: [{ setNumber: 1, weight: '25,5', reps: '' }],
              updatedAt: '2026-12-10T10:00:00.000Z',
            },
            {
              scope: 'guest',
              planId: '88888888-8888-4888-8888-888888888888',
              weekNumber: 4,
              exerciseId: '77777777-7777-4777-8777-777777777777',
              sets: [{ setNumber: 1, weight: 'BW', reps: '12' }],
              updatedAt: '2026-10-01T10:00:00.000Z',
            },
          ],
        })
      )
    );
    expect(validPartialAndHistorical.exerciseLogs).toHaveLength(2);
  });

  it(
    'Section 56 #3: supports max-scale 20-plan / 4,800-log export round-trip and editable draft/reps fields',
    async () => {
      const longReps = '1'.repeat(33);
      const editableBackup = makeBackupObject({
        profile: {
          scope: 'guest',
          schemaVersion: SCHEMA_VERSION,
          syncVersion: 0,
          activePlanId: null,
          intakeDraft: { weightKg: 301, heightCm: 300, equipment: [] },
          updatedAt: '2026-12-10T10:00:00.000Z',
        },
        exerciseLogs: [
          {
            scope: 'guest',
            planId: '55555555-5555-4555-8555-555555555555',
            weekNumber: 1,
            exerciseId: '66666666-6666-4666-8666-666666666666',
            sets: [{ setNumber: 1, weight: '100', reps: longReps }],
            updatedAt: '2026-12-10T10:00:00.000Z',
          },
        ],
      });
      const editableParsed = parseAndValidateLocalBackup(JSON.stringify(editableBackup));
      expect(editableParsed.profile?.intakeDraft?.weightKg).toBe(301);
      expect(editableParsed.exerciseLogs[0].sets[0].reps).toBe(longReps);

      const badConfirmed = makeBackupObject({
        profile: {
          scope: 'guest',
          schemaVersion: SCHEMA_VERSION,
          syncVersion: 0,
          activePlanId: null,
          intake: { ...makeIntake('imperial'), weightKg: 301 },
          updatedAt: '2026-12-10T10:00:00.000Z',
        },
      });
      expect(() => parseAndValidateLocalBackup(JSON.stringify(badConfirmed))).toThrow(
        LocalBackupValidationError
      );

      const heavyIntake: Intake = {
        ...makeIntake('imperial'),
        trainingDaysPerWeek: 6,
        sessionLengthMinutes: 90,
        equipment: ['full_gym'],
      };
      const note92 = 'Control the eccentric for two full seconds and add weight once all sets hit the top range.';
      const makeSessions = () =>
        Array.from({ length: 6 }, (_, d) => ({
          dayNumber: d + 1,
          focusLabel: `Day ${d + 1} Full Strength`,
          exercises: Array.from({ length: 10 }, (_, e) => ({
            name: `Exercise ${e + 1}`,
            sets: e < 5 ? 4 : 3,
            repRange: '8-12',
            restSeconds: 120,
            progressionNote: note92,
          })),
        }));
      const heavyBlueprint: Blueprint = {
        programName: 'Max Capacity Program',
        phases: [
          { startWeek: 1, endWeek: 2, phaseName: 'Accumulation', sessions: makeSessions() },
          { startWeek: 3, endWeek: 4, phaseName: 'Intensification', sessions: makeSessions() },
        ],
      };
      expect(BlueprintSchema.safeParse(heavyBlueprint).success).toBe(true);
      expect(validateBlueprintInvariants(heavyBlueprint, heavyIntake).ok).toBe(true);

      await saveConfirmedIntake('guest', heavyIntake);
      const createdPlans = [];
      for (let i = 0; i < 20; i++) {
        const ts = new Date(Date.UTC(2026, 0, i + 1)).toISOString();
        const doc = stampBlueprintToPlanDocument(heavyBlueprint, heavyIntake, 'free_copy_paste', ts);
        await saveAndActivatePlan('guest', doc);
        createdPlans.push(doc);
      }

      for (const doc of createdPlans) {
        for (const wk of doc.weeks) {
          for (const sess of wk.sessions) {
            for (const ex of sess.exercises) {
              await saveExerciseLog({
                scope: 'guest',
                planId: doc.id,
                weekNumber: wk.weekNumber,
                exerciseId: ex.exerciseId,
                sets: Array.from({ length: ex.sets }, (_, idx) => ({
                  setNumber: idx + 1,
                  weight: '100',
                  reps: '10',
                  weightUnit: 'imperial',
                })),
                updatedAt: '2026-12-10T10:00:00.000Z',
              });
            }
          }
        }
      }

      const maxJson = await exportFreeBackupJson('guest');
      const maxBytes = new TextEncoder().encode(maxJson).byteLength;
      expect(maxBytes).toBeGreaterThan(5 * 1024 * 1024);
      expect(maxBytes).toBeLessThan(MAX_LOCAL_BACKUP_BYTES);

      const preview = await prepareLocalBackupRestore(maxJson, { activeScope: 'guest' });
      expect(preview.canRestore).toBe(true);
      expect(preview.planCounts.total).toBe(20);
      expect(preview.exerciseHistory.logRecords).toBe(4800);

      await restoreLocalBackup({
        rawJson: maxJson,
        confirmationToken: preview.confirmationToken!,
        activeScope: 'guest',
      });
      await closeWorkspaceDb();

      expect(await listPlans('guest')).toHaveLength(20);
      expect(await listScopeExerciseLogs('guest')).toHaveLength(4800);
    },
    30_000
  );

  it('Section 56 #4: aborted readonly transactions emit zero unhandled rejections and yield no partial export or token', async () => {
    await seedGuestRichWorkspace('imperial');
    const rawJson = await exportFreeBackupJson('guest');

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
    nodeProc.on('unhandledRejection', onUnhandled);

    const origGet = IDBObjectStore.prototype.get;
    const abortGetSpy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore,
      key
    ) {
      const req = origGet.call(this, key);
      if (this.name === 'profiles') {
        req.addEventListener('success', () => {
          this.transaction.abort();
        });
      }
      return req;
    });

    try {
      await expect(exportFreeBackupJson('guest')).rejects.toThrow();
      await expect(prepareLocalBackupRestore(rawJson, { activeScope: 'guest' })).rejects.toThrow();
      await expect(captureGuestBackupRevision()).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toHaveLength(0);
    } finally {
      abortGetSpy.mockRestore();
      nodeProc.off('unhandledRejection', onUnhandled);
    }

    await expect(
      restoreLocalBackup({
        rawJson,
        confirmationToken: 'nonexistent',
        activeScope: 'guest',
      })
    ).rejects.toMatchObject({ reason: 'confirmation_invalid' });
  });
});
