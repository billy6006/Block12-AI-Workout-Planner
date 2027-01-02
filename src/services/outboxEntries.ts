import type {
  OutboxEntry,
  OutboxOpType,
  ProfileRecord,
  StoredPlanRecord,
  WorkspaceScope,
} from './localWorkspace.ts';

function pendingEntry(
  scope: WorkspaceScope,
  opType: OutboxOpType,
  payload: Record<string, unknown>,
  createdAt = new Date().toISOString()
): Omit<OutboxEntry, 'id'> {
  return { scope, opType, payload, status: 'pending', attempts: 0, nextRetryAt: null, createdAt };
}

function profileData({ schemaVersion, intake, intakeDraft, programStartDate }: ProfileRecord) {
  return { schemaVersion, intake, intakeDraft, programStartDate };
}

export function profileEntry(scope: WorkspaceScope, profile: ProfileRecord, createdAt?: string) {
  return pendingEntry(
    scope,
    'upsert_profile',
    { activePlanId: profile.activePlanId, profileData: profileData(profile) },
    createdAt
  );
}

export function planEntry(scope: WorkspaceScope, plan: StoredPlanRecord, createdAt?: string) {
  return pendingEntry(
    scope,
    'upsert_plan',
    {
      planId: plan.id,
      origin: plan.origin,
      status: plan.status,
      schemaVersion: plan.schemaVersion,
      planData: plan,
    },
    createdAt
  );
}

export function activationEntry(
  scope: WorkspaceScope,
  profile: ProfileRecord,
  plan: StoredPlanRecord,
  prunedPlanIds: string[],
  createdAt?: string
) {
  return pendingEntry(
    scope,
    'activate_plan',
    {
      planId: plan.id,
      origin: plan.origin,
      schemaVersion: plan.schemaVersion,
      planData: plan,
      profileData: profileData(profile),
      prunedPlanIds,
    },
    createdAt
  );
}

export function deletePlanEntry(scope: WorkspaceScope, planId: string) {
  return pendingEntry(scope, 'delete_plan', { planId });
}
