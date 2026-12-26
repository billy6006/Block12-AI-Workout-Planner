import {
  captureWorkspaceRevision,
  CloudRestoreBlockedError,
  CloudRestoreValidationError,
  deleteOutboxEntry,
  enqueueOutbox,
  getProfile,
  listOutbox,
  listPlans,
  restoreCloudWorkspace,
  updateOutboxEntry,
  updateSyncedVersions,
  validateAndNormalizeCloudSnapshot,
  type CloudPlanRow,
  type CloudProfileRow,
  type OutboxEntry,
  type ProfileRecord,
  type StoredPlanRecord,
  type WorkspaceScope,
} from './localWorkspace.ts';
import { getSupabaseClient } from './supabaseClient.ts';
import { reconcileSubscription, type ReconcileResult } from './stripeClient.ts';

export const BACKOFF_BASE_MS = [2000, 5000, 15000, 45000, 120000];
export const MAX_FLUSH_ATTEMPTS = 5;

export type FlushOutcome =
  | { state: 'backed_up' }
  | { state: 'pending_sync'; nextRetryAt?: string }
  | { state: 'restored_from_cloud' }
  | { state: 'paused_needs_reauth' }
  | { state: 'paused_pro_lapsed' };

export interface CloudWorkspaceSnapshot {
  profile: CloudProfileRow | null;
  plans: CloudPlanRow[];
}

export class CloudSnapshotError extends Error {
  readonly kind: 'offline' | 'network' | 'auth' | 'permission' | 'partial' | 'database';
  readonly httpStatus?: number;

  constructor(
    kind: CloudSnapshotError['kind'],
    message: string,
    httpStatus?: number
  ) {
    super(message);
    this.name = 'CloudSnapshotError';
    this.kind = kind;
    this.httpStatus = httpStatus;
  }
}

interface CloudQueryError {
  message?: string;
  code?: string;
  status?: number;
}

interface CloudQueryResult {
  data: unknown;
  error: CloudQueryError | null;
  status?: number;
}

export interface CloudSnapshotClient {
  from: (table: 'user_profiles' | 'plans') => {
    select: (columns: string) => {
      eq: (column: string, value: string) => {
        maybeSingle: () => PromiseLike<CloudQueryResult>;
      } & PromiseLike<CloudQueryResult>;
    };
  };
}

function classifyQueryError(
  err: CloudQueryError,
  status?: number
): 'auth' | 'permission' | 'database' {
  const code = err.code ?? '';
  const httpStatus = status ?? err.status;
  if (httpStatus === 401 || code === 'PGRST301') return 'auth';
  if (httpStatus === 403 || code === '42501') return 'permission';
  return 'database';
}

export async function fetchCloudWorkspaceSnapshot(
  userId: string,
  clientOverride?: CloudSnapshotClient | null
): Promise<CloudWorkspaceSnapshot> {
  const client =
    clientOverride === undefined
      ? (getSupabaseClient() as unknown as CloudSnapshotClient | null)
      : clientOverride;
  if (!client) {
    throw new CloudSnapshotError('offline', 'Cloud client is not available.');
  }

  let profileRes: CloudQueryResult;
  let plansRes: CloudQueryResult;
  try {
    [profileRes, plansRes] = await Promise.all([
      client
        .from('user_profiles')
        .select('user_id, active_plan_id, sync_version, profile_data, updated_at')
        .eq('user_id', userId)
        .maybeSingle(),
      client
        .from('plans')
        .select('id, origin, status, sync_version, schema_version, plan_data, created_at, updated_at')
        .eq('user_id', userId),
    ]);
  } catch (err) {
    throw new CloudSnapshotError(
      'network',
      err instanceof Error ? err.message : 'Network error reading cloud workspace.'
    );
  }

  const profileError = profileRes.error;
  const plansError = plansRes.error;
  if (profileError || plansError) {
    const profileKind = profileError ? classifyQueryError(profileError, profileRes.status) : null;
    const plansKind = plansError ? classifyQueryError(plansError, plansRes.status) : null;
    const errMessage =
      profileError?.message ?? plansError?.message ?? 'Failed to read cloud workspace.';
    const errStatus =
      profileRes.status ??
      profileError?.status ??
      plansRes.status ??
      plansError?.status;

    if (profileKind === 'auth' || plansKind === 'auth') {
      throw new CloudSnapshotError('auth', errMessage, 401);
    }
    if (profileKind === 'permission' || plansKind === 'permission') {
      throw new CloudSnapshotError('permission', errMessage, 403);
    }
    if (Boolean(profileError) !== Boolean(plansError)) {
      throw new CloudSnapshotError('partial', errMessage, errStatus);
    }
    throw new CloudSnapshotError('database', errMessage, errStatus);
  }

  const plansData = plansRes.data;
  if (!Array.isArray(plansData)) {
    throw new CloudSnapshotError('partial', 'Cloud plans response was incomplete.');
  }

  const profileData = profileRes.data;
  if (profileData === undefined) {
    throw new CloudSnapshotError('partial', 'Cloud profile response was incomplete.');
  }

  try {
    validateAndNormalizeCloudSnapshot(
      profileData as CloudProfileRow | null,
      plansData as CloudPlanRow[]
    );
  } catch (err) {
    if (err instanceof CloudRestoreValidationError) {
      throw new CloudSnapshotError('partial', err.message);
    }
    throw err;
  }

  return {
    profile: profileData as CloudProfileRow | null,
    plans: plansData as CloudPlanRow[],
  };
}

export interface SyncOutboxDeps {
  callRpc: (
    fn: string,
    args: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message?: string; status?: number } | null; status?: number }>;
  fetchCloudSnapshot: (userId: string) => Promise<CloudWorkspaceSnapshot>;
  reconcile: () => Promise<ReconcileResult>;
  nowMs?: () => number;
  rng?: () => number;
}

export function computeRetryDelayMs(
  attempt: number,
  rng: () => number = Math.random
): number {
  const idx = Math.min(Math.max(0, attempt - 1), BACKOFF_BASE_MS.length - 1);
  const base = BACKOFF_BASE_MS[idx];
  const jitterMultiplier = 0.8 + rng() * 0.4;
  return Math.round(base * jitterMultiplier);
}

export async function enqueueProfileSync(
  userId: string,
  profile: ProfileRecord
): Promise<number> {
  const scope: WorkspaceScope = `users/${userId}`;
  return enqueueOutbox({
    scope,
    opType: 'upsert_profile',
    payload: {
      activePlanId: profile.activePlanId,
      profileData: {
        schemaVersion: profile.schemaVersion,
        intake: profile.intake,
        intakeDraft: profile.intakeDraft,
        programStartDate: profile.programStartDate,
      },
    },
    status: 'pending',
    attempts: 0,
    nextRetryAt: null,
    createdAt: new Date().toISOString(),
  });
}

export async function enqueuePlanUpsertSync(
  userId: string,
  plan: StoredPlanRecord
): Promise<number> {
  const scope: WorkspaceScope = `users/${userId}`;
  return enqueueOutbox({
    scope,
    opType: 'upsert_plan',
    payload: {
      planId: plan.id,
      origin: plan.origin,
      status: plan.status,
      schemaVersion: plan.schemaVersion,
      planData: plan,
    },
    status: 'pending',
    attempts: 0,
    nextRetryAt: null,
    createdAt: new Date().toISOString(),
  });
}

export async function enqueuePlanActivationSync(
  userId: string,
  profile: ProfileRecord,
  plan: StoredPlanRecord,
  prunedPlanIds: string[] = []
): Promise<number> {
  const scope: WorkspaceScope = `users/${userId}`;
  return enqueueOutbox({
    scope,
    opType: 'activate_plan',
    payload: {
      planId: plan.id,
      origin: plan.origin,
      schemaVersion: plan.schemaVersion,
      planData: plan,
      profileData: {
        schemaVersion: profile.schemaVersion,
        intake: profile.intake,
        intakeDraft: profile.intakeDraft,
        programStartDate: profile.programStartDate,
      },
      prunedPlanIds,
    },
    status: 'pending',
    attempts: 0,
    nextRetryAt: null,
    createdAt: new Date().toISOString(),
  });
}

export async function enqueuePlanDeleteSync(
  userId: string,
  planId: string
): Promise<number> {
  const scope: WorkspaceScope = `users/${userId}`;
  return enqueueOutbox({
    scope,
    opType: 'delete_plan',
    payload: { planId },
    status: 'pending',
    attempts: 0,
    nextRetryAt: null,
    createdAt: new Date().toISOString(),
  });
}

function createDefaultSyncDeps(): SyncOutboxDeps {
  const client = getSupabaseClient();
  return {
    callRpc: async (fn, args) => {
      if (!client) {
        return { data: null, error: { message: 'Offline', status: 503 }, status: 503 };
      }
      const res = await client.rpc(fn, args);
      return {
        data: res.data,
        error: res.error ? { message: res.error.message, status: res.status } : null,
        status: res.status,
      };
    },
    fetchCloudSnapshot: (userId) => fetchCloudWorkspaceSnapshot(userId),
    reconcile: () => reconcileSubscription(),
  };
}

async function dispatchEntry(
  scope: WorkspaceScope,
  entry: OutboxEntry,
  deps: SyncOutboxDeps
): Promise<{ data: Record<string, unknown> | null; httpStatus?: number; networkError?: boolean }> {
  const [profile, plans] = await Promise.all([getProfile(scope), listPlans(scope)]);
  const payload = entry.payload;

  try {
    let fn = '';
    let args: Record<string, unknown> = {};

    if (entry.opType === 'upsert_profile') {
      fn = 'sync_profile';
      args = {
        p_expected_sync_version: profile?.syncVersion ?? 0,
        p_profile_data: payload.profileData ?? {},
        p_active_plan_id: (payload.activePlanId as string | null | undefined) ?? profile?.activePlanId ?? null,
      };
    } else if (entry.opType === 'upsert_plan') {
      const planId = String(payload.planId);
      const localPlan = plans.find((p) => p.id === planId);
      fn = 'sync_plan_upsert';
      args = {
        p_plan_id: planId,
        p_origin: payload.origin,
        p_status: payload.status,
        p_expected_sync_version: localPlan?.syncVersion ?? 0,
        p_schema_version: payload.schemaVersion,
        p_plan_data: payload.planData ?? {},
      };
    } else if (entry.opType === 'activate_plan') {
      const planId = String(payload.planId);
      const localPlan = plans.find((p) => p.id === planId);
      fn = 'sync_plan_activation';
      args = {
        p_expected_profile_sync_version: profile?.syncVersion ?? 0,
        p_profile_data: payload.profileData ?? {},
        p_plan_id: planId,
        p_origin: payload.origin,
        p_expected_plan_sync_version: localPlan?.syncVersion ?? 0,
        p_schema_version: payload.schemaVersion,
        p_plan_data: payload.planData ?? {},
        p_pruned_plan_ids: Array.isArray(payload.prunedPlanIds) ? payload.prunedPlanIds : [],
      };
    } else {
      fn = 'sync_plan_delete';
      args = { p_plan_id: String(payload.planId) };
    }

    const res = await deps.callRpc(fn, args);
    if (res.error) {
      return { data: null, httpStatus: res.status ?? res.error.status ?? 400 };
    }
    return {
      data: (res.data as Record<string, unknown> | null) ?? null,
      httpStatus: res.status ?? 200,
    };
  } catch {
    return { data: null, networkError: true };
  }
}

export async function flushOutbox(
  userId: string,
  customDeps?: Partial<SyncOutboxDeps>
): Promise<FlushOutcome> {
  const deps: SyncOutboxDeps = { ...createDefaultSyncDeps(), ...customDeps };
  const scope: WorkspaceScope = `users/${userId}`;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const pending = (await listOutbox(scope)).filter((e) => e.status === 'pending');

  if (pending.length === 0) {
    return { state: 'backed_up' };
  }

  let reconciledThisPass = false;

  for (const entry of pending) {
    if (entry.nextRetryAt && Date.parse(entry.nextRetryAt) > nowMs()) {
      return { state: 'pending_sync', nextRetryAt: entry.nextRetryAt };
    }

    let result = await dispatchEntry(scope, entry, deps);

    if (
      !result.networkError &&
      (result.data?.status === 'pro_lapsed' || result.httpStatus === 403) &&
      !reconciledThisPass
    ) {
      reconciledThisPass = true;
      try {
        const rec = await deps.reconcile();
        if (rec.status === 'active' || rec.status === 'in_grace_period') {
          result = await dispatchEntry(scope, entry, deps);
        }
      } catch {
        // Reconcile network errors treat subscription as still lapsed for this pass
      }
    }

    if (result.networkError || (result.httpStatus !== undefined && result.httpStatus >= 500)) {
      const nextAttempt = entry.attempts + 1;
      const delayMs = computeRetryDelayMs(nextAttempt, deps.rng);
      const nextRetryAt = new Date(nowMs() + delayMs).toISOString();
      await updateOutboxEntry({
        ...entry,
        attempts: nextAttempt,
        nextRetryAt,
        lastErrorCode: result.networkError ? 'network_error' : `http_${result.httpStatus}`,
      });
      return { state: 'pending_sync', nextRetryAt };
    }

    if (result.httpStatus === 401) {
      return { state: 'paused_needs_reauth' };
    }

    if (result.data?.status === 'pro_lapsed' || result.httpStatus === 403) {
      return { state: 'paused_pro_lapsed' };
    }

    if (result.data?.status === 'stale_version') {
      const expectedRevision = await captureWorkspaceRevision(scope);
      let snapshot: CloudWorkspaceSnapshot;
      try {
        snapshot = await deps.fetchCloudSnapshot(userId);
      } catch (err) {
        if (err instanceof CloudSnapshotError && err.kind === 'auth') {
          return { state: 'paused_needs_reauth' };
        }
        if (err instanceof CloudSnapshotError && err.kind === 'permission') {
          return { state: 'paused_pro_lapsed' };
        }
        const nextAttempt = entry.attempts + 1;
        const nextRetryAt = new Date(
          nowMs() + computeRetryDelayMs(nextAttempt, deps.rng)
        ).toISOString();
        await updateOutboxEntry({
          ...entry,
          attempts: nextAttempt,
          nextRetryAt,
          lastErrorCode: 'cloud_snapshot_failed',
        });
        return { state: 'pending_sync', nextRetryAt };
      }

      try {
        await restoreCloudWorkspace(userId, snapshot.profile, snapshot.plans, {
          expectedRevision,
        });
        return { state: 'restored_from_cloud' };
      } catch (err) {
        const lastErrorCode =
          err instanceof CloudRestoreValidationError ||
          (err instanceof CloudRestoreBlockedError && err.reason === 'empty_cloud_snapshot')
            ? 'incomplete_cloud_snapshot'
            : 'stale_version_conflict';
        const nextAttempt = entry.attempts + 1;
        const nextRetryAt = new Date(
          nowMs() + computeRetryDelayMs(nextAttempt, deps.rng)
        ).toISOString();
        await updateOutboxEntry({
          ...entry,
          attempts: nextAttempt,
          nextRetryAt,
          lastErrorCode,
        });
        return { state: 'pending_sync', nextRetryAt };
      }
    }

    if (result.httpStatus !== undefined && result.httpStatus >= 400 && result.httpStatus < 500) {
      await updateOutboxEntry({
        ...entry,
        status: 'dead_letter',
        lastErrorCode: `http_${result.httpStatus}`,
      });
      continue;
    }

    if (result.data?.status === 'ok') {
      if (entry.opType === 'upsert_profile' && typeof result.data.sync_version === 'number') {
        await updateSyncedVersions(scope, { profileSyncVersion: result.data.sync_version });
      } else if (entry.opType === 'upsert_plan' && typeof result.data.sync_version === 'number') {
        await updateSyncedVersions(scope, {
          planId: String(entry.payload.planId),
          planSyncVersion: result.data.sync_version,
        });
      } else if (entry.opType === 'activate_plan') {
        await updateSyncedVersions(scope, {
          profileSyncVersion:
            typeof result.data.profile_sync_version === 'number'
              ? result.data.profile_sync_version
              : undefined,
          planId: String(entry.payload.planId),
          planSyncVersion:
            typeof result.data.plan_sync_version === 'number'
              ? result.data.plan_sync_version
              : undefined,
        });
      }
      if (entry.id !== undefined) {
        await deleteOutboxEntry(entry.id);
      }
      continue;
    }

    const nextAttempt = entry.attempts + 1;
    const nextRetryAt = new Date(
      nowMs() + computeRetryDelayMs(nextAttempt, deps.rng)
    ).toISOString();
    await updateOutboxEntry({
      ...entry,
      attempts: nextAttempt,
      nextRetryAt,
      lastErrorCode: 'unexpected_response',
    });
    return { state: 'pending_sync', nextRetryAt };
  }

  const remaining = (await listOutbox(scope)).filter((e) => e.status === 'pending');
  return remaining.length === 0 ? { state: 'backed_up' } : { state: 'pending_sync' };
}
