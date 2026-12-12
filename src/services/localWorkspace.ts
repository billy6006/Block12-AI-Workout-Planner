import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  SCHEMA_VERSION,
  type Blueprint,
  type DisplayUnits,
  type Intake,
} from '@block12/plan-schema';
import type { PlanDocument, PlanOrigin } from '../plans/planDocument.ts';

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

export interface MetaRecord {
  scope: WorkspaceScope;
  promotion_complete: boolean;
}

export interface SetLogEntry {
  setNumber: number;
  weight: string;
  reps: string;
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

/** Closes any cached IndexedDB connection cleanly (used by test teardown). */
export async function closeWorkspaceDb(): Promise<void> {
  if (!dbPromise) return;
  const db = await dbPromise;
  db.close();
  dbPromise = null;
}

/** Deletes the workspace IndexedDB database cleanly (used by test teardown). */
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
  const tx = db.transaction(['profiles', 'plans'], 'readwrite');
  const profilesStore = tx.objectStore('profiles');
  const plansStore = tx.objectStore('plans');
  const now = new Date().toISOString();

  const existingProfile = await profilesStore.get(scope);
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

  const allPlans = await plansStore.index('by_scope').getAll(scope);
  for (const plan of allPlans) {
    if (plan.status === 'active') {
      await plansStore.put({
        ...plan,
        intake: { ...plan.intake, displayUnits },
        updatedAt: now,
      });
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
  return records.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

/** Saves and activates a new plan, archives prior active plans, updates profile, and enforces the 20-plan cap. */
export async function saveAndActivatePlan(
  scope: WorkspaceScope,
  plan: PlanDocument
): Promise<{ plan: StoredPlanRecord; prunedPlanIds: string[] }> {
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
  return db.get('pending_preview', scope);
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

export async function exportFreeBackupJson(scope: WorkspaceScope): Promise<string> {
  const profile = await getProfile(scope);
  const plans = await listPlans(scope);
  const db = await getWorkspaceDb();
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

/** Promotes local guest data into users/${userId} inside a single IndexedDB transaction. */
export async function promoteGuestToUser(
  userId: string,
  options?: { forceOverwrite?: boolean }
): Promise<{ promoted: boolean; conflict?: boolean }> {
  const targetScope: WorkspaceScope = `users/${userId}`;
  const db = await getWorkspaceDb();
  const tx = db.transaction(
    ['profiles', 'plans', 'pending_preview', 'meta', 'exercise_logs'],
    'readwrite'
  );

  const profilesStore = tx.objectStore('profiles');
  const plansStore = tx.objectStore('plans');
  const previewStore = tx.objectStore('pending_preview');
  const metaStore = tx.objectStore('meta');
  const logsStore = tx.objectStore('exercise_logs');

  const guestProfile = await profilesStore.get('guest');
  const guestPlans = await plansStore.index('by_scope').getAll('guest');
  const guestPreview = await previewStore.get('guest');
  const guestLogs = await logsStore.index('by_scope').getAll('guest');

  const hasGuestData =
    Boolean(guestProfile?.intake) ||
    guestPlans.length > 0 ||
    Boolean(guestPreview) ||
    guestLogs.length > 0;
  if (!hasGuestData) {
    await metaStore.put({ scope: targetScope, promotion_complete: true });
    await tx.done;
    return { promoted: false };
  }

  const existingUserProfile = await profilesStore.get(targetScope);
  const existingUserPlans = await plansStore.index('by_scope').getAll(targetScope);
  const hasUserData = Boolean(existingUserProfile?.intake) || existingUserPlans.length > 0;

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

export async function hasWorkspaceData(scope: WorkspaceScope): Promise<boolean> {
  const [profile, plans, preview] = await Promise.all([
    getProfile(scope),
    listPlans(scope),
    getPendingPreview(scope),
  ]);
  return Boolean(profile?.intake || plans.length > 0 || preview);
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

/** Replaces local profile/plans and pending outbox for users/${userId} from authoritative cloud rows. */
export async function restoreCloudWorkspace(
  userId: string,
  cloudProfile: CloudProfileRow | null,
  cloudPlans: CloudPlanRow[]
): Promise<void> {
  const scope: WorkspaceScope = `users/${userId}`;
  const db = await getWorkspaceDb();
  const tx = db.transaction(['profiles', 'plans', 'outbox', 'meta'], 'readwrite');
  const profilesStore = tx.objectStore('profiles');
  const plansStore = tx.objectStore('plans');
  const outboxStore = tx.objectStore('outbox');
  const metaStore = tx.objectStore('meta');

  const existingProfile = await profilesStore.get(scope);
  await profilesStore.delete(scope);

  const existingPlans = await plansStore.index('by_scope').getAll(scope);
  for (const oldPlan of existingPlans) {
    await plansStore.delete([scope, oldPlan.id]);
  }

  const outboxRows = await outboxStore.index('by_scope').getAll(scope);
  for (const row of outboxRows) {
    if (row.status === 'pending' && row.id !== undefined) {
      await outboxStore.delete(row.id);
    }
  }

  if (cloudProfile) {
    const pdata = cloudProfile.profile_data ?? {};
    const nextProfile: ProfileRecord = {
      scope,
      schemaVersion: SCHEMA_VERSION,
      syncVersion: cloudProfile.sync_version,
      activePlanId: cloudProfile.active_plan_id,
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
      updatedAt: cloudProfile.updated_at,
    };
    await profilesStore.put(nextProfile);
  }

  for (const row of cloudPlans) {
    const pdata = row.plan_data as unknown as PlanDocument;
    const storedPlan: StoredPlanRecord = {
      ...pdata,
      id: row.id,
      origin: row.origin,
      status: row.status,
      syncVersion: row.sync_version,
      schemaVersion: row.schema_version as typeof SCHEMA_VERSION,
      createdAt: pdata.createdAt ?? row.created_at,
      updatedAt: pdata.updatedAt ?? row.updated_at,
      scope,
    };
    await plansStore.put(storedPlan);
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
