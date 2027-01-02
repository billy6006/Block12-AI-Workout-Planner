import {
  canonicalOutboxPayload,
  captureWorkspaceRevision,
  CloudRestoreBlockedError,
  CloudRestoreValidationError,
  commitOutboxAckTransaction,
  enqueueActivationOutboxAndClearRecovery,
  enqueueOutbox,
  getOutboxEntry,
  getProfile,
  listOutbox,
  listPlans,
  mutateOutboxEntryIfUnchanged,
  restoreCloudWorkspace,
  validateAndNormalizeCloudSnapshot,
  type CloudPlanRow,
  type CloudProfileRow,
  type OutboxEntry,
  type ProfileRecord,
  type StoredPlanRecord,
  type WorkspaceScope,
} from './localWorkspace.ts';
import { activationEntry, deletePlanEntry, planEntry, profileEntry } from './outboxEntries.ts';
import { getSupabaseClient } from './supabaseClient.ts';
import { reconcileSubscription, type ReconcileResult } from './stripeClient.ts';

const BACKOFF_BASE_MS = [2000, 5000, 15000, 45000, 120000];

export type FlushOutcome =
  | { state: 'backed_up' }
  | { state: 'nothing_to_sync' }
  | { state: 'local_only' }
  | { state: 'conflict_local_cloud' }
  | { state: 'sync_failed' }
  | { state: 'canceled' }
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

interface SyncOutboxDeps {
  callRpc: (
    fn: string,
    args: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message?: string; status?: number } | null; status?: number }>;
  fetchCloudSnapshot: (userId: string) => Promise<CloudWorkspaceSnapshot>;
  reconcile: () => Promise<ReconcileResult>;
  nowMs?: () => number;
  rng?: () => number;
  isStale?: () => boolean;
  canDispatch?: () => boolean;
}

interface ActiveFlushState {
  opId: number;
  isStale: () => boolean;
  canDispatch: () => boolean;
  rerunRequested: boolean;
  promise: Promise<FlushOutcome>;
}

const MAX_COALESCED_PASSES = 5;
const activeFlushesByScope = new Map<WorkspaceScope, ActiveFlushState>();
const inFlightEntryKeys = new Set<string>();
let flushOpSeq = 0;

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
  return enqueueOutbox(profileEntry(scope, profile));
}

export async function enqueuePlanUpsertSync(
  userId: string,
  plan: StoredPlanRecord
): Promise<number> {
  const scope: WorkspaceScope = `users/${userId}`;
  return enqueueOutbox(planEntry(scope, plan));
}

export async function enqueuePlanActivationSync(
  userId: string,
  profile: ProfileRecord,
  plan: StoredPlanRecord,
  prunedPlanIds: string[] = []
): Promise<number> {
  const scope: WorkspaceScope = `users/${userId}`;
  return enqueueActivationOutboxAndClearRecovery(
    activationEntry(scope, profile, plan, prunedPlanIds),
    plan.id
  );
}

export async function enqueuePlanDeleteSync(
  userId: string,
  planId: string
): Promise<number> {
  const scope: WorkspaceScope = `users/${userId}`;
  return enqueueOutbox(deletePlanEntry(scope, planId));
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
  deps: SyncOutboxDeps,
  isAccountRetired: () => boolean,
  isDispatchSuspended: () => boolean,
  expectedPayloadFingerprint: string
): Promise<
  | { canceled: true; skipped?: false }
  | { canceled?: false; skipped: true }
  | {
      canceled?: false;
      skipped?: false;
      data: Record<string, unknown> | null;
      httpStatus?: number;
      networkError?: boolean;
    }
> {
  const [profile, plans] = await Promise.all([getProfile(scope), listPlans(scope)]);
  if (isDispatchSuspended()) {
    return { canceled: true };
  }
  const liveEntry = entry.id !== undefined ? await getOutboxEntry(entry.id) : entry;
  if (isDispatchSuspended()) {
    return { canceled: true };
  }
  if (
    !liveEntry ||
    liveEntry.scope !== scope ||
    liveEntry.status !== 'pending' ||
    liveEntry.opType !== entry.opType ||
    canonicalOutboxPayload(liveEntry.payload) !== expectedPayloadFingerprint
  ) {
    return { skipped: true };
  }
  const payload = liveEntry.payload;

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

    if (isDispatchSuspended()) {
      return { canceled: true };
    }
    const entryKey = entry.id !== undefined ? `${scope}:${entry.id}` : null;
    if (entryKey && inFlightEntryKeys.has(entryKey)) {
      return { canceled: true };
    }
    if (entryKey) {
      inFlightEntryKeys.add(entryKey);
    }
    let res: {
      data: unknown;
      error: { message?: string; status?: number } | null;
      status?: number;
    };
    try {
      res = await deps.callRpc(fn, args);
    } finally {
      if (entryKey) {
        inFlightEntryKeys.delete(entryKey);
      }
    }
    if (isAccountRetired()) {
      return { canceled: true };
    }
    if (res.error) {
      return { data: null, httpStatus: res.status ?? res.error.status ?? 400 };
    }
    return {
      data: (res.data as Record<string, unknown> | null) ?? null,
      httpStatus: res.status ?? 200,
    };
  } catch {
    if (isAccountRetired()) {
      return { canceled: true };
    }
    return { data: null, networkError: true };
  }
}

async function reconcileForRetry(deps: SyncOutboxDeps): Promise<boolean> {
  try {
    const { status } = await deps.reconcile();
    return status === 'active' || status === 'in_grace_period';
  } catch {
    return false;
  }
}

async function runSingleFlushPass(
  userId: string,
  scope: WorkspaceScope,
  deps: SyncOutboxDeps,
  isAccountRetired: () => boolean,
  isDispatchSuspended: () => boolean
): Promise<FlushOutcome> {
  if (isDispatchSuspended()) return { state: 'canceled' };
  const nowMs = deps.nowMs ?? (() => Date.now());
  const allEntries = await listOutbox(scope);
  if (isDispatchSuspended()) return { state: 'canceled' };
  const pending = allEntries.filter((e) => e.status === 'pending');
  const deadLetter = allEntries.filter((e) => e.status === 'dead_letter');

  if (pending.length === 0) {
    return deadLetter.length > 0 ? { state: 'sync_failed' } : { state: 'nothing_to_sync' };
  }

  const scheduleRetry = async (
    entry: OutboxEntry,
    expectedPayloadFingerprint: string,
    lastErrorCode: string
  ): Promise<FlushOutcome> => {
    if (isDispatchSuspended()) return { state: 'canceled' };
    const attempts = entry.attempts + 1;
    const delayMs = computeRetryDelayMs(attempts, deps.rng);
    const nextRetryAt = new Date(nowMs() + delayMs).toISOString();
    if (entry.id !== undefined) {
      const outcome = await mutateOutboxEntryIfUnchanged({
        id: entry.id,
        scope,
        opType: entry.opType,
        expectedStatus: 'pending',
        expectedPayloadFingerprint,
        patch: { attempts, nextRetryAt, lastErrorCode },
        isCanceled: isDispatchSuspended,
      });
      if (outcome === 'canceled') return { state: 'canceled' };
      if (outcome === 'stale_entry') return { state: 'pending_sync' };
    }
    return { state: 'pending_sync', nextRetryAt };
  };

  let reconciledThisPass = false;

  for (const listedEntry of pending) {
    if (isDispatchSuspended()) return { state: 'canceled' };
    let entry = listedEntry;
    if (entry.id !== undefined) {
      const entryKey = `${scope}:${entry.id}`;
      if (inFlightEntryKeys.has(entryKey)) {
        return { state: 'pending_sync' };
      }
      const liveEntry = await getOutboxEntry(entry.id);
      if (isDispatchSuspended()) return { state: 'canceled' };
      if (!liveEntry || liveEntry.scope !== scope || liveEntry.status !== 'pending') {
        continue;
      }
      entry = liveEntry;
    }

    if (entry.nextRetryAt && Date.parse(entry.nextRetryAt) > nowMs()) {
      return { state: 'pending_sync', nextRetryAt: entry.nextRetryAt };
    }

    const entryPayloadFingerprint = canonicalOutboxPayload(entry.payload);
    let result = await dispatchEntry(
      scope,
      entry,
      deps,
      isAccountRetired,
      isDispatchSuspended,
      entryPayloadFingerprint
    );
    if (result.canceled || isAccountRetired()) return { state: 'canceled' };
    if (result.skipped) continue;

    if (result.data?.status === 'ok') {
      const versionUpdates: {
        profileSyncVersion?: number;
        planId?: string;
        planSyncVersion?: number;
      } = {};
      if (entry.opType === 'upsert_profile' && typeof result.data.sync_version === 'number') {
        versionUpdates.profileSyncVersion = result.data.sync_version;
      } else if (entry.opType === 'upsert_plan' && typeof result.data.sync_version === 'number') {
        versionUpdates.planId = String(entry.payload.planId);
        versionUpdates.planSyncVersion = result.data.sync_version;
      } else if (entry.opType === 'activate_plan') {
        if (typeof result.data.profile_sync_version === 'number') {
          versionUpdates.profileSyncVersion = result.data.profile_sync_version;
        }
        versionUpdates.planId = String(entry.payload.planId);
        if (typeof result.data.plan_sync_version === 'number') {
          versionUpdates.planSyncVersion = result.data.plan_sync_version;
        }
      }
      if (entry.id !== undefined) {
        const ackOutcome = await commitOutboxAckTransaction({
          id: entry.id,
          scope,
          opType: entry.opType,
          expectedPayloadFingerprint: entryPayloadFingerprint,
          versionUpdates,
          isCanceled: isAccountRetired,
        });
        if (ackOutcome === 'canceled' || isDispatchSuspended()) return { state: 'canceled' };
      } else if (isDispatchSuspended()) {
        return { state: 'canceled' };
      }
      continue;
    }

    if (isDispatchSuspended()) return { state: 'canceled' };

    if (
      !result.networkError &&
      (result.data?.status === 'pro_lapsed' || result.httpStatus === 403) &&
      !reconciledThisPass
    ) {
      reconciledThisPass = true;
      const shouldRetry = await reconcileForRetry(deps);
      if (isDispatchSuspended()) return { state: 'canceled' };
      if (shouldRetry) {
        if (entry.id !== undefined) {
          const liveAfterReconcile = await getOutboxEntry(entry.id);
          if (isDispatchSuspended()) return { state: 'canceled' };
          if (
            !liveAfterReconcile ||
            liveAfterReconcile.scope !== scope ||
            liveAfterReconcile.status !== 'pending' ||
            liveAfterReconcile.opType !== entry.opType ||
            canonicalOutboxPayload(liveAfterReconcile.payload) !== entryPayloadFingerprint
          ) {
            continue;
          }
          entry = liveAfterReconcile;
        }
        result = await dispatchEntry(
          scope,
          entry,
          deps,
          isAccountRetired,
          isDispatchSuspended,
          entryPayloadFingerprint
        );
        if (result.canceled || isAccountRetired()) return { state: 'canceled' };
        if (result.skipped) continue;
        if (result.data?.status === 'ok') {
          const versionUpdates: {
            profileSyncVersion?: number;
            planId?: string;
            planSyncVersion?: number;
          } = {};
          if (entry.opType === 'upsert_profile' && typeof result.data.sync_version === 'number') {
            versionUpdates.profileSyncVersion = result.data.sync_version;
          } else if (
            entry.opType === 'upsert_plan' &&
            typeof result.data.sync_version === 'number'
          ) {
            versionUpdates.planId = String(entry.payload.planId);
            versionUpdates.planSyncVersion = result.data.sync_version;
          } else if (entry.opType === 'activate_plan') {
            if (typeof result.data.profile_sync_version === 'number') {
              versionUpdates.profileSyncVersion = result.data.profile_sync_version;
            }
            versionUpdates.planId = String(entry.payload.planId);
            if (typeof result.data.plan_sync_version === 'number') {
              versionUpdates.planSyncVersion = result.data.plan_sync_version;
            }
          }
          if (entry.id !== undefined) {
            const ackOutcome = await commitOutboxAckTransaction({
              id: entry.id,
              scope,
              opType: entry.opType,
              expectedPayloadFingerprint: entryPayloadFingerprint,
              versionUpdates,
              isCanceled: isAccountRetired,
            });
            if (ackOutcome === 'canceled' || isDispatchSuspended()) return { state: 'canceled' };
          } else if (isDispatchSuspended()) {
            return { state: 'canceled' };
          }
          continue;
        }
        if (isDispatchSuspended()) return { state: 'canceled' };
      }
    }

    if (result.networkError || (result.httpStatus !== undefined && result.httpStatus >= 500)) {
      return scheduleRetry(
        entry,
        entryPayloadFingerprint,
        result.networkError ? 'network_error' : `http_${result.httpStatus}`
      );
    }

    if (result.httpStatus === 401) {
      return { state: 'paused_needs_reauth' };
    }

    if (result.data?.status === 'pro_lapsed' || result.httpStatus === 403) {
      return { state: 'paused_pro_lapsed' };
    }

    if (result.data?.status === 'stale_version') {
      const expectedRevision = await captureWorkspaceRevision(scope);
      if (isDispatchSuspended()) return { state: 'canceled' };
      let snapshot: CloudWorkspaceSnapshot;
      try {
        snapshot = await deps.fetchCloudSnapshot(userId);
      } catch (err) {
        if (isDispatchSuspended()) return { state: 'canceled' };
        if (err instanceof CloudSnapshotError && err.kind === 'auth') {
          return { state: 'paused_needs_reauth' };
        }
        if (err instanceof CloudSnapshotError && err.kind === 'permission') {
          return { state: 'paused_pro_lapsed' };
        }
        return scheduleRetry(entry, entryPayloadFingerprint, 'cloud_snapshot_failed');
      }
      if (isDispatchSuspended()) return { state: 'canceled' };

      try {
        await restoreCloudWorkspace(userId, snapshot.profile, snapshot.plans, {
          expectedRevision,
          isCanceled: isDispatchSuspended,
        });
        if (isDispatchSuspended()) return { state: 'canceled' };
        return { state: 'restored_from_cloud' };
      } catch (err) {
        if (isDispatchSuspended()) return { state: 'canceled' };
        const lastErrorCode =
          err instanceof CloudRestoreValidationError ||
          (err instanceof CloudRestoreBlockedError && err.reason === 'empty_cloud_snapshot')
            ? 'incomplete_cloud_snapshot'
            : 'stale_version_conflict';
        return scheduleRetry(entry, entryPayloadFingerprint, lastErrorCode);
      }
    }

    if (result.httpStatus !== undefined && result.httpStatus >= 400 && result.httpStatus < 500) {
      if (entry.id !== undefined) {
        const outcome = await mutateOutboxEntryIfUnchanged({
          id: entry.id,
          scope,
          opType: entry.opType,
          expectedStatus: 'pending',
          expectedPayloadFingerprint: entryPayloadFingerprint,
          patch: { status: 'dead_letter', lastErrorCode: `http_${result.httpStatus}` },
          isCanceled: isDispatchSuspended,
        });
        if (outcome === 'canceled') return { state: 'canceled' };
      }
      continue;
    }

    return scheduleRetry(entry, entryPayloadFingerprint, 'unexpected_response');
  }

  if (isDispatchSuspended()) return { state: 'canceled' };
  const remaining = await listOutbox(scope);
  if (isDispatchSuspended()) return { state: 'canceled' };
  if (remaining.some((e) => e.status === 'pending')) {
    return { state: 'pending_sync' };
  }
  if (remaining.some((e) => e.status === 'dead_letter')) {
    return { state: 'sync_failed' };
  }
  return { state: 'backed_up' };
}

export function flushOutbox(
  userId: string,
  customDeps?: Partial<SyncOutboxDeps>
): Promise<FlushOutcome> {
  const deps: SyncOutboxDeps = { ...createDefaultSyncDeps(), ...customDeps };
  const scope: WorkspaceScope = `users/${userId}`;
  const isCallerStale = () => Boolean(deps.isStale?.());
  const canCallerDispatch = () => (deps.canDispatch ? deps.canDispatch() : true);

  if (isCallerStale() || !canCallerDispatch()) {
    return Promise.resolve({ state: 'canceled' });
  }

  const existing = activeFlushesByScope.get(scope);
  if (existing) {
    if (!existing.isStale()) {
      existing.canDispatch = canCallerDispatch;
      existing.rerunRequested = true;
      return existing.promise;
    }
    activeFlushesByScope.delete(scope);
  }

  const opId = ++flushOpSeq;
  const state: ActiveFlushState = {
    opId,
    isStale: isCallerStale,
    canDispatch: canCallerDispatch,
    rerunRequested: false,
    promise: Promise.resolve({ state: 'canceled' }),
  };
  const isAccountRetired = () =>
    isCallerStale() || activeFlushesByScope.get(scope)?.opId !== opId;
  const isDispatchSuspended = () =>
    isAccountRetired() || !state.canDispatch();
  activeFlushesByScope.set(scope, state);

  state.promise = (async (): Promise<FlushOutcome> => {
    try {
      let lastOutcome: FlushOutcome = { state: 'nothing_to_sync' };
      let observedBackedUp = false;
      for (let pass = 0; pass < MAX_COALESCED_PASSES; pass += 1) {
        state.rerunRequested = false;
        const passOutcome = await runSingleFlushPass(
          userId,
          scope,
          deps,
          isAccountRetired,
          isDispatchSuspended
        );
        if (passOutcome.state === 'canceled' || isDispatchSuspended()) {
          return { state: 'canceled' };
        }
        if (passOutcome.state === 'backed_up') {
          observedBackedUp = true;
          lastOutcome = passOutcome;
        } else if (passOutcome.state === 'nothing_to_sync' && observedBackedUp) {
          lastOutcome = { state: 'backed_up' };
        } else {
          lastOutcome = passOutcome;
        }
        if (
          !state.rerunRequested ||
          (lastOutcome.state === 'pending_sync' && Boolean(lastOutcome.nextRetryAt)) ||
          lastOutcome.state === 'paused_needs_reauth' ||
          lastOutcome.state === 'paused_pro_lapsed' ||
          lastOutcome.state === 'restored_from_cloud'
        ) {
          return lastOutcome;
        }
      }
      return lastOutcome;
    } finally {
      if (activeFlushesByScope.get(scope)?.opId === opId) {
        activeFlushesByScope.delete(scope);
      }
    }
  })();

  return state.promise;
}
