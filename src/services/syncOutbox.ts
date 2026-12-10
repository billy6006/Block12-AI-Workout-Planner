import {
  deleteOutboxEntry,
  enqueueOutbox,
  getProfile,
  listOutbox,
  listPlans,
  restoreCloudWorkspace,
  updateOutboxEntry,
  updateSyncedVersions,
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

export interface SyncOutboxDeps {
  callRpc: (
    fn: string,
    args: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message?: string; status?: number } | null; status?: number }>;
  fetchCloudSnapshot: (userId: string) => Promise<{
    profile: CloudProfileRow | null;
    plans: CloudPlanRow[];
  }>;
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
    fetchCloudSnapshot: async (userId) => {
      if (!client) return { profile: null, plans: [] };
      const [{ data: profileData }, { data: plansData }] = await Promise.all([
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
      return {
        profile: (profileData as CloudProfileRow | null) ?? null,
        plans: ((plansData as CloudPlanRow[] | null) ?? []),
      };
    },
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
      const snapshot = await deps.fetchCloudSnapshot(userId);
      await restoreCloudWorkspace(userId, snapshot.profile, snapshot.plans);
      return { state: 'restored_from_cloud' };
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

    // Unexpected response shape treated as retryable transient failure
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
