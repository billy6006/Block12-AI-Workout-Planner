import { z } from 'zod';
import {
  IntakeSchema,
  MAX_INJURIES_CHARS,
  PROGRAM_WEEKS,
  SCHEMA_VERSION,
  type DisplayUnits,
} from '@block12/plan-schema';
import { PlanDocumentSchema, type PlanDocument } from '../plans/planDocument.ts';
import {
  computeSetVolume,
  formatCompactVolume,
  isSetEntryComplete,
} from '../plans/unitFormat.ts';
import { fmtDate, parseDate } from '../plans/workoutCalendar.ts';
import {
  getWorkspaceDb,
  MAX_PLANS_PER_SCOPE,
  type Block12DBSchema,
  type ExerciseLogRecord,
  type OutboxEntry,
  type PendingPreviewRecord,
  type ProfileRecord,
  type StoredPlanRecord,
  type WorkspaceScope,
} from './localWorkspace.ts';
import type { IDBPTransaction } from 'idb';

/**
 * 16 MiB cap: comfortably fits the measured 5,388,252-byte max-scale pretty-printed
 * export (20 full 4-week plans, 6 days/week, 90-min sessions, 10 exercises/day,
 * 35 sets/day, 92-char progression notes, 4,800 logs) with headroom for max-length
 * notes and years of retained historical exercise logs, while still protecting mobile
 * webviews against oversized/hostile JSON.parse memory exhaustion.
 */
export const MAX_LOCAL_BACKUP_BYTES = 16 * 1024 * 1024;

export class LocalBackupValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalBackupValidationError';
  }
}

export type LocalBackupBlockReason =
  | 'not_guest_scope'
  | 'pending_preview'
  | 'in_flight_generation'
  | 'pending_outbox'
  | 'pending_writes'
  | 'unfinished_work'
  | 'confirmation_invalid'
  | 'backup_mismatch'
  | 'concurrent_workspace_change'
  | 'restore_in_progress';

export class LocalBackupRestoreBlockedError extends Error {
  readonly reason: LocalBackupBlockReason;

  constructor(reason: LocalBackupBlockReason, message: string) {
    super(message);
    this.name = 'LocalBackupRestoreBlockedError';
    this.reason = reason;
  }
}

export interface ValidatedLocalBackup {
  exportedAt: string;
  schemaVersion: typeof SCHEMA_VERSION;
  profile: ProfileRecord | null;
  plans: StoredPlanRecord[];
  exerciseLogs: ExerciseLogRecord[];
  byteSize: number;
}

export interface GuestBackupRevision {
  profileFingerprint: string | null;
  planFingerprints: string[];
  logFingerprints: string[];
  previewFingerprint: string | null;
  inFlightFingerprint: string | null;
  metaFingerprint: string | null;
  outboxIds: number[];
}

export interface LocalBackupPreview {
  exportedAt: string;
  byteSize: number;
  displayUnits: DisplayUnits;
  planCounts: { total: number; active: number; archived: number };
  activePlan: {
    id: string;
    programName: string;
    origin: PlanDocument['origin'];
    updatedAt: string;
  } | null;
  exerciseHistory: {
    logRecords: number;
    totalSets: number;
    completedSets: number;
    incompleteSets: number;
    lifetimeVolume: number;
    lifetimeVolumeCompact: string;
  };
  historicalLogs: {
    logRecords: number;
    deletedPlanCount: number;
  };
  draftInfo: {
    hasIntakeDraft: boolean;
    hasConfirmedIntake: boolean;
    hasProgramStartDate: boolean;
    lastSelectedWeek: number | null;
    lastSelectedDay: number | null;
  };
  existingWorkspace: {
    hasProfile: boolean;
    planCount: number;
    exerciseLogCount: number;
    hasPendingPreview: boolean;
    hasInFlightGeneration: boolean;
    outboxCount: number;
  };
  overwriteWarnings: string[];
  canRestore: boolean;
  blockReasons: LocalBackupBlockReason[];
  confirmationToken: string | null;
}

const GuestScopeSchema = z.literal('guest');
const DisplayUnitsSchema = z.enum(['imperial', 'metric']);
const DateOnlySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Program start date must be YYYY-MM-DD.')
  .refine((val) => fmtDate(parseDate(val)) === val, 'Program start date is not a valid calendar date.');

const EquipmentPresetSchema = z.enum([
  'full_gym',
  'bodyweight_only',
  'dumbbells',
  'barbell_rack',
  'kettlebells',
  'resistance_bands',
  'cable_machine',
  'pullup_bar',
  'bench',
]);

const IntakeDraftSchema = z
  .object({
    biologicalSex: z.enum(['male', 'female']).optional(),
    heightCm: z.number().finite().min(0).optional(),
    weightKg: z.number().finite().min(0).optional(),
    displayUnits: DisplayUnitsSchema.optional(),
    primaryGoal: z.enum(['weight_loss', 'maintain', 'muscle_gain']).optional(),
    experienceLevel: z.enum(['beginner', 'intermediate', 'advanced']).optional(),
    liftingStyle: z
      .enum(['bodybuilding', 'powerlifting', 'olympic_weightlifting', 'general_fitness', 'unsure'])
      .optional(),
    trainingDaysPerWeek: z.number().int().min(3).max(6).optional(),
    sessionLengthMinutes: z.union([z.literal(30), z.literal(60), z.literal(90)]).optional(),
    equipment: z
      .array(EquipmentPresetSchema)
      .max(9)
      .superRefine((items, ctx) => {
        if (new Set(items).size !== items.length) {
          ctx.addIssue({ code: 'custom', message: 'Draft equipment items must be unique.' });
        }
        if (items.length > 1 && items.includes('bodyweight_only')) {
          ctx.addIssue({
            code: 'custom',
            message: 'Bodyweight Only cannot be combined with other equipment presets.',
          });
        }
      })
      .optional(),
    injuries: z.string().max(MAX_INJURIES_CHARS).optional(),
  })
  .strict();

const BackupProfileSchema = z
  .object({
    scope: GuestScopeSchema,
    schemaVersion: z.literal(SCHEMA_VERSION),
    syncVersion: z.number().int().nonnegative(),
    activePlanId: z.string().uuid().nullable(),
    intakeDraft: IntakeDraftSchema.optional(),
    intake: IntakeSchema.optional(),
    programStartDate: DateOnlySchema.optional(),
    lastSelectedPlanId: z.string().uuid().optional(),
    lastSelectedWeek: z.number().int().min(1).max(PROGRAM_WEEKS).optional(),
    lastSelectedDay: z.number().int().min(1).max(6).optional(),
    updatedAt: z.string().datetime(),
  })
  .strict();

const StoredGuestPlanSchema = PlanDocumentSchema.extend({
  scope: GuestScopeSchema,
}).strict();

const MAX_EXERCISES_SETS = 8;

const SetLogEntrySchema = z
  .object({
    setNumber: z.number().int().min(1),
    weight: z.string().max(512),
    reps: z.string().max(512),
    weightUnit: DisplayUnitsSchema.optional(),
  })
  .strict();

const ExerciseLogSchema = z
  .object({
    scope: GuestScopeSchema,
    planId: z.string().uuid(),
    weekNumber: z.number().int().min(1).max(PROGRAM_WEEKS),
    exerciseId: z.string().uuid(),
    sets: z.array(SetLogEntrySchema).refine(
      (sets) => sets.every((s, idx) => s.setNumber === idx + 1),
      'Set numbers must be contiguous starting at 1.'
    ),
    updatedAt: z.string().datetime(),
  })
  .strict();

const LocalBackupPayloadSchema = z
  .object({
    exportedAt: z.string().datetime(),
    schemaVersion: z.literal(SCHEMA_VERSION),
    profile: BackupProfileSchema.nullable(),
    plans: z.array(StoredGuestPlanSchema).max(MAX_PLANS_PER_SCOPE),
    exerciseLogs: z.array(ExerciseLogSchema),
  })
  .strict();

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const utf8Encoder = new TextEncoder();

function measureUtf8Bytes(rawJson: string): number {
  return utf8Encoder.encode(rawJson).byteLength;
}

function resolveDisplayUnits(
  profile: ProfileRecord | null,
  plans: StoredPlanRecord[]
): DisplayUnits {
  const activePlan = plans.find((p) => p.status === 'active');
  return (
    profile?.intake?.displayUnits ??
    profile?.intakeDraft?.displayUnits ??
    activePlan?.intake.displayUnits ??
    'imperial'
  );
}

export function computeBackupLifetimeVolume(
  exerciseLogs: ExerciseLogRecord[],
  targetUnits: DisplayUnits,
  fallbackSourceUnits: DisplayUnits
): number {
  let total = 0;
  for (const log of exerciseLogs) {
    for (const s of log.sets) {
      total += computeSetVolume(
        s.weight,
        s.reps,
        s.weightUnit ?? fallbackSourceUnits,
        targetUnits
      );
    }
  }
  return total;
}

export function parseAndValidateLocalBackup(rawJson: string): ValidatedLocalBackup {
  if (typeof rawJson !== 'string') {
    throw new LocalBackupValidationError('Backup file is empty.');
  }
  const byteSize = measureUtf8Bytes(rawJson);
  if (byteSize > MAX_LOCAL_BACKUP_BYTES) {
    throw new LocalBackupValidationError(
      'Backup exceeds the 16 MiB size limit and cannot be restored.'
    );
  }
  if (rawJson.trim().length === 0) {
    throw new LocalBackupValidationError('Backup file is empty.');
  }

  let parsed: unknown;
  let forbiddenKeyFound = false;
  try {
    parsed = JSON.parse(rawJson, (key, value) => {
      if (FORBIDDEN_KEYS.has(key)) {
        forbiddenKeyFound = true;
      }
      return value;
    });
  } catch {
    throw new LocalBackupValidationError('Backup file is not valid JSON.');
  }

  if (forbiddenKeyFound || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LocalBackupValidationError('Backup file must be a valid guest backup JSON object.');
  }

  const checked = LocalBackupPayloadSchema.safeParse(parsed);
  if (!checked.success) {
    const first = checked.error.issues[0];
    const message = first?.message ?? 'Backup file failed validation.';
    throw new LocalBackupValidationError(`Invalid guest backup: ${message}`);
  }

  const { exportedAt, schemaVersion, profile, plans, exerciseLogs } = checked.data;

  const seenPlanIds = new Set<string>();
  const activePlans: StoredPlanRecord[] = [];
  const planExerciseSets = new Map<string, Map<string, number>>();
  for (const plan of plans) {
    if (seenPlanIds.has(plan.id)) {
      throw new LocalBackupValidationError('Backup contains duplicate plan IDs.');
    }
    seenPlanIds.add(plan.id);
    if (plan.status === 'active') {
      activePlans.push(plan);
    }

    const seenSessions = new Set<string>();
    const exerciseSets = new Map<string, number>();
    for (const wk of plan.weeks) {
      if (wk.sessions.length !== plan.intake.trainingDaysPerWeek) {
        throw new LocalBackupValidationError(
          'Backup plan session count does not match its intake training days.'
        );
      }
      for (let idx = 0; idx < wk.sessions.length; idx++) {
        const session = wk.sessions[idx];
        if (session.dayNumber !== idx + 1) {
          throw new LocalBackupValidationError(
            'Backup plan day numbers must be consecutive without duplicates.'
          );
        }
        if (seenSessions.has(session.sessionId)) {
          throw new LocalBackupValidationError('Backup contains duplicate session IDs.');
        }
        seenSessions.add(session.sessionId);
        for (const ex of session.exercises) {
          const exKey = `${wk.weekNumber}:${ex.exerciseId}`;
          if (exerciseSets.has(exKey)) {
            throw new LocalBackupValidationError('Backup contains duplicate exercise IDs.');
          }
          exerciseSets.set(exKey, ex.sets);
        }
      }
    }
    planExerciseSets.set(plan.id, exerciseSets);
  }

  if (profile === null && plans.length > 0) {
    throw new LocalBackupValidationError('Backup is missing its guest profile for saved plans.');
  }
  if (activePlans.length > 1) {
    throw new LocalBackupValidationError('Backup lists more than one active plan.');
  }
  if (profile?.activePlanId) {
    const matched = plans.find((p) => p.id === profile.activePlanId);
    if (!matched || matched.status !== 'active') {
      throw new LocalBackupValidationError(
        'Backup active plan reference does not match an active plan.'
      );
    }
  } else if (activePlans.length > 0) {
    throw new LocalBackupValidationError(
      'Backup is missing the active plan selection for its active plan.'
    );
  }

  const seenLogs = new Set<string>();
  for (const log of exerciseLogs) {
    const key = `${log.planId}:${log.weekNumber}:${log.exerciseId}`;
    if (seenLogs.has(key)) {
      throw new LocalBackupValidationError('Backup contains duplicate exercise log entries.');
    }
    seenLogs.add(key);

    const exerciseSets = planExerciseSets.get(log.planId);
    if (exerciseSets) {
      const expectedSets = exerciseSets.get(`${log.weekNumber}:${log.exerciseId}`);
      if (expectedSets === undefined) {
        throw new LocalBackupValidationError(
          'Backup exercise log references an unknown or misplaced exercise for an existing plan.'
        );
      }
      if (log.sets.length > expectedSets) {
        throw new LocalBackupValidationError(
          'Backup exercise log contains more sets than defined by its exercise.'
        );
      }
    } else if (log.sets.length > MAX_EXERCISES_SETS) {
      throw new LocalBackupValidationError(
        'Backup historical exercise log exceeds the maximum sets per exercise.'
      );
    }
  }

  return {
    exportedAt,
    schemaVersion,
    profile,
    plans,
    exerciseLogs,
    byteSize,
  };
}

function buildGuestRevision(
  profile: ProfileRecord | undefined,
  plans: StoredPlanRecord[],
  logs: ExerciseLogRecord[],
  preview: PendingPreviewRecord | undefined,
  inFlight: unknown,
  meta: unknown,
  outboxRows: OutboxEntry[]
): GuestBackupRevision {
  return {
    profileFingerprint: profile ? JSON.stringify(profile) : null,
    planFingerprints: plans.map((p) => JSON.stringify(p)).sort(),
    logFingerprints: logs.map((l) => JSON.stringify(l)).sort(),
    previewFingerprint: preview ? JSON.stringify(preview) : null,
    inFlightFingerprint: inFlight ? JSON.stringify(inFlight) : null,
    metaFingerprint: meta ? JSON.stringify(meta) : null,
    outboxIds: outboxRows
      .map((r) => r.id)
      .filter((id): id is number => id !== undefined)
      .sort((a, b) => a - b),
  };
}

function stringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function guestRevisionsEqual(a: GuestBackupRevision, b: GuestBackupRevision): boolean {
  if (a.profileFingerprint !== b.profileFingerprint) return false;
  if (a.previewFingerprint !== b.previewFingerprint) return false;
  if (a.inFlightFingerprint !== b.inFlightFingerprint) return false;
  if (a.metaFingerprint !== b.metaFingerprint) return false;
  if (!stringArraysEqual(a.planFingerprints, b.planFingerprints)) return false;
  if (!stringArraysEqual(a.logFingerprints, b.logFingerprints)) return false;
  if (a.outboxIds.length !== b.outboxIds.length) return false;
  for (let i = 0; i < a.outboxIds.length; i++) {
    if (a.outboxIds[i] !== b.outboxIds[i]) return false;
  }
  return true;
}

const ALL_GUEST_STORES = [
  'profiles',
  'plans',
  'exercise_logs',
  'pending_preview',
  'in_flight_generation',
  'outbox',
  'meta',
] as const;

async function readGuestState(
  tx: IDBPTransaction<Block12DBSchema, typeof ALL_GUEST_STORES, 'readonly' | 'readwrite'>
) {
  const [profile, plans, logs, preview, inFlight, outboxRows, meta] = await Promise.all([
    tx.objectStore('profiles').get('guest'),
    tx.objectStore('plans').index('by_scope').getAll('guest'),
    tx.objectStore('exercise_logs').index('by_scope').getAll('guest'),
    tx.objectStore('pending_preview').get('guest'),
    tx.objectStore('in_flight_generation').get('guest'),
    tx.objectStore('outbox').index('by_scope').getAll('guest'),
    tx.objectStore('meta').get('guest'),
  ]);
  return { profile, plans, logs, preview, inFlight, outboxRows, meta };
}

export async function captureGuestBackupRevision(): Promise<GuestBackupRevision> {
  const db = await getWorkspaceDb();
  const tx = db.transaction(ALL_GUEST_STORES, 'readonly');
  const txDone = tx.done;
  txDone.catch(() => undefined);
  try {
    const state = await readGuestState(tx);
    await txDone;
    return buildGuestRevision(
      state.profile,
      state.plans,
      state.logs,
      state.preview,
      state.inFlight,
      state.meta,
      state.outboxRows
    );
  } catch (err) {
    await txDone.catch(() => undefined);
    throw err;
  }
}

interface PendingLocalRestore {
  token: string;
  backupSignature: string;
  revision: GuestBackupRevision;
}

let pendingRestore: PendingLocalRestore | null = null;
let prepareEpoch = 0;
let cancelEpoch = 0;
let restoreInFlight = false;

const BLOCK_MESSAGES: Record<LocalBackupBlockReason, string> = {
  not_guest_scope: 'Local backup restore is only available in the guest workspace.',
  pending_preview: 'Activate or discard your pending plan preview before restoring a backup.',
  in_flight_generation: 'Wait for your in-progress plan generation to finish before restoring.',
  pending_outbox: 'Local backup restore is blocked while pending sync records exist.',
  pending_writes: 'Finish or retry unsaved workout edits before restoring a backup.',
  unfinished_work: 'Finish your current edit before restoring a backup.',
  confirmation_invalid: 'That restore confirmation is no longer valid. Review the backup again.',
  backup_mismatch: 'The backup file changed since it was reviewed. Review the backup again.',
  concurrent_workspace_change:
    'Your guest workspace changed while reviewing this backup. Your current data was kept.',
  restore_in_progress: 'A backup restore is already in progress. Please wait.',
};

function collectBlockReasons(
  activeScope: WorkspaceScope,
  state: Awaited<ReturnType<typeof readGuestState>>,
  options?: { hasPendingWrites?: boolean; hasUnfinishedWork?: boolean }
): LocalBackupBlockReason[] {
  const reasons: LocalBackupBlockReason[] = [];
  if (activeScope !== 'guest') reasons.push('not_guest_scope');
  if (state.preview) reasons.push('pending_preview');
  if (state.inFlight) reasons.push('in_flight_generation');
  if (state.outboxRows.length > 0) reasons.push('pending_outbox');
  if (options?.hasPendingWrites) reasons.push('pending_writes');
  if (options?.hasUnfinishedWork) reasons.push('unfinished_work');
  return reasons;
}

function buildBackupSignature(backup: ValidatedLocalBackup): string {
  return JSON.stringify({
    exportedAt: backup.exportedAt,
    schemaVersion: backup.schemaVersion,
    profile: backup.profile,
    plans: [...backup.plans].sort((a, b) => a.id.localeCompare(b.id)),
    exerciseLogs: [...backup.exerciseLogs].sort((a, b) =>
      `${a.planId}:${a.weekNumber}:${a.exerciseId}`.localeCompare(
        `${b.planId}:${b.weekNumber}:${b.exerciseId}`
      )
    ),
  });
}

export function cancelLocalBackupRestore(): void {
  prepareEpoch++;
  cancelEpoch++;
  pendingRestore = null;
}

export async function prepareLocalBackupRestore(
  rawJson: string,
  options: {
    activeScope: WorkspaceScope;
    getActiveScope?: () => WorkspaceScope;
    hasPendingWrites?: boolean;
    hasUnfinishedWork?: boolean;
  }
): Promise<LocalBackupPreview> {
  const myEpoch = ++prepareEpoch;
  pendingRestore = null;
  const validated = parseAndValidateLocalBackup(rawJson);

  const db = await getWorkspaceDb();
  const tx = db.transaction(ALL_GUEST_STORES, 'readonly');
  const txDone = tx.done;
  txDone.catch(() => undefined);
  let state: Awaited<ReturnType<typeof readGuestState>>;
  try {
    state = await readGuestState(tx);
    await txDone;
  } catch (err) {
    await txDone.catch(() => undefined);
    throw err;
  }

  const liveScope = options.getActiveScope ? options.getActiveScope() : options.activeScope;
  const blockReasons = collectBlockReasons(liveScope, state, options);
  if (prepareEpoch !== myEpoch && !blockReasons.includes('confirmation_invalid')) {
    blockReasons.push('confirmation_invalid');
  }
  const canRestore = blockReasons.length === 0;
  const displayUnits = resolveDisplayUnits(validated.profile, validated.plans);

  const activePlan = validated.plans.find((p) => p.status === 'active') ?? null;
  const planIdSet = new Set(validated.plans.map((p) => p.id));

  let totalSets = 0;
  let completedSets = 0;
  let historicalLogCount = 0;
  const deletedPlanIds = new Set<string>();
  for (const log of validated.exerciseLogs) {
    if (!planIdSet.has(log.planId)) {
      historicalLogCount++;
      deletedPlanIds.add(log.planId);
    }
    for (const s of log.sets) {
      totalSets++;
      if (isSetEntryComplete(s)) {
        completedSets++;
      }
    }
  }

  const lifetimeVolume = computeBackupLifetimeVolume(
    validated.exerciseLogs,
    displayUnits,
    displayUnits
  );

  const overwriteWarnings: string[] = [];
  if (state.profile || state.plans.length > 0 || state.logs.length > 0) {
    overwriteWarnings.push(
      `Restoring replaces ${state.plans.length} plan(s), ${state.logs.length} exercise log record(s), and local settings in your guest workspace.`
    );
  }
  if (validated.profile === null && validated.plans.length === 0 && validated.exerciseLogs.length === 0) {
    overwriteWarnings.push('This backup is empty and will clear your guest workspace.');
  }

  let confirmationToken: string | null = null;
  if (canRestore && prepareEpoch === myEpoch) {
    confirmationToken = crypto.randomUUID();
    pendingRestore = {
      token: confirmationToken,
      backupSignature: buildBackupSignature(validated),
      revision: buildGuestRevision(
        state.profile,
        state.plans,
        state.logs,
        state.preview,
        state.inFlight,
        state.meta,
        state.outboxRows
      ),
    };
  }

  return {
    exportedAt: validated.exportedAt,
    byteSize: validated.byteSize,
    displayUnits,
    planCounts: {
      total: validated.plans.length,
      active: activePlan ? 1 : 0,
      archived: validated.plans.length - (activePlan ? 1 : 0),
    },
    activePlan: activePlan
      ? {
          id: activePlan.id,
          programName: activePlan.programName,
          origin: activePlan.origin,
          updatedAt: activePlan.updatedAt,
        }
      : null,
    exerciseHistory: {
      logRecords: validated.exerciseLogs.length,
      totalSets,
      completedSets,
      incompleteSets: totalSets - completedSets,
      lifetimeVolume,
      lifetimeVolumeCompact: formatCompactVolume(lifetimeVolume),
    },
    historicalLogs: {
      logRecords: historicalLogCount,
      deletedPlanCount: deletedPlanIds.size,
    },
    draftInfo: {
      hasIntakeDraft: Boolean(validated.profile?.intakeDraft),
      hasConfirmedIntake: Boolean(validated.profile?.intake),
      hasProgramStartDate: Boolean(validated.profile?.programStartDate),
      lastSelectedWeek: validated.profile?.lastSelectedWeek ?? null,
      lastSelectedDay: validated.profile?.lastSelectedDay ?? null,
    },
    existingWorkspace: {
      hasProfile: Boolean(state.profile),
      planCount: state.plans.length,
      exerciseLogCount: state.logs.length,
      hasPendingPreview: Boolean(state.preview),
      hasInFlightGeneration: Boolean(state.inFlight),
      outboxCount: state.outboxRows.length,
    },
    overwriteWarnings,
    canRestore,
    blockReasons,
    confirmationToken,
  };
}

function clearGuestRestTimerStorage(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const prefix = 'block12:rest_timer:guest:';
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(prefix)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }
  } catch {
    return;
  }
}

export async function restoreLocalBackup(params: {
  rawJson: string;
  confirmationToken: string;
  activeScope: WorkspaceScope;
  getActiveScope?: () => WorkspaceScope;
  hasPendingWrites?: boolean | (() => boolean);
  hasUnfinishedWork?: boolean | (() => boolean);
}): Promise<{
  restored: true;
  profile: ProfileRecord | null;
  plans: StoredPlanRecord[];
  exerciseLogs: ExerciseLogRecord[];
}> {
  if (restoreInFlight) {
    throw new LocalBackupRestoreBlockedError(
      'restore_in_progress',
      BLOCK_MESSAGES.restore_in_progress
    );
  }

  restoreInFlight = true;
  const myCancelEpoch = cancelEpoch;
  const readPendingWrites = () =>
    typeof params.hasPendingWrites === 'function'
      ? params.hasPendingWrites()
      : Boolean(params.hasPendingWrites);
  const readUnfinishedWork = () =>
    typeof params.hasUnfinishedWork === 'function'
      ? params.hasUnfinishedWork()
      : Boolean(params.hasUnfinishedWork);
  const assertLiveGuard = () => {
    if (cancelEpoch !== myCancelEpoch) {
      throw new LocalBackupRestoreBlockedError(
        'confirmation_invalid',
        BLOCK_MESSAGES.confirmation_invalid
      );
    }
    const liveScope = params.getActiveScope ? params.getActiveScope() : params.activeScope;
    if (params.activeScope !== 'guest' || liveScope !== 'guest') {
      throw new LocalBackupRestoreBlockedError('not_guest_scope', BLOCK_MESSAGES.not_guest_scope);
    }
    if (readPendingWrites()) {
      throw new LocalBackupRestoreBlockedError('pending_writes', BLOCK_MESSAGES.pending_writes);
    }
    if (readUnfinishedWork()) {
      throw new LocalBackupRestoreBlockedError('unfinished_work', BLOCK_MESSAGES.unfinished_work);
    }
  };

  try {
    const active = pendingRestore;
    pendingRestore = null;

    assertLiveGuard();
    if (!active || active.token !== params.confirmationToken) {
      throw new LocalBackupRestoreBlockedError(
        'confirmation_invalid',
        BLOCK_MESSAGES.confirmation_invalid
      );
    }

    const validated = parseAndValidateLocalBackup(params.rawJson);
    if (buildBackupSignature(validated) !== active.backupSignature) {
      throw new LocalBackupRestoreBlockedError('backup_mismatch', BLOCK_MESSAGES.backup_mismatch);
    }

    const db = await getWorkspaceDb();
    assertLiveGuard();
    const tx = db.transaction(ALL_GUEST_STORES, 'readwrite');
    const txDone = tx.done;
    txDone.catch(() => undefined);
    try {
      const state = await readGuestState(tx);
      assertLiveGuard();
      const currentRevision = buildGuestRevision(
        state.profile,
        state.plans,
        state.logs,
        state.preview,
        state.inFlight,
        state.meta,
        state.outboxRows
      );
      if (!guestRevisionsEqual(currentRevision, active.revision)) {
        throw new LocalBackupRestoreBlockedError(
          'concurrent_workspace_change',
          BLOCK_MESSAGES.concurrent_workspace_change
        );
      }

      const blockers = collectBlockReasons(
        params.getActiveScope ? params.getActiveScope() : params.activeScope,
        state,
        {
          hasPendingWrites: readPendingWrites(),
          hasUnfinishedWork: readUnfinishedWork(),
        }
      );
      if (blockers.length > 0) {
        const first = blockers[0];
        throw new LocalBackupRestoreBlockedError(first, BLOCK_MESSAGES[first]);
      }

      const profilesStore = tx.objectStore('profiles');
      const plansStore = tx.objectStore('plans');
      const logsStore = tx.objectStore('exercise_logs');
      const metaStore = tx.objectStore('meta');

      await profilesStore.delete('guest');
      assertLiveGuard();
      for (const oldPlan of state.plans) {
        await plansStore.delete(['guest', oldPlan.id]);
      }
      for (const oldLog of state.logs) {
        await logsStore.delete(['guest', oldLog.planId, oldLog.weekNumber, oldLog.exerciseId]);
      }
      assertLiveGuard();
      if (state.meta?.restTimer) {
        await metaStore.put({
          scope: 'guest',
          promotion_complete: state.meta.promotion_complete,
        });
      }

      if (validated.profile) {
        await profilesStore.put(validated.profile);
      }
      for (const plan of validated.plans) {
        await plansStore.put(plan);
      }
      for (const log of validated.exerciseLogs) {
        await logsStore.put(log);
      }
      assertLiveGuard();

      await txDone;
    } catch (err) {
      try {
        tx.abort();
      } catch {
        // Transaction may already be aborted by IndexedDB.
      }
      await txDone.catch(() => undefined);
      throw err;
    }

    clearGuestRestTimerStorage();
    return {
      restored: true,
      profile: validated.profile,
      plans: validated.plans,
      exerciseLogs: validated.exerciseLogs,
    };
  } finally {
    restoreInFlight = false;
  }
}
