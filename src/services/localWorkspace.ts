import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { z } from 'zod';
import {
  BlueprintSchema,
  IntakeSchema,
  MAX_INJURIES_CHARS,
  validateBlueprintInvariants,
  SCHEMA_VERSION,
  type Blueprint,
  type DisplayUnits,
  type Intake,
} from '@block12/plan-schema';
import { PlanDocumentSchema, type PlanDocument, type PlanOrigin } from '../plans/planDocument.ts';
import { fmtDate, parseDate } from '../plans/workoutCalendar.ts';
import { activationEntry, planEntry, profileEntry } from './outboxEntries.ts';
import { clearPersistedOfflineEntitlement } from './entitlementCache.ts';

const CloudDateOnlySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Program start date must be YYYY-MM-DD.')
  .refine(
    (val) => fmtDate(parseDate(val)) === val,
    'Program start date is not a valid calendar date.'
  );

const CloudEquipmentPresetSchema = z.enum([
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

const CloudIntakeDraftSchema = z
  .object({
    biologicalSex: z.enum(['male', 'female']).optional(),
    heightCm: z.number().finite().min(0).optional(),
    weightKg: z.number().finite().min(0).optional(),
    displayUnits: z.enum(['imperial', 'metric']).optional(),
    primaryGoal: z.enum(['weight_loss', 'maintain', 'muscle_gain']).optional(),
    experienceLevel: z.enum(['beginner', 'intermediate', 'advanced']).optional(),
    liftingStyle: z
      .enum(['bodybuilding', 'powerlifting', 'olympic_weightlifting', 'general_fitness', 'unsure'])
      .optional(),
    trainingDaysPerWeek: z.number().int().min(3).max(6).optional(),
    sessionLengthMinutes: z.union([z.literal(30), z.literal(60), z.literal(90)]).optional(),
    equipment: z
      .array(CloudEquipmentPresetSchema)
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

const DB_NAME = 'block12_workspace';
const DB_VERSION = 2;
export const MAX_PLANS_PER_SCOPE = 20;

export type WorkspaceScope = 'guest' | `users/${string}`;

export interface ProfileRecord {
  scope: WorkspaceScope;
  schemaVersion: typeof SCHEMA_VERSION;
  syncVersion: number;
  activePlanId: string | null;
  intakeDraft?: Partial<Intake>;
  intake?: Intake;
  programStartDate?: string;
  lastSelectedPlanId?: string;
  lastSelectedWeek?: number;
  lastSelectedDay?: number;
  updatedAt: string;
}

export interface StoredPlanRecord extends PlanDocument {
  scope: WorkspaceScope;
}

export type OutboxOpType = 'upsert_profile' | 'upsert_plan' | 'activate_plan' | 'delete_plan';

export interface OutboxEntry {
  id?: number;
  scope: WorkspaceScope;
  opType: OutboxOpType;
  payload: Record<string, unknown>;
  status: 'pending' | 'dead_letter';
  attempts: number;
  nextRetryAt: string | null;
  lastErrorCode?: string;
  createdAt: string;
}

interface InFlightGenerationRecord {
  scope: WorkspaceScope;
  idempotencyKey: string;
  requestId: string;
  intake: Intake;
  createdAt: string;
  expiresAt: string;
  manualRetryOnly?: boolean;
}

export interface PendingPreviewRecord {
  scope: WorkspaceScope;
  blueprint: Blueprint;
  intake: Intake;
  origin: PlanOrigin;
  createdAt: string;
}

export interface PersistedRestTimerRecord {
  planId: string;
  exerciseName: string;
  totalSeconds: number;
  remainingMs: number;
  endsAt: number | null;
  running: boolean;
  paused: boolean;
  completed: boolean;
  muted: boolean;
  updatedAt: number;
}

export interface PendingActivationRecoveryRecord {
  planId: string;
  prunedPlanIds: string[];
  createdAt: string;
}

interface MetaRecord {
  scope: WorkspaceScope;
  promotion_complete: boolean;
  restTimer?: PersistedRestTimerRecord;
  pendingActivationRecovery?: PendingActivationRecoveryRecord;
  unconfirmedDraftDirty?: boolean;
}

export interface SetLogEntry {
  setNumber: number;
  weight: string;
  reps: string;
  weightUnit?: DisplayUnits;
}

export interface ExerciseLogRecord {
  scope: WorkspaceScope;
  planId: string;
  weekNumber: number;
  exerciseId: string;
  sets: SetLogEntry[];
  updatedAt: string;
}

export interface Block12DBSchema extends DBSchema {
  profiles: {
    key: WorkspaceScope;
    value: ProfileRecord;
  };
  plans: {
    key: [WorkspaceScope, string];
    value: StoredPlanRecord;
    indexes: { by_scope: WorkspaceScope };
  };
  outbox: {
    key: number;
    value: OutboxEntry;
    indexes: { by_scope: WorkspaceScope };
  };
  in_flight_generation: {
    key: WorkspaceScope;
    value: InFlightGenerationRecord;
  };
  pending_preview: {
    key: WorkspaceScope;
    value: PendingPreviewRecord;
  };
  meta: {
    key: WorkspaceScope;
    value: MetaRecord;
  };
  exercise_logs: {
    key: [WorkspaceScope, string, number, string];
    value: ExerciseLogRecord;
    indexes: {
      by_scope: WorkspaceScope;
      by_plan: [WorkspaceScope, string];
    };
  };
}

let dbPromise: Promise<IDBPDatabase<Block12DBSchema>> | null = null;
interface WorkspaceChangeCounters {
  data: number;
  content: number;
  outboxEnqueue: number;
}

const MAX_TRACKED_SCOPES = 64;
const scopeChangeCounters = new Map<WorkspaceScope, WorkspaceChangeCounters>();

function getOrCreateScopeCounters(scope: WorkspaceScope): WorkspaceChangeCounters {
  const existing = scopeChangeCounters.get(scope);
  if (existing) {
    scopeChangeCounters.delete(scope);
    scopeChangeCounters.set(scope, existing);
    return existing;
  }
  if (scopeChangeCounters.size >= MAX_TRACKED_SCOPES) {
    const oldest = scopeChangeCounters.keys().next().value;
    if (oldest !== undefined) {
      scopeChangeCounters.delete(oldest);
    }
  }
  const created: WorkspaceChangeCounters = { data: 0, content: 0, outboxEnqueue: 0 };
  scopeChangeCounters.set(scope, created);
  return created;
}

export function getWorkspaceDataSeq(scope: WorkspaceScope): number {
  return scopeChangeCounters.get(scope)?.data ?? 0;
}

export function getWorkspaceContentSeq(scope: WorkspaceScope): number {
  return scopeChangeCounters.get(scope)?.content ?? 0;
}

export function getOutboxEnqueueSeq(scope: WorkspaceScope): number {
  return scopeChangeCounters.get(scope)?.outboxEnqueue ?? 0;
}

function markDataMutated(scope: WorkspaceScope): void {
  const counters = getOrCreateScopeCounters(scope);
  counters.data += 1;
}

function markContentMutated(scope: WorkspaceScope): void {
  const counters = getOrCreateScopeCounters(scope);
  counters.data += 1;
  counters.content += 1;
}

function markOutboxEnqueued(scope: WorkspaceScope): void {
  const counters = getOrCreateScopeCounters(scope);
  counters.outboxEnqueue += 1;
}

export function getWorkspaceDb(): Promise<IDBPDatabase<Block12DBSchema>> {
  if (!dbPromise) {
    dbPromise = openDB<Block12DBSchema>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('profiles')) {
          db.createObjectStore('profiles', { keyPath: 'scope' });
        }
        if (!db.objectStoreNames.contains('plans')) {
          const plansStore = db.createObjectStore('plans', { keyPath: ['scope', 'id'] });
          plansStore.createIndex('by_scope', 'scope');
        }
        if (!db.objectStoreNames.contains('outbox')) {
          const outboxStore = db.createObjectStore('outbox', {
            keyPath: 'id',
            autoIncrement: true,
          });
          outboxStore.createIndex('by_scope', 'scope');
        }
        if (!db.objectStoreNames.contains('in_flight_generation')) {
          db.createObjectStore('in_flight_generation', { keyPath: 'scope' });
        }
        if (!db.objectStoreNames.contains('pending_preview')) {
          db.createObjectStore('pending_preview', { keyPath: 'scope' });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'scope' });
        }
        if (!db.objectStoreNames.contains('exercise_logs')) {
          const logsStore = db.createObjectStore('exercise_logs', {
            keyPath: ['scope', 'planId', 'weekNumber', 'exerciseId'],
          });
          logsStore.createIndex('by_scope', 'scope');
          logsStore.createIndex('by_plan', ['scope', 'planId']);
        }
      },
    });
  }
  return dbPromise;
}

export async function closeWorkspaceDb(): Promise<void> {
  if (!dbPromise) return;
  const db = await dbPromise;
  db.close();
  dbPromise = null;
}

export async function deleteWorkspaceDb(): Promise<void> {
  await closeWorkspaceDb();
  scopeChangeCounters.clear();
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

export async function getProfile(scope: WorkspaceScope): Promise<ProfileRecord | undefined> {
  const db = await getWorkspaceDb();
  return db.get('profiles', scope);
}

export async function saveProgramStartDate(
  scope: WorkspaceScope,
  programStartDate: string
): Promise<ProfileRecord> {
  const db = await getWorkspaceDb();
  const existing = await db.get('profiles', scope);
  const now = new Date().toISOString();
  const next: ProfileRecord = existing
    ? { ...existing, programStartDate, updatedAt: now }
    : {
        scope,
        schemaVersion: SCHEMA_VERSION,
        syncVersion: 0,
        activePlanId: null,
        programStartDate,
        updatedAt: now,
      };
  await db.put('profiles', next);
  markContentMutated(scope);
  return next;
}

export async function saveLastSelectedSession(
  scope: WorkspaceScope,
  planId: string,
  weekNumber: number,
  dayNumber: number
): Promise<ProfileRecord> {
  const db = await getWorkspaceDb();
  const existing = await db.get('profiles', scope);
  const now = new Date().toISOString();
  const next: ProfileRecord = existing
    ? {
        ...existing,
        lastSelectedPlanId: planId,
        lastSelectedWeek: weekNumber,
        lastSelectedDay: dayNumber,
        updatedAt: now,
      }
    : {
        scope,
        schemaVersion: SCHEMA_VERSION,
        syncVersion: 0,
        activePlanId: null,
        lastSelectedPlanId: planId,
        lastSelectedWeek: weekNumber,
        lastSelectedDay: dayNumber,
        updatedAt: now,
      };
  await db.put('profiles', next);
  markContentMutated(scope);
  return next;
}

export async function saveDisplayUnits(
  scope: WorkspaceScope,
  displayUnits: DisplayUnits
): Promise<void> {
  const db = await getWorkspaceDb();
  const tx = db.transaction(['profiles', 'plans', 'exercise_logs'], 'readwrite');
  const profilesStore = tx.objectStore('profiles');
  const plansStore = tx.objectStore('plans');
  const logsStore = tx.objectStore('exercise_logs');
  const now = new Date().toISOString();

  const [existingProfile, allPlans, allLogs] = await Promise.all([
    profilesStore.get(scope),
    plansStore.index('by_scope').getAll(scope),
    logsStore.index('by_scope').getAll(scope),
  ]);

  const activePlan = allPlans.find((plan) => plan.status === 'active');
  const priorDisplayUnits: DisplayUnits =
    existingProfile?.intake?.displayUnits ??
    existingProfile?.intakeDraft?.displayUnits ??
    activePlan?.intake.displayUnits ??
    'imperial';

  if (existingProfile) {
    await profilesStore.put({
      ...existingProfile,
      intake: existingProfile.intake
        ? { ...existingProfile.intake, displayUnits }
        : undefined,
      intakeDraft: existingProfile.intakeDraft
        ? { ...existingProfile.intakeDraft, displayUnits }
        : { displayUnits },
      updatedAt: now,
    });
  } else {
    await profilesStore.put({
      scope,
      schemaVersion: SCHEMA_VERSION,
      syncVersion: 0,
      activePlanId: null,
      intakeDraft: { displayUnits },
      updatedAt: now,
    });
  }

  for (const plan of allPlans) {
    if (plan.status === 'active') {
      await plansStore.put({
        ...plan,
        intake: { ...plan.intake, displayUnits },
        updatedAt: now,
      });
    }
  }

  for (const log of allLogs) {
    let changed = false;
    const nextSets = log.sets.map((s) => {
      if (s.weight.trim() && !s.weightUnit) {
        changed = true;
        return { ...s, weightUnit: priorDisplayUnits };
      }
      return s;
    });
    if (changed) {
      await logsStore.put({ ...log, sets: nextSets });
    }
  }

  await tx.done;
  markContentMutated(scope);
}

export async function getUnconfirmedDraftDirty(scope: WorkspaceScope): Promise<boolean> {
  const db = await getWorkspaceDb();
  const meta = await db.get('meta', scope);
  return meta?.unconfirmedDraftDirty === true;
}

export async function saveIntakeDraft(
  scope: WorkspaceScope,
  intakeDraft: Partial<Intake>
): Promise<ProfileRecord> {
  const db = await getWorkspaceDb();
  const tx = db.transaction(['profiles', 'meta'], 'readwrite');
  const profilesStore = tx.objectStore('profiles');
  const metaStore = tx.objectStore('meta');
  const [existing, existingMeta] = await Promise.all([
    profilesStore.get(scope),
    metaStore.get(scope),
  ]);
  const now = new Date().toISOString();
  const next: ProfileRecord = existing
    ? { ...existing, intakeDraft, updatedAt: now }
    : {
        scope,
        schemaVersion: SCHEMA_VERSION,
        syncVersion: 0,
        activePlanId: null,
        intakeDraft,
        updatedAt: now,
      };
  await profilesStore.put(next);
  await metaStore.put({
    ...(existingMeta ?? { scope, promotion_complete: true }),
    scope,
    unconfirmedDraftDirty: true,
  });
  await tx.done;
  markContentMutated(scope);
  return next;
}

export async function saveConfirmedIntake(
  scope: WorkspaceScope,
  intake: Intake
): Promise<ProfileRecord> {
  const db = await getWorkspaceDb();
  const tx = db.transaction(['profiles', 'meta'], 'readwrite');
  const profilesStore = tx.objectStore('profiles');
  const metaStore = tx.objectStore('meta');
  const [existing, existingMeta] = await Promise.all([
    profilesStore.get(scope),
    metaStore.get(scope),
  ]);
  const now = new Date().toISOString();
  const next: ProfileRecord = existing
    ? { ...existing, intake, intakeDraft: intake, updatedAt: now }
    : {
        scope,
        schemaVersion: SCHEMA_VERSION,
        syncVersion: 0,
        activePlanId: null,
        intake,
        intakeDraft: intake,
        updatedAt: now,
      };
  await profilesStore.put(next);
  await metaStore.put({
    ...(existingMeta ?? { scope, promotion_complete: true }),
    scope,
    unconfirmedDraftDirty: false,
  });
  await tx.done;
  markContentMutated(scope);
  return next;
}

export async function listPlans(scope: WorkspaceScope): Promise<StoredPlanRecord[]> {
  const db = await getWorkspaceDb();
  const records = await db.getAllFromIndex('plans', 'by_scope', scope);
  return records
    .filter((plan) => PlanDocumentSchema.shape.weeks.safeParse(plan.weeks).success)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export async function saveAndActivatePlan(
  scope: WorkspaceScope,
  plan: PlanDocument
): Promise<{ plan: StoredPlanRecord; prunedPlanIds: string[] }> {
  PlanDocumentSchema.shape.weeks.parse(plan.weeks);
  const db = await getWorkspaceDb();
  const tx = db.transaction(['profiles', 'plans'], 'readwrite');
  const profilesStore = tx.objectStore('profiles');
  const plansStore = tx.objectStore('plans');

  const existingPlans = await plansStore.index('by_scope').getAll(scope);
  const now = plan.updatedAt;
  const prunedPlanIds: string[] = [];

  for (const existing of existingPlans) {
    if (existing.id !== plan.id && existing.status === 'active') {
      await plansStore.put({ ...existing, status: 'archived', updatedAt: now });
    }
  }

  const updatedAll = await plansStore.index('by_scope').getAll(scope);
  const alreadyPresent = updatedAll.some((p) => p.id === plan.id);
  const nonActiveArchived = updatedAll
    .filter((p) => p.id !== plan.id && p.status === 'archived')
    .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));

  const projectedCount = updatedAll.length + (alreadyPresent ? 0 : 1);
  let excess = Math.max(0, projectedCount - MAX_PLANS_PER_SCOPE);
  for (const candidate of nonActiveArchived) {
    if (excess <= 0) break;
    await plansStore.delete([scope, candidate.id]);
    prunedPlanIds.push(candidate.id);
    excess--;
  }

  const storedPlan: StoredPlanRecord = { ...plan, scope, status: 'active' };
  await plansStore.put(storedPlan);

  const existingProfile = await profilesStore.get(scope);
  const nextProfile: ProfileRecord = existingProfile
    ? {
        ...existingProfile,
        intake: plan.intake,
        intakeDraft: plan.intake,
        activePlanId: plan.id,
        updatedAt: now,
      }
    : {
        scope,
        schemaVersion: SCHEMA_VERSION,
        syncVersion: 0,
        activePlanId: plan.id,
        intake: plan.intake,
        intakeDraft: plan.intake,
        updatedAt: now,
      };
  await profilesStore.put(nextProfile);

  await tx.done;
  markContentMutated(scope);
  return { plan: storedPlan, prunedPlanIds };
}

function previewFingerprint(preview: PendingPreviewRecord): string {
  return JSON.stringify({
    scope: preview.scope,
    origin: preview.origin,
    createdAt: preview.createdAt,
    blueprint: canonicalizeJsonValue(preview.blueprint),
    intake: canonicalizeJsonValue(preview.intake),
  });
}

function abortTxQuietly(tx: { abort: () => void }): void {
  try {
    tx.abort();
  } catch {
    void 0;
  }
}

export async function activatePendingPreviewAtomically(
  scope: WorkspaceScope,
  expectedPreview: PendingPreviewRecord,
  plan: PlanDocument
): Promise<
  | { activated: true; plan: StoredPlanRecord; profile: ProfileRecord; prunedPlanIds: string[] }
  | { activated: false }
> {
  PlanDocumentSchema.shape.weeks.parse(plan.weeks);
  const expectedFp = previewFingerprint(expectedPreview);
  const db = await getWorkspaceDb();
  const tx = db.transaction(['profiles', 'plans', 'pending_preview', 'meta'], 'readwrite');
  let txDoneError: unknown = null;
  let hasTxDoneError = false;
  const txDoneSettled = tx.done.catch((err: unknown) => {
    hasTxDoneError = true;
    txDoneError = err;
  });

  try {
    const profilesStore = tx.objectStore('profiles');
    const plansStore = tx.objectStore('plans');
    const previewStore = tx.objectStore('pending_preview');
    const metaStore = tx.objectStore('meta');

    const livePreview = await previewStore.get(scope);
    if (!livePreview || previewFingerprint(livePreview) !== expectedFp) {
      abortTxQuietly(tx);
      await txDoneSettled;
      return { activated: false };
    }

    const existingPlans = await plansStore.index('by_scope').getAll(scope);
    const now = plan.updatedAt;
    const prunedPlanIds: string[] = [];

    for (const existing of existingPlans) {
      if (existing.id !== plan.id && existing.status === 'active') {
        await plansStore.put({ ...existing, status: 'archived', updatedAt: now });
      }
    }

    const updatedAll = await plansStore.index('by_scope').getAll(scope);
    const alreadyPresent = updatedAll.some((p) => p.id === plan.id);
    const nonActiveArchived = updatedAll
      .filter((p) => p.id !== plan.id && p.status === 'archived')
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));

    const projectedCount = updatedAll.length + (alreadyPresent ? 0 : 1);
    let excess = Math.max(0, projectedCount - MAX_PLANS_PER_SCOPE);
    for (const candidate of nonActiveArchived) {
      if (excess <= 0) break;
      await plansStore.delete([scope, candidate.id]);
      prunedPlanIds.push(candidate.id);
      excess--;
    }

    const storedPlan: StoredPlanRecord = { ...plan, scope, status: 'active' };
    await plansStore.put(storedPlan);

    const existingProfile = await profilesStore.get(scope);
    const nextProfile: ProfileRecord = existingProfile
      ? {
          ...existingProfile,
          intake: plan.intake,
          intakeDraft: plan.intake,
          activePlanId: plan.id,
          updatedAt: now,
        }
      : {
          scope,
          schemaVersion: SCHEMA_VERSION,
          syncVersion: 0,
          activePlanId: plan.id,
          intake: plan.intake,
          intakeDraft: plan.intake,
          updatedAt: now,
        };
    await profilesStore.put(nextProfile);
    await previewStore.delete(scope);
    if (scope !== 'guest') {
      const existingMeta = await metaStore.get(scope);
      await metaStore.put({
        scope,
        promotion_complete: existingMeta?.promotion_complete ?? false,
        ...(existingMeta?.restTimer ? { restTimer: existingMeta.restTimer } : {}),
        pendingActivationRecovery: {
          planId: storedPlan.id,
          prunedPlanIds,
          createdAt: now,
        },
      });
    }

    await txDoneSettled;
    if (hasTxDoneError) {
      throw txDoneError;
    }
    markContentMutated(scope);
    return { activated: true, plan: storedPlan, profile: nextProfile, prunedPlanIds };
  } catch (err) {
    abortTxQuietly(tx);
    await txDoneSettled;
    throw err;
  }
}

export async function deleteArchivedPlan(
  scope: WorkspaceScope,
  planId: string
): Promise<boolean> {
  const db = await getWorkspaceDb();
  const plan = await db.get('plans', [scope, planId]);
  if (!plan || plan.status !== 'archived') {
    return false;
  }
  await db.delete('plans', [scope, planId]);
  markContentMutated(scope);
  return true;
}

export async function getPendingPreview(
  scope: WorkspaceScope
): Promise<PendingPreviewRecord | undefined> {
  const db = await getWorkspaceDb();
  const preview = await db.get('pending_preview', scope);
  if (!preview || !BlueprintSchema.safeParse(preview.blueprint).success) return undefined;
  return validateBlueprintInvariants(preview.blueprint, preview.intake).ok ? preview : undefined;
}

export async function setPendingPreview(record: PendingPreviewRecord): Promise<void> {
  const db = await getWorkspaceDb();
  await db.put('pending_preview', record);
  markContentMutated(record.scope);
}

export async function clearPendingPreview(scope: WorkspaceScope): Promise<void> {
  const db = await getWorkspaceDb();
  await db.delete('pending_preview', scope);
  markContentMutated(scope);
}

export async function clearPendingPreviewIfMatches(
  scope: WorkspaceScope,
  expectedPreview: PendingPreviewRecord
): Promise<boolean> {
  const expectedFp = previewFingerprint(expectedPreview);
  const db = await getWorkspaceDb();
  const tx = db.transaction(['pending_preview'], 'readwrite');
  let txDoneError: unknown = null;
  let hasTxDoneError = false;
  const txDoneSettled = tx.done.catch((err: unknown) => {
    hasTxDoneError = true;
    txDoneError = err;
  });

  try {
    const store = tx.objectStore('pending_preview');
    const live = await store.get(scope);
    if (!live || previewFingerprint(live) !== expectedFp) {
      abortTxQuietly(tx);
      await txDoneSettled;
      return false;
    }
    await store.delete(scope);
    await txDoneSettled;
    if (hasTxDoneError) {
      throw txDoneError;
    }
    markContentMutated(scope);
    return true;
  } catch (err) {
    abortTxQuietly(tx);
    await txDoneSettled;
    throw err;
  }
}

export async function getInFlightGeneration(
  scope: WorkspaceScope
): Promise<InFlightGenerationRecord | undefined> {
  const db = await getWorkspaceDb();
  return db.get('in_flight_generation', scope);
}

export async function setInFlightGeneration(
  record: InFlightGenerationRecord
): Promise<void> {
  const db = await getWorkspaceDb();
  await db.put('in_flight_generation', record);
}

export async function clearInFlightGeneration(scope: WorkspaceScope): Promise<void> {
  const db = await getWorkspaceDb();
  await db.delete('in_flight_generation', scope);
}

export async function clearInFlightGenerationIfMatches(
  scope: WorkspaceScope,
  expectedIdempotencyKey: string,
  expectedRequestId: string,
  options?: { isStale?: () => boolean }
): Promise<boolean> {
  if (options?.isStale?.()) {
    return false;
  }
  const db = await getWorkspaceDb();
  const tx = db.transaction(['in_flight_generation'], 'readwrite');
  let txDoneError: unknown = null;
  let hasTxDoneError = false;
  const txDoneSettled = tx.done.catch((err: unknown) => {
    hasTxDoneError = true;
    txDoneError = err;
  });

  try {
    const store = tx.objectStore('in_flight_generation');
    const current = await store.get(scope);
    if (
      options?.isStale?.() ||
      !current ||
      current.idempotencyKey !== expectedIdempotencyKey ||
      current.requestId !== expectedRequestId
    ) {
      abortTxQuietly(tx);
      await txDoneSettled;
      return false;
    }
    if (options?.isStale?.()) {
      abortTxQuietly(tx);
      await txDoneSettled;
      return false;
    }
    await store.delete(scope);
    if (options?.isStale?.()) {
      abortTxQuietly(tx);
      await txDoneSettled;
      return false;
    }
    await txDoneSettled;
    if (hasTxDoneError) {
      throw txDoneError;
    }
    return true;
  } catch (err) {
    abortTxQuietly(tx);
    await txDoneSettled;
    throw err;
  }
}

export async function replaceInFlightGenerationIfMatches(
  scope: WorkspaceScope,
  expectedIdempotencyKey: string,
  expectedRequestId: string,
  nextRecord: InFlightGenerationRecord,
  options?: { isStale?: () => boolean }
): Promise<boolean> {
  if (options?.isStale?.()) {
    return false;
  }
  const db = await getWorkspaceDb();
  const tx = db.transaction(['in_flight_generation'], 'readwrite');
  let txDoneError: unknown = null;
  let hasTxDoneError = false;
  const txDoneSettled = tx.done.catch((err: unknown) => {
    hasTxDoneError = true;
    txDoneError = err;
  });

  try {
    const store = tx.objectStore('in_flight_generation');
    const current = await store.get(scope);
    if (
      options?.isStale?.() ||
      !current ||
      current.idempotencyKey !== expectedIdempotencyKey ||
      current.requestId !== expectedRequestId
    ) {
      abortTxQuietly(tx);
      await txDoneSettled;
      return false;
    }
    if (options?.isStale?.()) {
      abortTxQuietly(tx);
      await txDoneSettled;
      return false;
    }
    await store.put(nextRecord);
    if (options?.isStale?.()) {
      abortTxQuietly(tx);
      await txDoneSettled;
      return false;
    }
    await txDoneSettled;
    if (hasTxDoneError) {
      throw txDoneError;
    }
    return true;
  } catch (err) {
    abortTxQuietly(tx);
    await txDoneSettled;
    throw err;
  }
}

export async function commitInFlightGenerationSuccess(
  scope: WorkspaceScope,
  expectedIdempotencyKey: string,
  expectedRequestId: string,
  preview: PendingPreviewRecord,
  options?: { isStale?: () => boolean }
): Promise<boolean> {
  if (options?.isStale?.()) {
    return false;
  }
  const db = await getWorkspaceDb();
  const tx = db.transaction(['in_flight_generation', 'pending_preview'], 'readwrite');
  let txDoneError: unknown = null;
  let hasTxDoneError = false;
  const txDoneSettled = tx.done.catch((err: unknown) => {
    hasTxDoneError = true;
    txDoneError = err;
  });

  try {
    const inFlightStore = tx.objectStore('in_flight_generation');
    const previewStore = tx.objectStore('pending_preview');
    const current = await inFlightStore.get(scope);
    if (
      options?.isStale?.() ||
      !current ||
      current.idempotencyKey !== expectedIdempotencyKey ||
      current.requestId !== expectedRequestId
    ) {
      abortTxQuietly(tx);
      await txDoneSettled;
      return false;
    }
    await previewStore.put(preview);
    if (options?.isStale?.()) {
      abortTxQuietly(tx);
      await txDoneSettled;
      return false;
    }
    await inFlightStore.delete(scope);
    if (options?.isStale?.()) {
      abortTxQuietly(tx);
      await txDoneSettled;
      return false;
    }
    await txDoneSettled;
    if (hasTxDoneError) {
      throw txDoneError;
    }
    markContentMutated(scope);
    return true;
  } catch (err) {
    abortTxQuietly(tx);
    await txDoneSettled;
    throw err;
  }
}

export async function enqueueOutbox(
  entry: Omit<OutboxEntry, 'id'>
): Promise<number> {
  const db = await getWorkspaceDb();
  const id = await db.add('outbox', entry);
  markOutboxEnqueued(entry.scope);
  return id;
}

export async function listOutbox(scope: WorkspaceScope): Promise<OutboxEntry[]> {
  const db = await getWorkspaceDb();
  return db.getAllFromIndex('outbox', 'by_scope', scope);
}

export async function getOutboxEntry(id: number): Promise<OutboxEntry | undefined> {
  const db = await getWorkspaceDb();
  return db.get('outbox', id);
}

export function canonicalOutboxPayload(payload: Record<string, unknown>): string {
  return JSON.stringify(canonicalizeJsonValue(payload));
}

export type ConditionalOutboxResult = 'applied' | 'stale_entry' | 'canceled';

function matchesOutboxSnapshot(
  current: OutboxEntry | undefined,
  expected: {
    id: number;
    scope: WorkspaceScope;
    opType: OutboxOpType;
    status: OutboxEntry['status'];
    payloadFingerprint: string;
  }
): current is OutboxEntry {
  return Boolean(
    current &&
      current.id === expected.id &&
      current.scope === expected.scope &&
      current.opType === expected.opType &&
      current.status === expected.status &&
      canonicalOutboxPayload(current.payload) === expected.payloadFingerprint
  );
}

export async function mutateOutboxEntryIfUnchanged(params: {
  id: number;
  scope: WorkspaceScope;
  opType: OutboxOpType;
  expectedStatus: OutboxEntry['status'];
  expectedPayloadFingerprint: string;
  patch: Partial<Pick<OutboxEntry, 'status' | 'attempts' | 'nextRetryAt' | 'lastErrorCode'>>;
  isCanceled?: () => boolean;
}): Promise<ConditionalOutboxResult> {
  if (params.isCanceled?.()) return 'canceled';
  const db = await getWorkspaceDb();
  if (params.isCanceled?.()) return 'canceled';
  const tx = db.transaction('outbox', 'readwrite');
  const txDone = tx.done;
  txDone.catch(() => undefined);
  try {
    const current = await tx.store.get(params.id);
    if (params.isCanceled?.()) {
      abortIfActive(tx);
      await txDone.catch(() => undefined);
      return 'canceled';
    }
    if (
      !matchesOutboxSnapshot(current, {
        id: params.id,
        scope: params.scope,
        opType: params.opType,
        status: params.expectedStatus,
        payloadFingerprint: params.expectedPayloadFingerprint,
      })
    ) {
      await txDone;
      return 'stale_entry';
    }
    await tx.store.put({
      ...current,
      ...params.patch,
    });
    if (params.isCanceled?.()) {
      abortIfActive(tx);
      await txDone.catch(() => undefined);
      return 'canceled';
    }
    await txDone;
    if (params.patch.status === 'dead_letter') {
      markOutboxEnqueued(params.scope);
    }
    return 'applied';
  } catch (err) {
    abortIfActive(tx);
    await txDone.catch(() => undefined);
    throw err;
  }
}

export async function commitOutboxAckTransaction(params: {
  id: number;
  scope: WorkspaceScope;
  opType: OutboxOpType;
  expectedPayloadFingerprint: string;
  versionUpdates?: {
    profileSyncVersion?: number;
    planId?: string;
    planSyncVersion?: number;
  };
  isCanceled?: () => boolean;
}): Promise<ConditionalOutboxResult> {
  if (params.isCanceled?.()) return 'canceled';
  const db = await getWorkspaceDb();
  if (params.isCanceled?.()) return 'canceled';
  const tx = db.transaction(['outbox', 'profiles', 'plans', 'meta'], 'readwrite');
  const txDone = tx.done;
  txDone.catch(() => undefined);
  try {
    const current = await tx.objectStore('outbox').get(params.id);
    if (params.isCanceled?.()) {
      abortIfActive(tx);
      await txDone.catch(() => undefined);
      return 'canceled';
    }
    if (
      !matchesOutboxSnapshot(current, {
        id: params.id,
        scope: params.scope,
        opType: params.opType,
        status: 'pending',
        payloadFingerprint: params.expectedPayloadFingerprint,
      })
    ) {
      await txDone;
      return 'stale_entry';
    }
    const updates = params.versionUpdates;
    if (updates && typeof updates.profileSyncVersion === 'number') {
      const profile = await tx.objectStore('profiles').get(params.scope);
      if (params.isCanceled?.()) {
        abortIfActive(tx);
        await txDone.catch(() => undefined);
        return 'canceled';
      }
      if (profile) {
        await tx.objectStore('profiles').put({
          ...profile,
          syncVersion: updates.profileSyncVersion,
        });
      }
    }
    if (updates?.planId && typeof updates.planSyncVersion === 'number') {
      const plan = await tx.objectStore('plans').get([params.scope, updates.planId]);
      if (params.isCanceled?.()) {
        abortIfActive(tx);
        await txDone.catch(() => undefined);
        return 'canceled';
      }
      if (plan) {
        await tx.objectStore('plans').put({
          ...plan,
          syncVersion: updates.planSyncVersion,
        });
      }
    }
    await tx.objectStore('outbox').delete(params.id);
    if (params.opType === 'activate_plan' && updates?.planId) {
      const metaStore = tx.objectStore('meta');
      const existingMeta = await metaStore.get(params.scope);
      if (existingMeta?.pendingActivationRecovery?.planId === updates.planId) {
        await metaStore.put({
          scope: params.scope,
          promotion_complete: existingMeta.promotion_complete,
          ...(existingMeta.restTimer ? { restTimer: existingMeta.restTimer } : {}),
        });
      }
    }
    if (params.isCanceled?.()) {
      abortIfActive(tx);
      await txDone.catch(() => undefined);
      return 'canceled';
    }
    await txDone;
    markDataMutated(params.scope);
    return 'applied';
  } catch (err) {
    abortIfActive(tx);
    await txDone.catch(() => undefined);
    throw err;
  }
}

export async function updateOutboxEntry(entry: OutboxEntry): Promise<void> {
  const db = await getWorkspaceDb();
  await db.put('outbox', entry);
  markOutboxEnqueued(entry.scope);
}

export async function deleteOutboxEntry(id: number): Promise<void> {
  const db = await getWorkspaceDb();
  await db.delete('outbox', id);
}

export async function clearDeadLetter(scope: WorkspaceScope): Promise<void> {
  const db = await getWorkspaceDb();
  const tx = db.transaction('outbox', 'readwrite');
  const entries = await tx.store.index('by_scope').getAll(scope);
  for (const entry of entries) {
    if (entry.status === 'dead_letter' && entry.id !== undefined) {
      await tx.store.delete(entry.id);
    }
  }
  await tx.done;
}

export async function clearWorkspace(scope: WorkspaceScope): Promise<void> {
  const db = await getWorkspaceDb();
  const tx = db.transaction(
    [
      'profiles',
      'plans',
      'outbox',
      'in_flight_generation',
      'pending_preview',
      'meta',
      'exercise_logs',
    ],
    'readwrite'
  );
  await tx.objectStore('profiles').delete(scope);

  const plans = await tx.objectStore('plans').index('by_scope').getAll(scope);
  for (const plan of plans) {
    await tx.objectStore('plans').delete([scope, plan.id]);
  }

  const outboxRows = await tx.objectStore('outbox').index('by_scope').getAll(scope);
  for (const row of outboxRows) {
    if (row.id !== undefined) {
      await tx.objectStore('outbox').delete(row.id);
    }
  }

  const logs = await tx.objectStore('exercise_logs').index('by_scope').getAll(scope);
  for (const log of logs) {
    await tx
      .objectStore('exercise_logs')
      .delete([scope, log.planId, log.weekNumber, log.exerciseId]);
  }

  await tx.objectStore('in_flight_generation').delete(scope);
  await tx.objectStore('pending_preview').delete(scope);
  await tx.objectStore('meta').delete(scope);
  await tx.done;
  markContentMutated(scope);
  if (scope.startsWith('users/')) {
    clearPersistedOfflineEntitlement(scope.slice('users/'.length));
  }

  try {
    const storage =
      typeof window !== 'undefined' && typeof window.localStorage?.key === 'function'
        ? window.localStorage
        : typeof localStorage !== 'undefined' && typeof localStorage?.key === 'function'
          ? localStorage
          : null;
    if (storage) {
      const prefixes = [
        `block12:rest_timer:${scope}:`,
        `block12:last_session:${scope}:`,
      ];
      const exactKeys = new Set([`block12:entitlement:${scope}`]);
      const keysToRemove: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key && (exactKeys.has(key) || prefixes.some((p) => key.startsWith(p)))) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        storage.removeItem(key);
      }
    }
  } catch {
    return;
  }
}

export async function getRestTimerState(
  scope: WorkspaceScope
): Promise<PersistedRestTimerRecord | undefined> {
  const db = await getWorkspaceDb();
  const meta = await db.get('meta', scope);
  return meta?.restTimer;
}

export async function enqueueActivationOutboxAndClearRecovery(
  entry: Omit<OutboxEntry, 'id'>,
  planId: string
): Promise<number> {
  const db = await getWorkspaceDb();
  const tx = db.transaction(['outbox', 'meta'], 'readwrite');
  const txDone = tx.done;
  txDone.catch(() => undefined);
  try {
    const outboxStore = tx.objectStore('outbox');
    const existingRows = await outboxStore.index('by_scope').getAll(entry.scope);
    const duplicate = existingRows.find(
      (r) =>
        r.opType === 'activate_plan' &&
        r.status === 'pending' &&
        r.payload.planId === planId &&
        r.id !== undefined
    );
    const id = duplicate?.id ?? (await outboxStore.add(entry as OutboxEntry));
    if (entry.scope !== 'guest') {
      const metaStore = tx.objectStore('meta');
      const existingMeta = await metaStore.get(entry.scope);
      if (existingMeta?.pendingActivationRecovery?.planId === planId) {
        await metaStore.put({
          scope: entry.scope,
          promotion_complete: existingMeta.promotion_complete,
          ...(existingMeta.restTimer ? { restTimer: existingMeta.restTimer } : {}),
        });
      }
    }
    await txDone;
    if (!duplicate) {
      markOutboxEnqueued(entry.scope);
    }
    return id;
  } catch (err) {
    abortIfActive(tx);
    await txDone.catch(() => undefined);
    throw err;
  }
}

export async function getPendingActivationRecovery(
  scope: WorkspaceScope
): Promise<PendingActivationRecoveryRecord | undefined> {
  if (scope === 'guest') return undefined;
  const db = await getWorkspaceDb();
  const meta = await db.get('meta', scope);
  return meta?.pendingActivationRecovery;
}

export async function clearPendingActivationRecovery(
  scope: WorkspaceScope,
  expectedPlanId?: string
): Promise<void> {
  if (scope === 'guest') return;
  const db = await getWorkspaceDb();
  const tx = db.transaction('meta', 'readwrite');
  tx.done.catch(() => undefined);
  const store = tx.objectStore('meta');
  const existing = await store.get(scope);
  if (!existing?.pendingActivationRecovery) {
    await tx.done;
    return;
  }
  if (
    expectedPlanId !== undefined &&
    existing.pendingActivationRecovery.planId !== expectedPlanId
  ) {
    await tx.done;
    return;
  }
  await store.put({
    scope,
    promotion_complete: existing.promotion_complete,
    ...(existing.restTimer ? { restTimer: existing.restTimer } : {}),
  });
  await tx.done;
}

export async function saveRestTimerState(
  scope: WorkspaceScope,
  timer: PersistedRestTimerRecord | null
): Promise<void> {
  const db = await getWorkspaceDb();
  const tx = db.transaction('meta', 'readwrite');
  tx.done.catch(() => undefined);
  const store = tx.objectStore('meta');
  const existing = await store.get(scope);
  if (timer === null) {
    if (existing) {
      await store.put({
        scope,
        promotion_complete: existing.promotion_complete,
        ...(existing.pendingActivationRecovery
          ? { pendingActivationRecovery: existing.pendingActivationRecovery }
          : {}),
      });
    }
  } else {
    await store.put({
      scope,
      promotion_complete: existing?.promotion_complete ?? false,
      restTimer: timer,
      ...(existing?.pendingActivationRecovery
        ? { pendingActivationRecovery: existing.pendingActivationRecovery }
        : {}),
    });
  }
  await tx.done;
}

export async function listPlanExerciseLogs(
  scope: WorkspaceScope,
  planId: string
): Promise<ExerciseLogRecord[]> {
  const db = await getWorkspaceDb();
  return db.getAllFromIndex('exercise_logs', 'by_plan', [scope, planId]);
}

export async function listScopeExerciseLogs(
  scope: WorkspaceScope
): Promise<ExerciseLogRecord[]> {
  const db = await getWorkspaceDb();
  return db.getAllFromIndex('exercise_logs', 'by_scope', scope);
}

export async function saveExerciseLog(record: ExerciseLogRecord): Promise<void> {
  const db = await getWorkspaceDb();
  await db.put('exercise_logs', record);
}

export async function patchExerciseLogSet(params: {
  scope: WorkspaceScope;
  planId: string;
  weekNumber: number;
  exerciseId: string;
  totalSets: number;
  setIndex: number;
  patch: Partial<SetLogEntry>;
  updatedAt?: string;
}): Promise<ExerciseLogRecord> {
  const db = await getWorkspaceDb();
  const tx = db.transaction('exercise_logs', 'readwrite');
  tx.done.catch(() => undefined);
  const store = tx.objectStore('exercise_logs');
  const existing = await store.get([
    params.scope,
    params.planId,
    params.weekNumber,
    params.exerciseId,
  ]);

  const baseSets = existing?.sets ?? [];
  const length = Math.max(params.totalSets, baseSets.length, params.setIndex + 1);
  const nextSets: SetLogEntry[] = Array.from({ length }, (_, i) => {
    return baseSets[i] ?? { setNumber: i + 1, weight: '', reps: '' };
  });

  nextSets[params.setIndex] = {
    ...nextSets[params.setIndex],
    ...params.patch,
    setNumber: params.setIndex + 1,
  };

  const nextRecord: ExerciseLogRecord = {
    scope: params.scope,
    planId: params.planId,
    weekNumber: params.weekNumber,
    exerciseId: params.exerciseId,
    sets: nextSets,
    updatedAt: params.updatedAt ?? new Date().toISOString(),
  };

  await store.put(nextRecord);
  await tx.done;
  return nextRecord;
}

export async function exportFreeBackupJson(scope: WorkspaceScope): Promise<string> {
  const db = await getWorkspaceDb();
  const tx = db.transaction(['profiles', 'plans', 'exercise_logs'], 'readonly');
  const txDone = tx.done;
  txDone.catch(() => undefined);
  try {
    const [profile, plans, exerciseLogs] = await Promise.all([
      tx.objectStore('profiles').get(scope),
      tx.objectStore('plans').index('by_scope').getAll(scope),
      tx.objectStore('exercise_logs').index('by_scope').getAll(scope),
    ]);
    await txDone;
    return JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        schemaVersion: SCHEMA_VERSION,
        profile: profile ?? null,
        plans,
        exerciseLogs,
      },
      null,
      2
    );
  } catch (err) {
    await txDone.catch(() => undefined);
    throw err;
  }
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
    try {
      return await navigator.storage.persist();
    } catch {
      return false;
    }
  }
  return false;
}

export async function promoteGuestToUser(
  userId: string,
  options?: { forceOverwrite?: boolean }
): Promise<{ promoted: boolean; conflict?: boolean }> {
  const targetScope: WorkspaceScope = `users/${userId}`;
  const db = await getWorkspaceDb();
  const tx = db.transaction(
    ['profiles', 'plans', 'pending_preview', 'meta', 'exercise_logs', 'outbox'],
    'readwrite'
  );

  const profilesStore = tx.objectStore('profiles');
  const plansStore = tx.objectStore('plans');
  const previewStore = tx.objectStore('pending_preview');
  const metaStore = tx.objectStore('meta');
  const logsStore = tx.objectStore('exercise_logs');
  const outboxStore = tx.objectStore('outbox');

  const [
    guestProfile,
    guestPlans,
    guestPreview,
    guestLogs,
    guestOutbox,
    existingUserProfile,
    existingUserPlans,
    existingUserPreview,
    existingUserLogs,
    existingUserOutbox,
  ] = await Promise.all([
    profilesStore.get('guest'),
    plansStore.index('by_scope').getAll('guest'),
    previewStore.get('guest'),
    logsStore.index('by_scope').getAll('guest'),
    outboxStore.index('by_scope').getAll('guest'),
    profilesStore.get(targetScope),
    plansStore.index('by_scope').getAll(targetScope),
    previewStore.get(targetScope),
    logsStore.index('by_scope').getAll(targetScope),
    outboxStore.index('by_scope').getAll(targetScope),
  ]);

  const hasProfileData = (p: ProfileRecord | undefined) =>
    Boolean(p?.intake || p?.intakeDraft || p?.activePlanId || p?.programStartDate);

  const hasGuestData =
    hasProfileData(guestProfile) ||
    guestPlans.length > 0 ||
    Boolean(guestPreview) ||
    guestLogs.length > 0 ||
    guestOutbox.some((row) => row.status === 'pending');
  if (!hasGuestData) {
    await metaStore.put({ scope: targetScope, promotion_complete: true });
    await tx.done;
    return { promoted: false };
  }

  const hasUserData =
    hasProfileData(existingUserProfile) ||
    existingUserPlans.length > 0 ||
    Boolean(existingUserPreview) ||
    existingUserLogs.length > 0 ||
    existingUserOutbox.some((row) => row.status === 'pending');

  if (hasUserData && options?.forceOverwrite !== true) {
    await tx.done;
    return { promoted: false, conflict: true };
  }

  if (hasUserData && options?.forceOverwrite === true) {
    await profilesStore.delete(targetScope);
    for (const oldPlan of existingUserPlans) {
      await plansStore.delete([targetScope, oldPlan.id]);
    }
    await previewStore.delete(targetScope);
  }

  if (guestProfile) {
    await profilesStore.put({ ...guestProfile, scope: targetScope });
    await profilesStore.delete('guest');
  }
  for (const plan of guestPlans) {
    await plansStore.put({ ...plan, scope: targetScope });
    await plansStore.delete(['guest', plan.id]);
  }
  if (guestPreview) {
    await previewStore.put({ ...guestPreview, scope: targetScope });
    await previewStore.delete('guest');
  }
  for (const log of guestLogs) {
    await logsStore.put({ ...log, scope: targetScope });
    await logsStore.delete(['guest', log.planId, log.weekNumber, log.exerciseId]);
  }

  await metaStore.put({ scope: targetScope, promotion_complete: true });
  await tx.done;
  markContentMutated('guest');
  markContentMutated(targetScope);
  return { promoted: true };
}

function abortIfActive(tx: Pick<IDBTransaction, 'abort'>): void {
  try {
    tx.abort();
  } catch {
    return;
  }
}

export async function applyGuestMergeTransaction(params: {
  userId: string;
  choice: 'keep_cloud' | 'keep_local';
  source: 'cloud' | 'local_account';
  expectedAccountRevision: WorkspaceRevisionSnapshot;
  expectedGuestRevision: WorkspaceRevisionSnapshot;
  cloudSnapshot?: { profile: CloudProfileRow | null; plans: CloudPlanRow[] };
}): Promise<{ merged: boolean }> {
  const {
    userId,
    choice,
    source,
    expectedAccountRevision,
    expectedGuestRevision,
    cloudSnapshot,
  } = params;

  let validatedCloud: { profile: CloudProfileRow | null; plans: PlanDocument[] } | null = null;
  if (source === 'cloud') {
    if (!cloudSnapshot) {
      throw new CloudRestoreValidationError(
        'Your cloud backup is incomplete. Both your account and device plans were kept.'
      );
    }
    validatedCloud = validateAndNormalizeCloudSnapshot(
      cloudSnapshot.profile,
      cloudSnapshot.plans
    );
    if (validatedCloud.profile === null && validatedCloud.plans.length === 0) {
      throw new CloudRestoreValidationError(
        'Your cloud backup was empty. Both your account and device plans were kept.'
      );
    }
  }

  const targetScope: WorkspaceScope = `users/${userId}`;
  const db = await getWorkspaceDb();
  const tx = db.transaction(WORKSPACE_STATE_STORES, 'readwrite');

  try {
    const profilesStore = tx.objectStore('profiles');
    const plansStore = tx.objectStore('plans');
    const previewStore = tx.objectStore('pending_preview');
    const metaStore = tx.objectStore('meta');
    const logsStore = tx.objectStore('exercise_logs');
    const outboxStore = tx.objectStore('outbox');
    const inFlightStore = tx.objectStore('in_flight_generation');

    const [
      guestProfile,
      guestPlans,
      guestPreview,
      guestLogs,
      guestOutbox,
      guestInFlight,
      guestMeta,
      accountProfile,
      accountPlans,
      accountPreview,
      accountLogs,
      accountOutbox,
      accountInFlight,
      accountMeta,
    ] = await Promise.all([
      profilesStore.get('guest'),
      plansStore.index('by_scope').getAll('guest'),
      previewStore.get('guest'),
      logsStore.index('by_scope').getAll('guest'),
      outboxStore.index('by_scope').getAll('guest'),
      inFlightStore.get('guest'),
      metaStore.get('guest'),
      profilesStore.get(targetScope),
      plansStore.index('by_scope').getAll(targetScope),
      previewStore.get(targetScope),
      logsStore.index('by_scope').getAll(targetScope),
      outboxStore.index('by_scope').getAll(targetScope),
      inFlightStore.get(targetScope),
      metaStore.get(targetScope),
    ]);

    const currentAccountRevision = buildRevisionSnapshot(
      accountProfile,
      accountPlans,
      accountOutbox,
      accountPreview,
      accountLogs,
      accountInFlight,
      accountMeta
    );
    const currentGuestRevision = buildRevisionSnapshot(
      guestProfile,
      guestPlans,
      guestOutbox,
      guestPreview,
      guestLogs,
      guestInFlight,
      guestMeta
    );
    if (
      !revisionsEqual(currentAccountRevision, expectedAccountRevision) ||
      !revisionsEqual(currentGuestRevision, expectedGuestRevision)
    ) {
      throw new CloudRestoreBlockedError(
        'concurrent_local_edit',
        'Your account or device data changed while merging. Merge was canceled so your recent changes were kept.'
      );
    }

    const hasProfileData = (p: ProfileRecord | undefined) =>
      Boolean(p?.intake || p?.intakeDraft || p?.activePlanId || p?.programStartDate);
    const hasGuestData =
      hasProfileData(guestProfile) ||
      guestPlans.length > 0 ||
      Boolean(guestPreview) ||
      guestLogs.length > 0 ||
      guestOutbox.some((row) => row.status === 'pending');
    if (!hasGuestData) {
      await tx.done;
      return { merged: false };
    }

    if (source === 'cloud' && accountOutbox.some((row) => row.status === 'pending')) {
      throw new CloudRestoreBlockedError(
        'pending_local_changes',
        'You have unsaved account changes. Sync or review them before merging; both workspaces were kept.'
      );
    }

    if (source === 'cloud' && validatedCloud) {
      const cloudPlanIds = new Set(validatedCloud.plans.map((p) => p.id));
      if (accountPlans.some((p) => !cloudPlanIds.has(p.id))) {
        throw new Error(
          'Your account has plans on this device that are not in your cloud backup. Sync or review them before merging; both workspaces were kept.'
        );
      }
    }

    if (
      guestPreview &&
      accountPreview &&
      JSON.stringify({ ...guestPreview, scope: targetScope }) !== JSON.stringify(accountPreview)
    ) {
      throw new Error(
        'Both workspaces have an unsaved plan preview. Activate or discard one preview first; both workspaces were kept.'
      );
    }

    const baseProfile: ProfileRecord | undefined =
      source === 'cloud' && validatedCloud?.profile
        ? {
            scope: targetScope,
            schemaVersion: SCHEMA_VERSION,
            syncVersion: validatedCloud.profile.sync_version,
            activePlanId: validatedCloud.profile.active_plan_id,
            intake: (validatedCloud.profile.profile_data?.intake as Intake | undefined),
            intakeDraft: (validatedCloud.profile.profile_data?.intakeDraft as
              | Partial<Intake>
              | undefined),
            programStartDate:
              typeof validatedCloud.profile.profile_data?.programStartDate === 'string'
                ? validatedCloud.profile.profile_data.programStartDate
                : accountProfile?.programStartDate,
            lastSelectedPlanId:
              typeof validatedCloud.profile.profile_data?.lastSelectedPlanId === 'string'
                ? validatedCloud.profile.profile_data.lastSelectedPlanId
                : accountProfile?.lastSelectedPlanId,
            lastSelectedWeek:
              typeof validatedCloud.profile.profile_data?.lastSelectedWeek === 'number'
                ? validatedCloud.profile.profile_data.lastSelectedWeek
                : accountProfile?.lastSelectedWeek,
            lastSelectedDay:
              typeof validatedCloud.profile.profile_data?.lastSelectedDay === 'number'
                ? validatedCloud.profile.profile_data.lastSelectedDay
                : accountProfile?.lastSelectedDay,
            updatedAt: validatedCloud.profile.updated_at,
          }
        : accountProfile;

    const hasUnconfirmedDraft = (p: ProfileRecord | undefined) =>
      Boolean(
        p?.intakeDraft && JSON.stringify(p.intakeDraft) !== JSON.stringify(p.intake ?? null)
      );

    const uniqueDrafts = new Map<string, Partial<Intake>>();
    for (const candidate of [accountProfile, baseProfile, guestProfile]) {
      if (hasUnconfirmedDraft(candidate) && candidate?.intakeDraft) {
        uniqueDrafts.set(JSON.stringify(candidate.intakeDraft), candidate.intakeDraft);
      }
    }
    if (uniqueDrafts.size > 1) {
      throw new Error(
        'Both workspaces have different unfinished setup drafts. Finish or discard one draft first; both workspaces were kept.'
      );
    }
    const uniqueDraft =
      uniqueDrafts.size === 1 ? uniqueDrafts.values().next().value : undefined;
    const baseHadUniqueDraft = Boolean(
      uniqueDraft &&
        hasUnconfirmedDraft(baseProfile) &&
        JSON.stringify(baseProfile?.intakeDraft) === JSON.stringify(uniqueDraft)
    );

    const basePlans: StoredPlanRecord[] =
      source === 'cloud' && validatedCloud
        ? validatedCloud.plans.map((p) => ({ ...p, scope: targetScope }))
        : accountPlans;

    const basePlanIds = new Set(basePlans.map((p) => p.id));
    const netNewGuestPlans = guestPlans.filter((p) => !basePlanIds.has(p.id));
    if (basePlans.length + netNewGuestPlans.length > MAX_PLANS_PER_SCOPE) {
      throw new Error(
        `Merging would exceed the ${MAX_PLANS_PER_SCOPE}-plan limit. Delete an archived plan first; both workspaces were kept.`
      );
    }

    const now = new Date().toISOString();
    const archiveGuestPlans = async (activeId?: string) => {
      for (const guestPlan of netNewGuestPlans) {
        if (guestPlan.id === activeId) continue;
        const archived: StoredPlanRecord = {
          ...guestPlan,
          scope: targetScope,
          status: 'archived',
          syncVersion: 0,
        };
        await plansStore.put(archived);
        await outboxStore.add(planEntry(targetScope, archived, now));
      }
    };

    const saveMergedProfile = async (profile: ProfileRecord) => {
      await profilesStore.put(profile);
      await outboxStore.add(profileEntry(targetScope, profile, now));
    };

    if (source === 'cloud') {
      await profilesStore.delete(targetScope);
      for (const oldPlan of accountPlans) {
        await plansStore.delete([targetScope, oldPlan.id]);
      }
      if (baseProfile) {
        await profilesStore.put(
          uniqueDraft ? { ...baseProfile, intakeDraft: uniqueDraft } : baseProfile
        );
      }
      for (const cp of basePlans) {
        await plansStore.put(cp);
      }
    }

    for (const log of guestLogs) {
      await logsStore.put({ ...log, scope: targetScope });
    }

    if (guestPreview && !accountPreview) {
      await previewStore.put({ ...guestPreview, scope: targetScope });
    }

    const preservedDraft =
      uniqueDraft ?? baseProfile?.intakeDraft ?? guestProfile?.intakeDraft;

    if (choice === 'keep_cloud') {
      await archiveGuestPlans();
      if (!baseProfile && guestProfile) {
        const nextProfile: ProfileRecord = {
          ...guestProfile,
          scope: targetScope,
          syncVersion: 0,
          updatedAt: now,
        };
        await saveMergedProfile(nextProfile);
      } else if (baseProfile && uniqueDraft && !baseHadUniqueDraft) {
        const nextProfile: ProfileRecord = {
          ...baseProfile,
          intakeDraft: uniqueDraft,
          updatedAt: now,
        };
        await saveMergedProfile(nextProfile);
      }
    } else {
      const preferredGuest =
        guestPlans.find((p) => p.status === 'active') ?? guestPlans[0] ?? null;

      if (preferredGuest) {
        for (const bp of basePlans) {
          if (bp.status === 'active' && bp.id !== preferredGuest.id) {
            await plansStore.put({ ...bp, status: 'archived', updatedAt: now });
          }
        }

        const existingSame = basePlans.find((p) => p.id === preferredGuest.id);
        const activeDoc: StoredPlanRecord = {
          ...preferredGuest,
          scope: targetScope,
          status: 'active',
          syncVersion: existingSame?.syncVersion ?? 0,
          updatedAt: now,
        };
        await plansStore.put(activeDoc);

        await archiveGuestPlans(preferredGuest.id);

        const nextProfile: ProfileRecord = {
          scope: targetScope,
          schemaVersion: SCHEMA_VERSION,
          syncVersion: baseProfile?.syncVersion ?? 0,
          activePlanId: activeDoc.id,
          intake: guestProfile?.intake ?? baseProfile?.intake ?? activeDoc.intake,
          intakeDraft: preservedDraft ?? activeDoc.intake,
          programStartDate: baseProfile?.programStartDate ?? guestProfile?.programStartDate,
          lastSelectedPlanId: activeDoc.id,
          lastSelectedWeek: 1,
          lastSelectedDay: 1,
          updatedAt: now,
        };
        await profilesStore.put(nextProfile);
        await outboxStore.add(activationEntry(targetScope, nextProfile, activeDoc, [], now));
      } else if (guestProfile) {
        const nextProfile: ProfileRecord = {
          ...(baseProfile ?? {
            scope: targetScope,
            schemaVersion: SCHEMA_VERSION,
            syncVersion: 0,
            activePlanId: null,
            updatedAt: now,
          }),
          intake: guestProfile.intake ?? baseProfile?.intake,
          intakeDraft: preservedDraft,
          updatedAt: now,
        };
        await saveMergedProfile(nextProfile);
      }
    }

    await profilesStore.delete('guest');
    for (const gp of guestPlans) {
      await plansStore.delete(['guest', gp.id]);
    }
    await previewStore.delete('guest');
    for (const log of guestLogs) {
      await logsStore.delete(['guest', log.planId, log.weekNumber, log.exerciseId]);
    }
    for (const row of guestOutbox) {
      if (row.id !== undefined) {
        await outboxStore.delete(row.id);
      }
    }

    await metaStore.put({ scope: targetScope, promotion_complete: true });
    await tx.done;
    markContentMutated('guest');
    markContentMutated(targetScope);
    return { merged: true };
  } catch (err) {
    abortIfActive(tx);
    await tx.done.catch(() => undefined);
    throw err;
  }
}

export async function hasWorkspaceData(scope: WorkspaceScope): Promise<boolean> {
  const db = await getWorkspaceDb();
  const tx = db.transaction(
    ['profiles', 'plans', 'pending_preview', 'exercise_logs', 'outbox'],
    'readonly'
  );
  const [profile, plans, preview, logs, outboxRows] = await Promise.all([
    tx.objectStore('profiles').get(scope),
    tx.objectStore('plans').index('by_scope').getAll(scope),
    tx.objectStore('pending_preview').get(scope),
    tx.objectStore('exercise_logs').index('by_scope').getAll(scope),
    tx.objectStore('outbox').index('by_scope').getAll(scope),
  ]);
  await tx.done;
  return Boolean(
    profile?.intake ||
      profile?.intakeDraft ||
      profile?.activePlanId ||
      profile?.programStartDate ||
      plans.length > 0 ||
      preview ||
      logs.length > 0 ||
      outboxRows.some((row) => row.status === 'pending')
  );
}

export interface CloudProfileRow {
  user_id?: string;
  active_plan_id: string | null;
  sync_version: number;
  profile_data: Record<string, unknown>;
  updated_at: string;
}

export interface CloudPlanRow {
  id: string;
  origin: PlanOrigin;
  status: 'active' | 'archived';
  sync_version: number;
  schema_version: number;
  plan_data: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export class CloudRestoreValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudRestoreValidationError';
  }
}

type CloudRestoreBlockedReason =
  | 'empty_cloud_snapshot'
  | 'pending_local_changes'
  | 'local_cloud_conflict'
  | 'concurrent_local_edit'
  | 'operation_canceled';

export class CloudRestoreBlockedError extends Error {
  readonly reason: CloudRestoreBlockedReason;

  constructor(reason: CloudRestoreBlockedReason, message: string) {
    super(message);
    this.name = 'CloudRestoreBlockedError';
    this.reason = reason;
  }
}

export interface WorkspaceRevisionSnapshot {
  profileFingerprint: string | null;
  planFingerprints: string[];
  pendingOutboxIds: number[];
  deadLetterOutboxIds: number[];
  outboxEntryFingerprints: string[];
  previewFingerprint: string | null;
  exerciseLogFingerprints: string[];
  inFlightFingerprint: string | null;
  metaFingerprint: string | null;
}

export interface AccountWorkspaceState {
  profile: ProfileRecord | undefined;
  plans: StoredPlanRecord[];
  outboxRows: OutboxEntry[];
  preview: PendingPreviewRecord | undefined;
  exerciseLogs: ExerciseLogRecord[];
  inFlight: InFlightGenerationRecord | undefined;
  meta: { scope: WorkspaceScope; promotion_complete: boolean; restTimer?: PersistedRestTimerRecord } | undefined;
  revision: WorkspaceRevisionSnapshot;
}

export type AutoCloudRestoreDecision =
  | 'restore_empty_local'
  | 'keep_local_no_cloud'
  | 'keep_local_pending_outbox'
  | 'keep_local_equivalent'
  | 'conflict_differs';

interface RestoreCloudWorkspaceOptions {
  confirmDestructiveOverwrite?: boolean;
  expectedRevision?: WorkspaceRevisionSnapshot;
  isCanceled?: () => boolean;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      out[k] = canonicalizeJsonValue(v);
    }
    return out;
  }
  return value;
}

function fingerprintOutboxEntry(row: OutboxEntry): string {
  return JSON.stringify({
    id: row.id ?? null,
    scope: row.scope,
    opType: row.opType,
    status: row.status,
    payload: canonicalizeJsonValue(row.payload),
  });
}

function buildRevisionSnapshot(
  profile: ProfileRecord | undefined,
  plans: StoredPlanRecord[],
  outboxRows: OutboxEntry[],
  preview?: PendingPreviewRecord | undefined,
  exerciseLogs: ExerciseLogRecord[] = [],
  inFlight?: InFlightGenerationRecord | undefined,
  meta?: { scope: WorkspaceScope; promotion_complete: boolean; restTimer?: PersistedRestTimerRecord } | undefined
): WorkspaceRevisionSnapshot {
  return {
    profileFingerprint: profile ? JSON.stringify(profile) : null,
    planFingerprints: plans.map((p) => JSON.stringify(p)).sort(),
    pendingOutboxIds: outboxRows
      .filter((r) => r.status === 'pending' && r.id !== undefined)
      .map((r) => r.id as number)
      .sort((a, b) => a - b),
    deadLetterOutboxIds: outboxRows
      .filter((r) => r.status === 'dead_letter' && r.id !== undefined)
      .map((r) => r.id as number)
      .sort((a, b) => a - b),
    outboxEntryFingerprints: outboxRows.map(fingerprintOutboxEntry).sort(),
    previewFingerprint: preview ? JSON.stringify(preview) : null,
    exerciseLogFingerprints: exerciseLogs.map((l) => JSON.stringify(l)).sort(),
    inFlightFingerprint: inFlight ? JSON.stringify(inFlight) : null,
    metaFingerprint: meta ? JSON.stringify(meta) : null,
  };
}

function arraysEqual(a: Array<string | number>, b: Array<string | number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function revisionsEqual(a: WorkspaceRevisionSnapshot, b: WorkspaceRevisionSnapshot): boolean {
  return (
    a.profileFingerprint === b.profileFingerprint &&
    a.previewFingerprint === b.previewFingerprint &&
    a.inFlightFingerprint === b.inFlightFingerprint &&
    a.metaFingerprint === b.metaFingerprint &&
    arraysEqual(a.planFingerprints, b.planFingerprints) &&
    arraysEqual(a.pendingOutboxIds, b.pendingOutboxIds) &&
    arraysEqual(a.deadLetterOutboxIds, b.deadLetterOutboxIds) &&
    arraysEqual(a.outboxEntryFingerprints, b.outboxEntryFingerprints) &&
    arraysEqual(a.exerciseLogFingerprints, b.exerciseLogFingerprints)
  );
}

function canonicalizeIntake(intake: Partial<Intake> | undefined): string {
  if (!intake) return 'null';
  const sortedEquipment = Array.isArray(intake.equipment)
    ? [...intake.equipment].sort()
    : undefined;
  return JSON.stringify({
    biologicalSex: intake.biologicalSex ?? null,
    heightCm: intake.heightCm ?? null,
    weightKg: intake.weightKg ?? null,
    displayUnits: intake.displayUnits ?? null,
    primaryGoal: intake.primaryGoal ?? null,
    experienceLevel: intake.experienceLevel ?? null,
    liftingStyle: intake.liftingStyle ?? null,
    trainingDaysPerWeek: intake.trainingDaysPerWeek ?? null,
    sessionLengthMinutes: intake.sessionLengthMinutes ?? null,
    equipment: sortedEquipment ?? null,
    injuries: intake.injuries?.trim() ? intake.injuries.trim() : null,
  });
}

function canonicalizePlanContent(plan: PlanDocument): string {
  return JSON.stringify({
    id: plan.id,
    schemaVersion: plan.schemaVersion,
    origin: plan.origin,
    status: plan.status,
    programName: plan.programName,
    intake: canonicalizeIntake(plan.intake),
    weeks: plan.weeks,
  });
}

export function hasMeaningfulLocalData(state: AccountWorkspaceState): boolean {
  return Boolean(
    state.profile?.intake ||
      state.profile?.intakeDraft ||
      state.profile?.activePlanId ||
      state.profile?.programStartDate ||
      state.profile?.lastSelectedPlanId ||
      state.profile?.lastSelectedWeek !== undefined ||
      state.profile?.lastSelectedDay !== undefined ||
      state.plans.length > 0 ||
      state.preview ||
      state.exerciseLogs.length > 0 ||
      state.inFlight ||
      state.outboxRows.some((r) => r.status === 'pending' || r.status === 'dead_letter') ||
      state.meta?.restTimer
  );
}

function areLocalAndCloudEquivalent(
  localState: AccountWorkspaceState,
  cloudProfile: CloudProfileRow | null,
  cloudPlans: PlanDocument[]
): boolean {
  if (localState.outboxRows.some((r) => r.status === 'pending' || r.status === 'dead_letter')) {
    return false;
  }

  if (!cloudProfile) {
    return !hasMeaningfulLocalData(localState);
  }

  const localProfile = localState.profile;
  if (!localProfile) {
    return false;
  }

  const pdata = cloudProfile.profile_data ?? {};
  const cloudIntake = pdata.intake as Intake | undefined;
  const cloudDraft = pdata.intakeDraft as Partial<Intake> | undefined;
  const cloudStartDate =
    typeof pdata.programStartDate === 'string' && pdata.programStartDate.trim()
      ? pdata.programStartDate.trim()
      : undefined;
  const localStartDate =
    typeof localProfile.programStartDate === 'string' && localProfile.programStartDate.trim()
      ? localProfile.programStartDate.trim()
      : undefined;

  if ((localProfile.activePlanId ?? null) !== (cloudProfile.active_plan_id ?? null)) {
    return false;
  }
  if (canonicalizeIntake(localProfile.intake) !== canonicalizeIntake(cloudIntake)) {
    return false;
  }
  if (localProfile.intakeDraft) {
    const cloudRefDraft = cloudDraft ?? cloudIntake;
    if (!cloudRefDraft || canonicalizeIntake(localProfile.intakeDraft) !== canonicalizeIntake(cloudRefDraft)) {
      return false;
    }
  } else if (cloudDraft) {
    return false;
  }
  if (localStartDate !== cloudStartDate) {
    return false;
  }

  if (localState.plans.length !== cloudPlans.length) return false;
  const cloudById = new Map(cloudPlans.map((p) => [p.id, p]));
  for (const localPlan of localState.plans) {
    const cloudPlan = cloudById.get(localPlan.id);
    if (!cloudPlan) return false;
    if (canonicalizePlanContent(localPlan) !== canonicalizePlanContent(cloudPlan)) {
      return false;
    }
  }

  const localPlanIds = new Set(localState.plans.map((p) => p.id));
  for (const log of localState.exerciseLogs) {
    if (localPlanIds.has(log.planId) && !cloudById.has(log.planId)) {
      return false;
    }
  }

  return true;
}

function areLocalPlansCompatibleWithCloud(
  localState: AccountWorkspaceState,
  cloudPlans: PlanDocument[]
): boolean {
  const mutatedIds = new Set<string>();
  let hasActivation = false;
  for (const row of localState.outboxRows) {
    if (row.status !== 'pending') continue;
    if (row.opType === 'activate_plan') hasActivation = true;
    if (row.opType !== 'upsert_profile' && typeof row.payload.planId === 'string') {
      mutatedIds.add(row.payload.planId);
    }
  }
  const localById = new Map(localState.plans.map((p) => [p.id, p]));
  const cloudById = new Map(cloudPlans.map((p) => [p.id, p]));
  for (const cp of cloudPlans) {
    if (mutatedIds.has(cp.id)) continue;
    const lp = localById.get(cp.id);
    if (!lp) return false;
    const adjusted =
      hasActivation && cp.status === 'active' && lp.status === 'archived'
        ? { ...lp, status: 'active' as const }
        : lp;
    if (canonicalizePlanContent(adjusted) !== canonicalizePlanContent(cp)) {
      return false;
    }
  }
  for (const lp of localState.plans) {
    if (!mutatedIds.has(lp.id) && !cloudById.has(lp.id)) {
      return false;
    }
  }
  return true;
}

export function decideAutoCloudRestore(
  localState: AccountWorkspaceState,
  cloudProfile: CloudProfileRow | null,
  cloudPlans: CloudPlanRow[],
  options?: { knownConflict?: boolean; requireCloudComparison?: boolean }
): AutoCloudRestoreDecision {
  const { profile: validProfile, plans: validPlans } = validateAndNormalizeCloudSnapshot(
    cloudProfile,
    cloudPlans
  );
  if (validProfile === null && validPlans.length === 0) {
    return options?.knownConflict ? 'conflict_differs' : 'keep_local_no_cloud';
  }
  const hasPending = localState.outboxRows.some((r) => r.status === 'pending');
  const hasDeadLetter = localState.outboxRows.some((r) => r.status === 'dead_letter');
  if ((hasPending || hasDeadLetter) && !options?.knownConflict && !options?.requireCloudComparison) {
    return 'keep_local_pending_outbox';
  }
  if (!hasMeaningfulLocalData(localState)) {
    return 'restore_empty_local';
  }
  if (areLocalAndCloudEquivalent(localState, validProfile, validPlans)) {
    return 'keep_local_equivalent';
  }
  if (options?.knownConflict) {
    return 'conflict_differs';
  }
  if (hasPending && areLocalPlansCompatibleWithCloud(localState, validPlans)) {
    return 'keep_local_pending_outbox';
  }
  if (
    !hasPending &&
    hasDeadLetter &&
    areLocalAndCloudEquivalent({ ...localState, outboxRows: [] }, validProfile, validPlans)
  ) {
    return 'keep_local_pending_outbox';
  }
  return 'conflict_differs';
}

export function fingerprintCloudSnapshot(
  cloudProfile: CloudProfileRow | null,
  cloudPlans: CloudPlanRow[]
): string {
  const normalized = validateAndNormalizeCloudSnapshot(cloudProfile, cloudPlans);
  const sortedPlans = [...normalized.plans].sort((a, b) => a.id.localeCompare(b.id));
  return JSON.stringify({ profile: normalized.profile, plans: sortedPlans });
}

const WORKSPACE_STATE_STORES = [
  'profiles',
  'plans',
  'outbox',
  'pending_preview',
  'exercise_logs',
  'in_flight_generation',
  'meta',
] as const;

export async function captureAccountWorkspaceState(
  scope: WorkspaceScope
): Promise<AccountWorkspaceState> {
  const db = await getWorkspaceDb();
  const tx = db.transaction(WORKSPACE_STATE_STORES, 'readonly');
  const txDone = tx.done;
  txDone.catch(() => undefined);
  try {
    const [profile, plans, outboxRows, preview, exerciseLogs, inFlight, meta] = await Promise.all([
      tx.objectStore('profiles').get(scope),
      tx.objectStore('plans').index('by_scope').getAll(scope),
      tx.objectStore('outbox').index('by_scope').getAll(scope),
      tx.objectStore('pending_preview').get(scope),
      tx.objectStore('exercise_logs').index('by_scope').getAll(scope),
      tx.objectStore('in_flight_generation').get(scope),
      tx.objectStore('meta').get(scope),
    ]);
    await txDone;
    return {
      profile,
      plans,
      outboxRows,
      preview,
      exerciseLogs,
      inFlight,
      meta,
      revision: buildRevisionSnapshot(
        profile,
        plans,
        outboxRows,
        preview,
        exerciseLogs,
        inFlight,
        meta
      ),
    };
  } catch (err) {
    await txDone.catch(() => undefined);
    throw err;
  }
}

export async function captureWorkspaceRevision(
  scope: WorkspaceScope
): Promise<WorkspaceRevisionSnapshot> {
  const state = await captureAccountWorkspaceState(scope);
  return state.revision;
}

export function validateAndNormalizeCloudSnapshot(
  cloudProfile: CloudProfileRow | null,
  cloudPlans: CloudPlanRow[]
): { profile: CloudProfileRow | null; plans: PlanDocument[] } {
  if (!Array.isArray(cloudPlans)) {
    throw new CloudRestoreValidationError(
      'Your cloud backup is incomplete. Your local plans were kept.'
    );
  }
  if (cloudPlans.length > MAX_PLANS_PER_SCOPE) {
    throw new CloudRestoreValidationError(
      `Your cloud backup contains more than ${MAX_PLANS_PER_SCOPE} plans. Your local plans were kept.`
    );
  }

  if (cloudProfile !== null) {
    if (
      typeof cloudProfile !== 'object' ||
      !Number.isInteger(cloudProfile.sync_version) ||
      cloudProfile.sync_version < 0 ||
      typeof cloudProfile.updated_at !== 'string' ||
      !cloudProfile.updated_at ||
      !(
        cloudProfile.active_plan_id === null ||
        (typeof cloudProfile.active_plan_id === 'string' &&
          cloudProfile.active_plan_id.length > 0)
      ) ||
      !cloudProfile.profile_data ||
      typeof cloudProfile.profile_data !== 'object' ||
      Array.isArray(cloudProfile.profile_data)
    ) {
      throw new CloudRestoreValidationError(
        'Your cloud backup profile is incomplete. Your local plans were kept.'
      );
    }
    if (cloudProfile.profile_data.intake !== undefined) {
      const intakeCheck = IntakeSchema.safeParse(cloudProfile.profile_data.intake);
      if (!intakeCheck.success) {
        throw new CloudRestoreValidationError(
          'Your cloud backup profile contains invalid settings. Your local plans were kept.'
        );
      }
    }
    if (cloudProfile.profile_data.intakeDraft !== undefined) {
      const draftCheck = CloudIntakeDraftSchema.safeParse(cloudProfile.profile_data.intakeDraft);
      if (!draftCheck.success) {
        throw new CloudRestoreValidationError(
          'Your cloud backup profile contains an invalid draft. Your local plans were kept.'
        );
      }
    }
    if (cloudProfile.profile_data.programStartDate !== undefined) {
      const dateCheck = CloudDateOnlySchema.safeParse(
        cloudProfile.profile_data.programStartDate
      );
      if (!dateCheck.success) {
        throw new CloudRestoreValidationError(
          'Your cloud backup profile contains an invalid start date. Your local plans were kept.'
        );
      }
    }
  }

  const seenIds = new Set<string>();
  const validatedPlans: PlanDocument[] = [];
  for (const row of cloudPlans) {
    if (
      !row ||
      typeof row !== 'object' ||
      typeof row.id !== 'string' ||
      !row.id ||
      !row.plan_data ||
      typeof row.plan_data !== 'object' ||
      Array.isArray(row.plan_data)
    ) {
      throw new CloudRestoreValidationError(
        'Your cloud backup contains an incomplete plan. Your local plans were kept.'
      );
    }
    if (seenIds.has(row.id)) {
      throw new CloudRestoreValidationError(
        'Your cloud backup contains duplicate plans. Your local plans were kept.'
      );
    }
    seenIds.add(row.id);

    const pdata = row.plan_data;
    const candidate = {
      ...pdata,
      id: row.id,
      origin: row.origin,
      status: row.status,
      syncVersion: row.sync_version,
      schemaVersion: row.schema_version,
      createdAt: typeof pdata.createdAt === 'string' ? pdata.createdAt : row.created_at,
      updatedAt: typeof pdata.updatedAt === 'string' ? pdata.updatedAt : row.updated_at,
    };
    const parsed = PlanDocumentSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new CloudRestoreValidationError(
        'A cloud plan did not pass four-week validation. Your local plans were kept.'
      );
    }
    validatedPlans.push(parsed.data);
  }

  if (cloudProfile === null && validatedPlans.length > 0) {
    throw new CloudRestoreValidationError(
      'Your cloud backup is missing profile details. Your local plans were kept.'
    );
  }

  const activePlans = validatedPlans.filter((p) => p.status === 'active');
  if (activePlans.length > 1) {
    throw new CloudRestoreValidationError(
      'Your cloud backup lists more than one active plan. Your local plans were kept.'
    );
  }

  if (cloudProfile?.active_plan_id) {
    const matched = validatedPlans.find((p) => p.id === cloudProfile.active_plan_id);
    if (!matched) {
      throw new CloudRestoreValidationError(
        'Your cloud backup refers to an active plan that is missing. Your local plans were kept.'
      );
    }
    if (matched.status !== 'active') {
      throw new CloudRestoreValidationError(
        'Your cloud backup active plan is not marked active. Your local plans were kept.'
      );
    }
  } else if (cloudProfile && activePlans.length > 0) {
    throw new CloudRestoreValidationError(
      'Your cloud backup is missing its active plan selection. Your local plans were kept.'
    );
  }

  return { profile: cloudProfile, plans: validatedPlans };
}

export async function restoreCloudWorkspace(
  userId: string,
  cloudProfile: CloudProfileRow | null,
  cloudPlans: CloudPlanRow[],
  options?: RestoreCloudWorkspaceOptions
): Promise<void> {
  const assertActive = () => {
    if (options?.isCanceled?.()) {
      throw new CloudRestoreBlockedError(
        'operation_canceled',
        'Restore was canceled because your account changed.'
      );
    }
  };

  assertActive();
  const { profile: validProfile, plans: validPlans } = validateAndNormalizeCloudSnapshot(
    cloudProfile,
    cloudPlans
  );

  const scope: WorkspaceScope = `users/${userId}`;
  const db = await getWorkspaceDb();
  assertActive();
  const tx = db.transaction(WORKSPACE_STATE_STORES, 'readwrite');
  const txDone = tx.done;
  txDone.catch(() => undefined);

  try {
    const profilesStore = tx.objectStore('profiles');
    const plansStore = tx.objectStore('plans');
    const outboxStore = tx.objectStore('outbox');
    const metaStore = tx.objectStore('meta');
    const previewStore = tx.objectStore('pending_preview');

    const [
      existingProfile,
      existingPlans,
      outboxRows,
      existingPreview,
      existingLogs,
      existingInFlight,
      existingMeta,
    ] = await Promise.all([
      profilesStore.get(scope),
      plansStore.index('by_scope').getAll(scope),
      outboxStore.index('by_scope').getAll(scope),
      previewStore.get(scope),
      tx.objectStore('exercise_logs').index('by_scope').getAll(scope),
      tx.objectStore('in_flight_generation').get(scope),
      metaStore.get(scope),
    ]);
    assertActive();

    const currentRevision = buildRevisionSnapshot(
      existingProfile,
      existingPlans,
      outboxRows,
      existingPreview,
      existingLogs,
      existingInFlight,
      existingMeta
    );
    if (options?.expectedRevision && !revisionsEqual(currentRevision, options.expectedRevision)) {
      throw new CloudRestoreBlockedError(
        'concurrent_local_edit',
        'Your local data changed while checking the cloud backup. Restore was canceled so your recent changes were kept.'
      );
    }

    const pendingOutboxRows = outboxRows.filter((row) => row.status === 'pending');
    const hasExistingLocalData = Boolean(existingProfile || existingPlans.length > 0);
    const isEmptyCloudSnapshot = validProfile === null && validPlans.length === 0;

    if (
      isEmptyCloudSnapshot &&
      (hasExistingLocalData || pendingOutboxRows.length > 0) &&
      options?.confirmDestructiveOverwrite !== true
    ) {
      throw new CloudRestoreBlockedError(
        'empty_cloud_snapshot',
        'Your cloud backup is empty. Confirm to replace your local plans and settings (workout logs will be kept).'
      );
    }

    if (pendingOutboxRows.length > 0 && options?.confirmDestructiveOverwrite !== true) {
      throw new CloudRestoreBlockedError(
        'pending_local_changes',
        'You have unsaved local changes. Confirm to replace them with your cloud backup (workout logs will be kept).'
      );
    }

    if (options?.confirmDestructiveOverwrite !== true) {
      const decision = decideAutoCloudRestore(
        {
          profile: existingProfile,
          plans: existingPlans,
          outboxRows,
          preview: existingPreview,
          exerciseLogs: existingLogs,
          inFlight: existingInFlight,
          meta: existingMeta,
          revision: currentRevision,
        },
        cloudProfile,
        cloudPlans
      );
      if (decision === 'conflict_differs' || decision === 'keep_local_pending_outbox') {
        throw new CloudRestoreBlockedError(
          'local_cloud_conflict',
          'This device and your cloud backup have different workout data. Confirm to replace your local plans and settings (workout logs will be kept).'
        );
      }
      if (decision === 'keep_local_equivalent') {
        // Local data is already equivalent to cloud (e.g., local intakeDraft matches cloud intake).
        // Preserve existing profile, plans, and restTimer without destructive deletion.
        await metaStore.put({
          scope,
          promotion_complete: true,
          ...(existingMeta?.restTimer ? { restTimer: existingMeta.restTimer } : {}),
        });
        assertActive();
        await txDone;
        return;
      }
    }

    assertActive();
    await profilesStore.delete(scope);
    assertActive();

    for (const oldPlan of existingPlans) {
      await plansStore.delete([scope, oldPlan.id]);
      assertActive();
    }

    for (const row of pendingOutboxRows) {
      if (row.id !== undefined) {
        await outboxStore.delete(row.id);
        assertActive();
      }
    }

    if (validProfile) {
      const pdata = validProfile.profile_data ?? {};
      const nextProfile: ProfileRecord = {
        scope,
        schemaVersion: SCHEMA_VERSION,
        syncVersion: validProfile.sync_version,
        activePlanId: validProfile.active_plan_id,
        intake: pdata.intake as Intake | undefined,
        intakeDraft: pdata.intakeDraft as Partial<Intake> | undefined,
        programStartDate:
          typeof pdata.programStartDate === 'string'
            ? pdata.programStartDate
            : existingProfile?.programStartDate,
        lastSelectedPlanId:
          typeof pdata.lastSelectedPlanId === 'string'
            ? pdata.lastSelectedPlanId
            : existingProfile?.lastSelectedPlanId,
        lastSelectedWeek:
          typeof pdata.lastSelectedWeek === 'number'
            ? pdata.lastSelectedWeek
            : existingProfile?.lastSelectedWeek,
        lastSelectedDay:
          typeof pdata.lastSelectedDay === 'number'
            ? pdata.lastSelectedDay
            : existingProfile?.lastSelectedDay,
        updatedAt: validProfile.updated_at,
      };
      await profilesStore.put(nextProfile);
      assertActive();
    }

    for (const plan of validPlans) {
      await plansStore.put({ ...plan, scope });
      assertActive();
    }

    await metaStore.put({
      scope,
      promotion_complete: true,
      ...(existingMeta?.restTimer ? { restTimer: existingMeta.restTimer } : {}),
    });
    assertActive();
    await txDone;
    markContentMutated(scope);
  } catch (err) {
    abortIfActive(tx);
    await txDone.catch(() => undefined);
    throw err;
  }
}

export async function updateSyncedVersions(
  scope: WorkspaceScope,
  updates: {
    profileSyncVersion?: number;
    planId?: string;
    planSyncVersion?: number;
  }
): Promise<void> {
  const db = await getWorkspaceDb();
  const tx = db.transaction(['profiles', 'plans'], 'readwrite');
  if (typeof updates.profileSyncVersion === 'number') {
    const profile = await tx.objectStore('profiles').get(scope);
    if (profile) {
      await tx.objectStore('profiles').put({
        ...profile,
        syncVersion: updates.profileSyncVersion,
      });
    }
  }
  if (updates.planId && typeof updates.planSyncVersion === 'number') {
    const plan = await tx.objectStore('plans').get([scope, updates.planId]);
    if (plan) {
      await tx.objectStore('plans').put({
        ...plan,
        syncVersion: updates.planSyncVersion,
      });
    }
  }
  await tx.done;
  markDataMutated(scope);
}
