import { describe, expect, it, vi } from 'vitest';
import { SCHEMA_VERSION } from '@block12/plan-schema';
import { stampBlueprintToPlanDocument } from '../../plans/planDocument.ts';
import {
  getProfile,
  listOutbox,
  listPlans,
  saveAndActivatePlan,
  saveConfirmedIntake,
} from '../localWorkspace.ts';
import {
  computeRetryDelayMs,
  enqueuePlanActivationSync,
  enqueuePlanDeleteSync,
  enqueuePlanUpsertSync,
  enqueueProfileSync,
  flushOutbox,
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
          endWeek: 6,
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
          startWeek: 7,
          endWeek: 12,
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

    // 1. stale_version triggers restoreCloudWorkspace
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
    expect(staleRes).toEqual({ state: 'restored_from_cloud' });
    expect((await getProfile(scope))?.syncVersion).toBe(4);
    expect((await listOutbox(scope)).length).toBe(0);

    // 2. 401 pauses non-destructively
    await enqueueProfileSync(uid, prof);
    const authRes = await flushOutbox(uid, {
      callRpc: async () => ({ data: null, error: { message: 'jwt expired', status: 401 }, status: 401 }),
    });
    expect(authRes).toEqual({ state: 'paused_needs_reauth' });

    // 3. pro_lapsed triggers reconcileSubscription once and succeeds if reconcile restores active
    const recSpy = vi.fn().mockResolvedValue({ status: 'active', cached: false });
    let callCount = 0;
    const recovered = await flushOutbox(uid, {
      callRpc: async () => {
        callCount += 1;
        if (callCount === 1) return { data: { status: 'pro_lapsed' }, error: null, status: 200 };
        return { data: { status: 'ok', sync_version: 5 }, error: null, status: 200 };
      },
      reconcile: recSpy,
    });
    expect(recSpy).toHaveBeenCalledTimes(1);
    expect(recovered).toEqual({ state: 'backed_up' });

    // 4. pro_lapsed when still expired returns paused_pro_lapsed
    await enqueueProfileSync(uid, prof);
    const lapsed = await flushOutbox(uid, {
      callRpc: async () => ({ data: { status: 'pro_lapsed' }, error: null, status: 200 }),
      reconcile: async () => ({ status: 'expired', cached: true }),
    });
    expect(lapsed).toEqual({ state: 'paused_pro_lapsed' });

    // 5. 4xx moves entry to dead_letter and continues
    const dlRes = await flushOutbox(uid, {
      callRpc: async () => ({ data: null, error: { message: 'bad payload', status: 422 }, status: 422 }),
    });
    expect(dlRes).toEqual({ state: 'backed_up' });
    const entries = await listOutbox(scope);
    expect(entries[0]?.status).toBe('dead_letter');

    // 6. Network drop schedules backoff and pauses remaining pass
    await enqueueProfileSync(uid, prof);
    const netRes = await flushOutbox(uid, {
      callRpc: async () => {
        throw new TypeError('offline');
      },
      nowMs: () => 1_000_000,
      rng: () => 0.5,
    });
    expect(netRes.state).toBe('pending_sync');

    // 7. Future nextRetryAt skips dispatch until retry window arrives
    const skipRes = await flushOutbox(uid, {
      nowMs: () => 1_000_100,
    });
    expect(skipRes.state).toBe('pending_sync');

    // 8. HTTP 500 error & default unconfigured client fallback return pending_sync
    const err500Res = await flushOutbox(uid, {
      nowMs: () => 2_000_000,
      callRpc: async () => ({ data: null, error: { message: 'db down', status: 500 }, status: 500 }),
    });
    expect(err500Res.state).toBe('pending_sync');

    const defaultOfflineRes = await flushOutbox(uid, { nowMs: () => 3_000_000 });
    expect(defaultOfflineRes.state).toBe('pending_sync');

    // 9. Unexpected response shape marks pending_sync
    const weirdRes = await flushOutbox(uid, {
      nowMs: () => 4_000_000,
      callRpc: async () => ({ data: { status: 'mystery' }, error: null, status: 200 }),
    });
    expect(weirdRes.state).toBe('pending_sync');

    // 10. HTTP 403 where reconcile throws -> paused_pro_lapsed
    const err403Res = await flushOutbox(uid, {
      nowMs: () => 5_000_000,
      callRpc: async () => ({ data: null, error: { message: 'forbidden', status: 403 }, status: 403 }),
      reconcile: async () => {
        throw new Error('reconcile offline');
      },
    });
    expect(err403Res).toEqual({ state: 'paused_pro_lapsed' });

    // 11. Empty outbox returns backed_up
    expect(await flushOutbox('empty-user')).toEqual({ state: 'backed_up' });
  });
});
