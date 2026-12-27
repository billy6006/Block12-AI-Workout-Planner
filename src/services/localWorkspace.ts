import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  BlueprintSchema,
  IntakeSchema,
  validateBlueprintInvariants,
  SCHEMA_VERSION,
  type Blueprint,
  type DisplayUnits,
  type Intake,
} from '@block12/plan-schema';
import { PlanDocumentSchema, type PlanDocument, type PlanOrigin } from '../plans/planDocument.ts';

export const DB_NAME = 'block12_workspace';
export const DB_VERSION = 2;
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

export interface InFlightGenerationRecord {
  scope: WorkspaceScope;
  idempotencyKey: string;
  requestId: string;
  intake: Intake;
  createdAt: string;
  expiresAt: string;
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

export interface MetaRecord {
  scope: WorkspaceScope;
  promotion_complete: boolean;
  restTimer?: PersistedRestTimerRecord;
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

interface Block12DBSchema extends DBSchema {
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

function getWorkspaceDb(): Promise<IDBPDatabase<Block12DBSchema>> {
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
}

export async function saveIntakeDraft(
  scope: WorkspaceScope,
  intakeDraft: Partial<Intake>
): Promise<ProfileRecord> {
  const db = await getWorkspaceDb();
  const existing = await db.get('profiles', scope);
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
  await db.put('profiles', next);
  return next;
}

export async function saveConfirmedIntake(
  scope: WorkspaceScope,
  intake: Intake
): Promise<ProfileRecord> {
  const db = await getWorkspaceDb();
  const existing = await db.get('profiles', scope);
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
  await db.put('profiles', next);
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
  return { plan: storedPlan, prunedPlanIds };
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
}

export async function clearPendingPreview(scope: WorkspaceScope): Promise<void> {
  const db = await getWorkspaceDb();
  await db.delete('pending_preview', scope);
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

export async function enqueueOutbox(
  entry: Omit<OutboxEntry, 'id'>
): Promise<number> {
  const db = await getWorkspaceDb();
  return db.add('outbox', entry);
}

export async function listOutbox(scope: WorkspaceScope): Promise<OutboxEntry[]> {
  const db = await getWorkspaceDb();
  return db.getAllFromIndex('outbox', 'by_scope', scope);
}

export async function updateOutboxEntry(entry: OutboxEntry): Promise<void> {
  const db = await getWorkspaceDb();
  await db.put('outbox', entry);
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

  try {
    if (typeof localStorage !== 'undefined') {
      const prefix = `block12:rest_timer:${scope}:`;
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
    }
  } catch {
    // Ignore storage access errors in restricted environments
  }
}

export async function getRestTimerState(
  scope: WorkspaceScope
): Promise<PersistedRestTimerRecord | undefined> {
  const db = await getWorkspaceDb();
  const meta = await db.get('meta', scope);
  return meta?.restTimer;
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
      });
    }
  } else {
    await store.put({
      scope,
      promotion_complete: existing?.promotion_complete ?? false,
      restTimer: timer,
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
  // Prevent a second unhandled rejection when a store request fails and aborts tx.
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
  const profile = await getProfile(scope);
  const db = await getWorkspaceDb();
  // Backups include every stored record, even those the app cannot display.
  const plans = await db.getAllFromIndex('plans', 'by_scope', scope);
  const exerciseLogs = await db.getAllFromIndex('exercise_logs', 'by_scope', scope);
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
  return { promoted: true };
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
  const tx = db.transaction(
    ['profiles', 'plans', 'pending_preview', 'meta', 'exercise_logs', 'outbox'],
    'readwrite'
  );

  try {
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
      accountProfile,
      accountPlans,
      accountPreview,
      accountOutbox,
    ] = await Promise.all([
      profilesStore.get('guest'),
      plansStore.index('by_scope').getAll('guest'),
      previewStore.get('guest'),
      logsStore.index('by_scope').getAll('guest'),
      outboxStore.index('by_scope').getAll('guest'),
      profilesStore.get(targetScope),
      plansStore.index('by_scope').getAll(targetScope),
      previewStore.get(targetScope),
      outboxStore.index('by_scope').getAll(targetScope),
    ]);

    const currentAccountRevision = buildRevisionSnapshot(
      accountProfile,
      accountPlans,
      accountOutbox,
      accountPreview
    );
    const currentGuestRevision = buildRevisionSnapshot(
      guestProfile,
      guestPlans,
      guestOutbox,
      guestPreview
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

    // Check unconfirmed drafts across local account, cloud base profile, and guest.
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
    const enqueueInTx = async (
      opType: OutboxEntry['opType'],
      payload: Record<string, unknown>
    ) => {
      await outboxStore.add({
        scope: targetScope,
        opType,
        payload,
        status: 'pending',
        attempts: 0,
        nextRetryAt: null,
        createdAt: now,
      });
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
      for (const gp of netNewGuestPlans) {
        const archived: StoredPlanRecord = {
          ...gp,
          scope: targetScope,
          status: 'archived',
          syncVersion: 0,
        };
        await plansStore.put(archived);
        await enqueueInTx('upsert_plan', {
          planId: archived.id,
          origin: archived.origin,
          status: archived.status,
          schemaVersion: archived.schemaVersion,
          planData: archived,
        });
      }
      if (!baseProfile && guestProfile) {
        const nextProfile: ProfileRecord = {
          ...guestProfile,
          scope: targetScope,
          syncVersion: 0,
          updatedAt: now,
        };
        await profilesStore.put(nextProfile);
        await enqueueInTx('upsert_profile', {
          activePlanId: nextProfile.activePlanId,
          profileData: {
            schemaVersion: nextProfile.schemaVersion,
            intake: nextProfile.intake,
            intakeDraft: nextProfile.intakeDraft,
            programStartDate: nextProfile.programStartDate,
          },
        });
      } else if (baseProfile && uniqueDraft && !baseHadUniqueDraft) {
        const nextProfile: ProfileRecord = {
          ...baseProfile,
          intakeDraft: uniqueDraft,
          updatedAt: now,
        };
        await profilesStore.put(nextProfile);
        await enqueueInTx('upsert_profile', {
          activePlanId: nextProfile.activePlanId,
          profileData: {
            schemaVersion: nextProfile.schemaVersion,
            intake: nextProfile.intake,
            intakeDraft: nextProfile.intakeDraft,
            programStartDate: nextProfile.programStartDate,
          },
        });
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

        for (const gp of netNewGuestPlans) {
          if (gp.id === preferredGuest.id) continue;
          const archived: StoredPlanRecord = {
            ...gp,
            scope: targetScope,
            status: 'archived',
            syncVersion: 0,
          };
          await plansStore.put(archived);
          await enqueueInTx('upsert_plan', {
            planId: archived.id,
            origin: archived.origin,
            status: archived.status,
            schemaVersion: archived.schemaVersion,
            planData: archived,
          });
        }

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
        await enqueueInTx('activate_plan', {
          planId: activeDoc.id,
          origin: activeDoc.origin,
          schemaVersion: activeDoc.schemaVersion,
          planData: activeDoc,
          profileData: {
            schemaVersion: nextProfile.schemaVersion,
            intake: nextProfile.intake,
            intakeDraft: nextProfile.intakeDraft,
            programStartDate: nextProfile.programStartDate,
          },
          prunedPlanIds: [],
        });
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
        await profilesStore.put(nextProfile);
        await enqueueInTx('upsert_profile', {
          activePlanId: nextProfile.activePlanId,
          profileData: {
            schemaVersion: nextProfile.schemaVersion,
            intake: nextProfile.intake,
            intakeDraft: nextProfile.intakeDraft,
            programStartDate: nextProfile.programStartDate,
          },
        });
      }
    }

    // Clear guest inside the exact same committing transaction so no guest data is lost on abort.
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
    return { merged: true };
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Transaction may already be aborted or finished.
    }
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

export type CloudRestoreBlockedReason =
  | 'empty_cloud_snapshot'
  | 'pending_local_changes'
  | 'concurrent_local_edit';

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
  previewFingerprint: string | null;
}

export interface RestoreCloudWorkspaceOptions {
  confirmDestructiveOverwrite?: boolean;
  expectedRevision?: WorkspaceRevisionSnapshot;
}

function buildRevisionSnapshot(
  profile: ProfileRecord | undefined,
  plans: StoredPlanRecord[],
  outboxRows: OutboxEntry[],
  preview?: PendingPreviewRecord | undefined
): WorkspaceRevisionSnapshot {
  return {
    profileFingerprint: profile ? JSON.stringify(profile) : null,
    planFingerprints: plans.map((p) => JSON.stringify(p)).sort(),
    pendingOutboxIds: outboxRows
      .filter((r) => r.status === 'pending' && r.id !== undefined)
      .map((r) => r.id as number)
      .sort((a, b) => a - b),
    previewFingerprint: preview ? JSON.stringify(preview) : null,
  };
}

export function revisionsEqual(a: WorkspaceRevisionSnapshot, b: WorkspaceRevisionSnapshot): boolean {
  if (a.profileFingerprint !== b.profileFingerprint) return false;
  if (a.previewFingerprint !== b.previewFingerprint) return false;
  if (a.planFingerprints.length !== b.planFingerprints.length) return false;
  if (a.pendingOutboxIds.length !== b.pendingOutboxIds.length) return false;
  for (let i = 0; i < a.planFingerprints.length; i++) {
    if (a.planFingerprints[i] !== b.planFingerprints[i]) return false;
  }
  for (let i = 0; i < a.pendingOutboxIds.length; i++) {
    if (a.pendingOutboxIds[i] !== b.pendingOutboxIds[i]) return false;
  }
  return true;
}

export function fingerprintCloudSnapshot(
  cloudProfile: CloudProfileRow | null,
  cloudPlans: CloudPlanRow[]
): string {
  const normalized = validateAndNormalizeCloudSnapshot(cloudProfile, cloudPlans);
  const sortedPlans = [...normalized.plans].sort((a, b) => a.id.localeCompare(b.id));
  return JSON.stringify({ profile: normalized.profile, plans: sortedPlans });
}

export async function captureWorkspaceRevision(
  scope: WorkspaceScope
): Promise<WorkspaceRevisionSnapshot> {
  const db = await getWorkspaceDb();
  const tx = db.transaction(['profiles', 'plans', 'outbox', 'pending_preview'], 'readonly');
  const [profile, plans, outboxRows, preview] = await Promise.all([
    tx.objectStore('profiles').get(scope),
    tx.objectStore('plans').index('by_scope').getAll(scope),
    tx.objectStore('outbox').index('by_scope').getAll(scope),
    tx.objectStore('pending_preview').get(scope),
  ]);
  await tx.done;
  return buildRevisionSnapshot(profile, plans, outboxRows, preview);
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
  const { profile: validProfile, plans: validPlans } = validateAndNormalizeCloudSnapshot(
    cloudProfile,
    cloudPlans
  );

  const scope: WorkspaceScope = `users/${userId}`;
  const db = await getWorkspaceDb();
  const tx = db.transaction(
    ['profiles', 'plans', 'outbox', 'meta', 'pending_preview'],
    'readwrite'
  );
  const profilesStore = tx.objectStore('profiles');
  const plansStore = tx.objectStore('plans');
  const outboxStore = tx.objectStore('outbox');
  const metaStore = tx.objectStore('meta');
  const previewStore = tx.objectStore('pending_preview');

  const [existingProfile, existingPlans, outboxRows, existingPreview] = await Promise.all([
    profilesStore.get(scope),
    plansStore.index('by_scope').getAll(scope),
    outboxStore.index('by_scope').getAll(scope),
    previewStore.get(scope),
  ]);

  const currentRevision = buildRevisionSnapshot(
    existingProfile,
    existingPlans,
    outboxRows,
    existingPreview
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

  await profilesStore.delete(scope);

  for (const oldPlan of existingPlans) {
    await plansStore.delete([scope, oldPlan.id]);
  }

  for (const row of pendingOutboxRows) {
    if (row.id !== undefined) {
      await outboxStore.delete(row.id);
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
  }

  for (const plan of validPlans) {
    await plansStore.put({ ...plan, scope });
  }

  await metaStore.put({ scope, promotion_complete: true });
  await tx.done;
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
}
