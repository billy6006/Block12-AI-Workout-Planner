import { describe, expect, it, vi } from 'vitest';
import { SCHEMA_VERSION } from '@block12/plan-schema';
import { stampBlueprintToPlanDocument } from '../../plans/planDocument.ts';
import {
  getProfile,
  listOutbox,
  listPlans,
  listScopeExerciseLogs,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
} from '../localWorkspace.ts';
import {
  CloudSnapshotError,
  computeRetryDelayMs,
  enqueuePlanActivationSync,
  enqueuePlanDeleteSync,
  enqueuePlanUpsertSync,
  enqueueProfileSync,
  fetchCloudWorkspaceSnapshot,
  flushOutbox,
  type CloudSnapshotClient,
} from '../syncOutbox.ts';

const sampleIntake = {
  biologicalSex: 'male' as const,
  heightCm: 178,
  weightKg: 80,
  displayUnits: 'imperial' as const,
  primaryGoal: 'muscle_gain' as const,
  experienceLevel: 'intermediate' as const,
  trainingDaysPerWeek: 3,
  sessionLengthMinutes: 30 as const,
  equipment: ['full_gym' as const],
};

function makePlan() {
  return stampBlueprintToPlanDocument(
    {
      programName: 'Sync Outbox Test',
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
                sets: 3,
                repRange: '8-10',
                restSeconds: 120,
                progressionNote: 'Add 5 lbs weekly.',
              },
              {
                name: 'Row',
                sets: 3,
                repRange: '8-10',
                restSeconds: 90,
                progressionNote: 'Add 5 lbs cleanly.',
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
                sets: 4,
                repRange: '5-7',
                restSeconds: 150,
                progressionNote: 'Add 5 lbs weekly.',
              },
              {
                name: 'Row',
                sets: 3,
                repRange: '8-10',
                restSeconds: 90,
                progressionNote: 'Add 5 lbs cleanly.',
              },
            ],
          })),
        },
      ],
    },
    sampleIntake,
    'pro_ai'
  );
}

describe('syncOutbox ordered synchronization & error classes', () => {
  it('computes exponential backoff with jitter bounds', () => {
    expect(computeRetryDelayMs(1, () => 0)).toBe(1600);
    expect(computeRetryDelayMs(1, () => 1)).toBe(2400);
    expect(computeRetryDelayMs(5, () => 0.5)).toBe(120000);
    expect(computeRetryDelayMs(9, () => 0.5)).toBe(120000);
  });

  it('keeps failed edits queued through all five retry delays without dispatching early', async () => {
    const uid = 'backoff';
    const scope = 'users/backoff';
    await enqueueProfileSync(uid, await saveConfirmedIntake(scope, sampleIntake));
    let now = 1_000_000;
    const callRpc = vi.fn(async () => ({ data: null, error: { message: 'Unavailable' }, status: 503 }));
    const deps = { callRpc, nowMs: () => now, rng: () => 0.5 };

    for (const [i, delay] of [2000, 5000, 15000, 45000, 120000].entries()) {
      const nextRetryAt = new Date(now + delay).toISOString();
      const expected = { state: 'pending_sync', nextRetryAt };
      expect(await flushOutbox(uid, deps)).toEqual(expected);
      expect(await listOutbox(scope)).toMatchObject([
        { status: 'pending', attempts: i + 1, nextRetryAt, lastErrorCode: 'http_503' },
      ]);

      now += delay - 1;
      expect(await flushOutbox(uid, deps)).toEqual(expected);
      expect(callRpc).toHaveBeenCalledTimes(i + 1);
      now++;
    }
    const result = await flushOutbox(uid, {
      nowMs: () => now,
      callRpc: async () => ({ data: { status: 'ok', sync_version: 1 }, error: null }),
    });
    expect(result).toEqual({ state: 'backed_up' });
    expect(await listOutbox(scope)).toEqual([]);
  });

  it('flushes profile, plan upsert, activation, and delete sequentially updating syncVersions', async () => {
    const uid = 'user-1';
    const scope = `users/${uid}` as const;
    const prof = await saveConfirmedIntake(scope, sampleIntake);
    const { plan, prunedPlanIds } = await saveAndActivatePlan(scope, makePlan());
    const storedPlans = await listPlans(scope);

    await enqueueProfileSync(uid, prof);
    await enqueuePlanUpsertSync(uid, storedPlans[0]);
    await enqueuePlanActivationSync(uid, prof, storedPlans[0], prunedPlanIds);
    await enqueuePlanDeleteSync(uid, plan.id);

    const profileData = {
      schemaVersion: prof.schemaVersion,
      intake: prof.intake,
      intakeDraft: prof.intakeDraft,
      programStartDate: prof.programStartDate,
    };
    const planData = {
      planId: plan.id,
      origin: plan.origin,
      schemaVersion: plan.schemaVersion,
      planData: storedPlans[0],
    };
    expect((await listOutbox(scope)).map((entry) => entry.payload)).toStrictEqual([
      { activePlanId: prof.activePlanId, profileData },
      { ...planData, status: storedPlans[0].status },
      { ...planData, profileData, prunedPlanIds },
      { planId: plan.id },
    ]);

    const calls: string[] = [];
    const res = await flushOutbox(uid, {
      callRpc: async (fn) => {
        calls.push(fn);
        if (fn === 'sync_plan_activation') {
          return {
            data: { status: 'ok', profile_sync_version: 2, plan_sync_version: 3 },
            error: null,
            status: 200,
          };
        }
        return { data: { status: 'ok', sync_version: 1 }, error: null, status: 200 };
      },
      fetchCloudSnapshot: async () => ({ profile: null, plans: [] }),
      reconcile: async () => ({ status: 'active', cached: true }),
    });

    expect(res).toEqual({ state: 'backed_up' });
    expect(calls).toEqual([
      'sync_profile',
      'sync_plan_upsert',
      'sync_plan_activation',
      'sync_plan_delete',
    ]);
    expect((await listOutbox(scope)).length).toBe(0);
    expect((await getProfile(scope))?.syncVersion).toBe(2);
    expect((await listPlans(scope))[0]?.syncVersion).toBe(3);
  });

  it('handles stale_version, 401, pro_lapsed -> reconcile, 4xx dead_letter, and 5xx/network backoff', async () => {
    const uid = 'user-2';
    const scope = `users/${uid}` as const;
    const prof = await saveConfirmedIntake(scope, sampleIntake);
    const cloudPlan = makePlan();

    await enqueueProfileSync(uid, prof);
    const staleRes = await flushOutbox(uid, {
      callRpc: async () => ({
        data: { status: 'stale_version', server_sync_version: 4 },
        error: null,
        status: 200,
      }),
      fetchCloudSnapshot: async () => ({
        profile: {
          active_plan_id: cloudPlan.id,
          sync_version: 4,
          profile_data: { intake: sampleIntake },
          updated_at: new Date().toISOString(),
        },
        plans: [
          {
            id: cloudPlan.id,
            origin: 'pro_ai',
            status: 'active',
            sync_version: 2,
            schema_version: SCHEMA_VERSION,
            plan_data: cloudPlan as unknown as Record<string, unknown>,
            created_at: cloudPlan.createdAt,
            updated_at: cloudPlan.updatedAt,
          },
        ],
      }),
    });
    expect(staleRes.state).toBe('pending_sync');
    expect((await listOutbox(scope)).filter((e) => e.status === 'pending')).toHaveLength(1);
    const futureNow = Date.now() + 300_000;

    const authRes = await flushOutbox(uid, {
      nowMs: () => futureNow,
      callRpc: async () => ({ data: null, error: { message: 'jwt expired', status: 401 }, status: 401 }),
    });
    expect(authRes).toEqual({ state: 'paused_needs_reauth' });

    const recSpy = vi.fn().mockResolvedValue({ status: 'active', cached: false });
    let callCount = 0;
    const recovered = await flushOutbox(uid, {
      nowMs: () => futureNow,
      callRpc: async () => {
        callCount += 1;
        if (callCount === 1) return { data: { status: 'pro_lapsed' }, error: null, status: 200 };
        return { data: { status: 'ok', sync_version: 5 }, error: null, status: 200 };
      },
      reconcile: recSpy,
    });
    expect(recSpy).toHaveBeenCalledTimes(1);
    expect(recovered).toEqual({ state: 'backed_up' });

    await enqueueProfileSync(uid, prof);
    const lapsed = await flushOutbox(uid, {
      callRpc: async () => ({ data: { status: 'pro_lapsed' }, error: null, status: 200 }),
      reconcile: async () => ({ status: 'expired', cached: true }),
    });
    expect(lapsed).toEqual({ state: 'paused_pro_lapsed' });

    const dlRes = await flushOutbox(uid, {
      callRpc: async () => ({ data: null, error: { message: 'bad payload', status: 422 }, status: 422 }),
    });
    expect(dlRes).toEqual({ state: 'sync_failed' });
    const entries = await listOutbox(scope);
    expect(entries[0]?.status).toBe('dead_letter');

    await enqueueProfileSync(uid, prof);
    const netRes = await flushOutbox(uid, {
      callRpc: async () => {
        throw new TypeError('offline');
      },
      nowMs: () => 1_000_000,
      rng: () => 0.5,
    });
    expect(netRes.state).toBe('pending_sync');

    const skipRes = await flushOutbox(uid, {
      nowMs: () => 1_000_100,
    });
    expect(skipRes.state).toBe('pending_sync');

    const err500Res = await flushOutbox(uid, {
      nowMs: () => 2_000_000,
      callRpc: async () => ({ data: null, error: { message: 'db down', status: 500 }, status: 500 }),
    });
    expect(err500Res.state).toBe('pending_sync');

    const defaultOfflineRes = await flushOutbox(uid, { nowMs: () => 3_000_000 });
    expect(defaultOfflineRes.state).toBe('pending_sync');

    const weirdRes = await flushOutbox(uid, {
      nowMs: () => 4_000_000,
      callRpc: async () => ({ data: { status: 'mystery' }, error: null, status: 200 }),
    });
    expect(weirdRes.state).toBe('pending_sync');

    const err403Res = await flushOutbox(uid, {
      nowMs: () => 5_000_000,
      callRpc: async () => ({ data: null, error: { message: 'forbidden', status: 403 }, status: 403 }),
      reconcile: async () => {
        throw new Error('reconcile offline');
      },
    });
    expect(err403Res).toEqual({ state: 'paused_pro_lapsed' });

    expect(await flushOutbox('empty-user')).toEqual({ state: 'nothing_to_sync' });
  });
});

function makeFakeSnapshotClient(handlers: {
  profile: () => Promise<{ data: unknown; error: { message?: string; code?: string; status?: number } | null; status?: number }>;
  plans: () => Promise<{ data: unknown; error: { message?: string; code?: string; status?: number } | null; status?: number }>;
}): CloudSnapshotClient {
  return {
    from: (table) => ({
      select: () => ({
        eq: () => {
          if (table === 'user_profiles') {
            return {
              maybeSingle: () => handlers.profile(),
              then: (onfulfilled, onrejected) => handlers.profile().then(onfulfilled, onrejected),
            };
          }
          return {
            maybeSingle: () => handlers.plans(),
            then: (onfulfilled, onrejected) => handlers.plans().then(onfulfilled, onrejected),
          };
        },
      }),
    }),
  };
}

describe('HC-02: fail-closed cloud snapshot retrieval & stale_version preservation', () => {
  it('returns an empty snapshot only when both queries legitimately succeed empty', async () => {
    const client = makeFakeSnapshotClient({
      profile: async () => ({ data: null, error: null, status: 200 }),
      plans: async () => ({ data: [], error: null, status: 200 }),
    });
    expect(await fetchCloudWorkspaceSnapshot('u-empty', client)).toEqual({
      profile: null,
      plans: [],
    });
  });

  it('distinguishes offline, network, permission, auth, database, and partial failures', async () => {
    await expect(fetchCloudWorkspaceSnapshot('u-off', null)).rejects.toMatchObject({
      name: 'CloudSnapshotError',
      kind: 'offline',
    });

    const netClient = makeFakeSnapshotClient({
      profile: async () => {
        throw new TypeError('Failed to fetch');
      },
      plans: async () => ({ data: [], error: null, status: 200 }),
    });
    await expect(fetchCloudWorkspaceSnapshot('u-net', netClient)).rejects.toMatchObject({
      kind: 'network',
    });

    const permClient = makeFakeSnapshotClient({
      profile: async () => ({ data: null, error: { message: 'forbidden', code: '42501' }, status: 403 }),
      plans: async () => ({ data: [], error: null, status: 200 }),
    });
    await expect(fetchCloudWorkspaceSnapshot('u-perm', permClient)).rejects.toMatchObject({
      kind: 'permission',
      httpStatus: 403,
    });

    const authClient = makeFakeSnapshotClient({
      profile: async () => ({ data: null, error: { message: 'jwt expired', code: 'PGRST301' }, status: 401 }),
      plans: async () => ({ data: [], error: null, status: 200 }),
    });
    await expect(fetchCloudWorkspaceSnapshot('u-auth', authClient)).rejects.toMatchObject({
      kind: 'auth',
      httpStatus: 401,
    });

    const dbBothClient = makeFakeSnapshotClient({
      profile: async () => ({ data: null, error: { message: 'db down' }, status: 500 }),
      plans: async () => ({ data: null, error: { message: 'db down' }, status: 500 }),
    });
    await expect(fetchCloudWorkspaceSnapshot('u-db', dbBothClient)).rejects.toMatchObject({
      kind: 'database',
      httpStatus: 500,
    });

    const partialErrorClient = makeFakeSnapshotClient({
      profile: async () => ({ data: null, error: null, status: 200 }),
      plans: async () => ({ data: null, error: { message: 'timeout' }, status: 504 }),
    });
    await expect(fetchCloudWorkspaceSnapshot('u-part-err', partialErrorClient)).rejects.toMatchObject({
      kind: 'partial',
    });

    const nullPlansClient = makeFakeSnapshotClient({
      profile: async () => ({ data: null, error: null, status: 200 }),
      plans: async () => ({ data: null, error: null, status: 200 }),
    });
    await expect(fetchCloudWorkspaceSnapshot('u-null-plans', nullPlansClient)).rejects.toMatchObject({
      kind: 'partial',
    });

    const danglingActiveClient = makeFakeSnapshotClient({
      profile: async () => ({
        data: {
          active_plan_id: 'plan-missing',
          sync_version: 2,
          profile_data: {},
          updated_at: new Date().toISOString(),
        },
        error: null,
        status: 200,
      }),
      plans: async () => ({ data: [], error: null, status: 200 }),
    });
    await expect(fetchCloudWorkspaceSnapshot('u-dangling', danglingActiveClient)).rejects.toMatchObject({
      kind: 'partial',
    });

    const validPlan = makePlan();
    const archivedActiveMismatch = makeFakeSnapshotClient({
      profile: async () => ({
        data: {
          active_plan_id: validPlan.id,
          sync_version: 2,
          profile_data: {},
          updated_at: new Date().toISOString(),
        },
        error: null,
        status: 200,
      }),
      plans: async () => ({
        data: [
          {
            id: validPlan.id,
            origin: 'pro_ai',
            status: 'archived',
            sync_version: 2,
            schema_version: SCHEMA_VERSION,
            plan_data: validPlan as unknown as Record<string, unknown>,
            created_at: validPlan.createdAt,
            updated_at: validPlan.updatedAt,
          },
        ],
        error: null,
        status: 200,
      }),
    });
    await expect(
      fetchCloudWorkspaceSnapshot('u-archived-active', archivedActiveMismatch)
    ).rejects.toMatchObject({ kind: 'partial' });

    const malformedPlanClient = makeFakeSnapshotClient({
      profile: async () => ({
        data: {
          active_plan_id: validPlan.id,
          sync_version: 2,
          profile_data: {},
          updated_at: new Date().toISOString(),
        },
        error: null,
        status: 200,
      }),
      plans: async () => ({
        data: [
          {
            id: validPlan.id,
            origin: 'pro_ai',
            status: 'active',
            sync_version: 2,
            schema_version: SCHEMA_VERSION,
            plan_data: { programName: 'Incomplete Plan' },
            created_at: validPlan.createdAt,
            updated_at: validPlan.updatedAt,
          },
        ],
        error: null,
        status: 200,
      }),
    });
    await expect(
      fetchCloudWorkspaceSnapshot('u-malformed-plan', malformedPlanClient)
    ).rejects.toMatchObject({ kind: 'partial' });
  });

  it('Scenario 4: protects single pending profile and plan edits during stale_version recovery', async () => {
    const uidProfile = 'u-hc02-single-prof';
    const scopeProfile = `users/${uidProfile}` as const;
    const { plan: localPlan } = await saveAndActivatePlan(scopeProfile, makePlan());
    const prof = await saveConfirmedIntake(scopeProfile, { ...sampleIntake, weightKg: 91 });
    await saveExerciseLog({
      scope: scopeProfile,
      planId: localPlan.id,
      weekNumber: 1,
      exerciseId: localPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '185', reps: '5' }],
      updatedAt: new Date().toISOString(),
    });
    await enqueueProfileSync(uidProfile, prof);

    const validCloudPlan = makePlan();
    const validSnapshot = {
      profile: {
        active_plan_id: validCloudPlan.id,
        sync_version: 10,
        profile_data: { intake: { ...sampleIntake, weightKg: 70 } },
        updated_at: new Date().toISOString(),
      },
      plans: [
        {
          id: validCloudPlan.id,
          origin: 'pro_ai' as const,
          status: 'active' as const,
          sync_version: 10,
          schema_version: SCHEMA_VERSION,
          plan_data: validCloudPlan as unknown as Record<string, unknown>,
          created_at: validCloudPlan.createdAt,
          updated_at: validCloudPlan.updatedAt,
        },
      ],
    };

    const staleProfileOut = await flushOutbox(uidProfile, {
      callRpc: async () => ({
        data: { status: 'stale_version', server_sync_version: 10 },
        error: null,
        status: 200,
      }),
      fetchCloudSnapshot: async () => validSnapshot,
      nowMs: () => 1_000_000,
    });

    expect(staleProfileOut.state).toBe('pending_sync');
    expect((await getProfile(scopeProfile))?.intake?.weightKg).toBe(91);
    expect((await listPlans(scopeProfile))[0]?.id).toBe(localPlan.id);
    expect(await listScopeExerciseLogs(scopeProfile)).toHaveLength(1);
    const profOutbox = await listOutbox(scopeProfile);
    expect(profOutbox).toHaveLength(1);
    expect(profOutbox[0]?.lastErrorCode).toBe('stale_version_conflict');

    const uidPlan = 'u-hc02-single-plan';
    const scopePlan = `users/${uidPlan}` as const;
    const editedPlan = { ...validCloudPlan, programName: 'Edited Offline Plan', syncVersion: 2 };
    await saveConfirmedIntake(scopePlan, sampleIntake);
    await saveAndActivatePlan(scopePlan, editedPlan);
    await enqueuePlanUpsertSync(uidPlan, { ...editedPlan, scope: scopePlan });

    const stalePlanOut = await flushOutbox(uidPlan, {
      callRpc: async () => ({
        data: { status: 'stale_version', server_sync_version: 10 },
        error: null,
        status: 200,
      }),
      fetchCloudSnapshot: async () => validSnapshot,
      nowMs: () => 1_000_000,
    });

    expect(stalePlanOut.state).toBe('pending_sync');
    expect((await listPlans(scopePlan))[0]?.programName).toBe('Edited Offline Plan');
    const planOutbox = await listOutbox(scopePlan);
    expect(planOutbox).toHaveLength(1);
    expect(planOutbox[0]?.lastErrorCode).toBe('stale_version_conflict');
  });

  it('preserves local plans, profile, exercise logs, and outbox when stale_version recovery fails or has pending work', async () => {
    const uid = 'u-hc02-stale';
    const scope = `users/${uid}` as const;
    const prof = await saveConfirmedIntake(scope, sampleIntake);
    const { plan: localPlan } = await saveAndActivatePlan(scope, makePlan());
    await saveExerciseLog({
      scope,
      planId: localPlan.id,
      weekNumber: 1,
      exerciseId: localPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '10' }],
      updatedAt: new Date().toISOString(),
    });
    await enqueueProfileSync(uid, prof);

    const staleRpc = async () => ({
      data: { status: 'stale_version', server_sync_version: 9 },
      error: null,
      status: 200,
    });

    const netOut = await flushOutbox(uid, {
      callRpc: staleRpc,
      fetchCloudSnapshot: async () => {
        throw new CloudSnapshotError('network', 'offline');
      },
      nowMs: () => 1_000_000,
    });
    expect(netOut.state).toBe('pending_sync');
    expect((await listPlans(scope))[0]?.id).toBe(localPlan.id);
    expect((await getProfile(scope))?.intake?.weightKg).toBe(80);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
    expect((await listOutbox(scope)).filter((e) => e.status === 'pending')).toHaveLength(1);

    const permOut = await flushOutbox(uid, {
      callRpc: staleRpc,
      fetchCloudSnapshot: async () => {
        throw new CloudSnapshotError('permission', 'forbidden', 403);
      },
      nowMs: () => 2_000_000,
    });
    expect(permOut).toEqual({ state: 'paused_pro_lapsed' });
    expect((await listPlans(scope))[0]?.id).toBe(localPlan.id);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);

    const authOut = await flushOutbox(uid, {
      callRpc: staleRpc,
      fetchCloudSnapshot: async () => {
        throw new CloudSnapshotError('auth', 'jwt expired', 401);
      },
      nowMs: () => 3_000_000,
    });
    expect(authOut).toEqual({ state: 'paused_needs_reauth' });
    expect((await listPlans(scope))[0]?.id).toBe(localPlan.id);

    const emptyOut = await flushOutbox(uid, {
      callRpc: staleRpc,
      fetchCloudSnapshot: async () => ({ profile: null, plans: [] }),
      nowMs: () => 4_000_000,
    });
    expect(emptyOut.state).toBe('pending_sync');
    expect((await listPlans(scope))[0]?.id).toBe(localPlan.id);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
    expect((await listOutbox(scope)).filter((e) => e.status === 'pending')).toHaveLength(1);

    const cloudPlan = makePlan();
    await enqueuePlanUpsertSync(uid, localPlan);
    const conflictOut = await flushOutbox(uid, {
      callRpc: staleRpc,
      fetchCloudSnapshot: async () => ({
        profile: {
          active_plan_id: cloudPlan.id,
          sync_version: 9,
          profile_data: { intake: sampleIntake },
          updated_at: new Date().toISOString(),
        },
        plans: [
          {
            id: cloudPlan.id,
            origin: 'pro_ai',
            status: 'active',
            sync_version: 9,
            schema_version: SCHEMA_VERSION,
            plan_data: cloudPlan as unknown as Record<string, unknown>,
            created_at: cloudPlan.createdAt,
            updated_at: cloudPlan.updatedAt,
          },
        ],
      }),
      nowMs: () => 5_000_000,
    });
    expect(conflictOut.state).toBe('pending_sync');
    expect((await listPlans(scope))[0]?.id).toBe(localPlan.id);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
    expect((await listOutbox(scope)).filter((e) => e.status === 'pending')).toHaveLength(2);
  });
});
