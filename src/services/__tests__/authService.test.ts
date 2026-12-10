import { describe, expect, it, vi } from 'vitest';
import { stampBlueprintToPlanDocument } from '../../plans/planDocument.ts';
import {
  applyMergeChoice,
  countPendingOutboxItems,
  deleteAccountPermanently,
  loadTurnstileScript,
  resetTurnstileLoaderForTests,
  resolvePostSignInWorkspace,
  signOutWithGuard,
} from '../authService.ts';
import {
  getProfile,
  listOutbox,
  listPlans,
  saveAndActivatePlan,
  saveConfirmedIntake,
} from '../localWorkspace.ts';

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

function makePlan(name: string) {
  return stampBlueprintToPlanDocument(
    {
      programName: name,
      phases: [
        {
          startWeek: 1,
          endWeek: 6,
          phaseName: 'Base',
          sessions: [1, 2, 3].map((d) => ({
            dayNumber: d,
            focusLabel: `Day ${d}`,
            exercises: [
              {
                name: 'Squat',
                sets: 3,
                repRange: '8-10',
                restSeconds: 120,
                progressionNote: 'Add 5 lbs.',
              },
              {
                name: 'Bench',
                sets: 3,
                repRange: '8-10',
                restSeconds: 120,
                progressionNote: 'Add 5 lbs.',
              },
            ],
          })),
        },
        {
          startWeek: 7,
          endWeek: 12,
          phaseName: 'Peak',
          sessions: [1, 2, 3].map((d) => ({
            dayNumber: d,
            focusLabel: `Day ${d}`,
            exercises: [
              {
                name: 'Squat',
                sets: 4,
                repRange: '6-8',
                restSeconds: 150,
                progressionNote: 'Add 5 lbs.',
              },
              {
                name: 'Bench',
                sets: 4,
                repRange: '6-8',
                restSeconds: 150,
                progressionNote: 'Add 5 lbs.',
              },
            ],
          })),
        },
      ],
    },
    sampleIntake,
    'free_copy_paste'
  );
}

describe('authService workspace transitions, merge picker, and permanent deletion', () => {
  it('returns false for Turnstile script loader when site key is unset', async () => {
    resetTurnstileLoaderForTests();
    expect(await loadTurnstileScript()).toBe(false);
  });

  it('keeps local guest data intact when Pro subscription is expired or none', async () => {
    await saveConfirmedIntake('guest', sampleIntake);
    const reconcileSpy = vi.fn().mockResolvedValue({ status: 'none', cached: false });

    const unpaid = await resolvePostSignInWorkspace(
      'u-unpaid',
      {},
      {
        getQuotaStatus: async () => ({
          status: 'none',
          remaining_plans: 0,
          reserved_plans: 0,
          period_end: null,
          cancel_at_period_end: false,
          has_active_cloud_data: false,
          active_plan_activated_at: null,
        }),
        reconcile: reconcileSpy,
        fetchCloudSnapshot: async () => ({ profile: null, plans: [] }),
      }
    );
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    expect(unpaid.kind).toBe('unpaid');

    const expired = await resolvePostSignInWorkspace(
      'u-expired',
      {},
      {
        getQuotaStatus: async () => ({
          status: 'expired',
          remaining_plans: 0,
          reserved_plans: 0,
          period_end: null,
          cancel_at_period_end: true,
          has_active_cloud_data: true,
          active_plan_activated_at: new Date().toISOString(),
        }),
        reconcile: async () => ({ status: 'expired', cached: true }),
        fetchCloudSnapshot: async () => ({ profile: null, plans: [] }),
      }
    );
    expect(expired.kind).toBe('expired_pro');
    expect((await getProfile('guest'))?.intake?.heightCm).toBe(178);
  });

  it('detects active cloud + guest conflict and supports both merge choices', async () => {
    const guestPlan = makePlan('Local Device Plan');
    await saveConfirmedIntake('guest', sampleIntake);
    await saveAndActivatePlan('guest', guestPlan);

    const cloudPlan = makePlan('Cloud Program');
    const cloudSnap = {
      profile: {
        active_plan_id: cloudPlan.id,
        sync_version: 3,
        profile_data: { intake: sampleIntake },
        updated_at: new Date().toISOString(),
      },
      plans: [
        {
          id: cloudPlan.id,
          origin: 'pro_ai' as const,
          status: 'active' as const,
          sync_version: 2,
          schema_version: 1,
          plan_data: cloudPlan as unknown as Record<string, unknown>,
          created_at: cloudPlan.createdAt,
          updated_at: cloudPlan.updatedAt,
        },
      ],
    };

    const twoWeeksAgo = new Date(Date.now() - 8 * 86_400_000).toISOString();
    const res = await resolvePostSignInWorkspace(
      'u-merge',
      {},
      {
        getQuotaStatus: async () => ({
          status: 'active',
          remaining_plans: 2,
          reserved_plans: 0,
          period_end: new Date(Date.now() + 20 * 86_400_000).toISOString(),
          cancel_at_period_end: false,
          has_active_cloud_data: true,
          active_plan_activated_at: twoWeeksAgo,
        }),
        reconcile: async () => ({ status: 'active', cached: true }),
        fetchCloudSnapshot: async () => cloudSnap,
      }
    );
    expect(res.kind).toBe('needs_merge');
    if (res.kind === 'needs_merge') {
      expect(res.cloudWeekNumber).toBe(2);
    }

    // Choice 1: keep_local activates local guest plan preserving cloud profile syncVersion
    const flushSpy = vi.fn().mockResolvedValue({ state: 'backed_up' });
    await applyMergeChoice('u-merge', 'keep_local', {
      fetchCloudSnapshot: async () => cloudSnap,
      flush: flushSpy,
    });
    expect(flushSpy).toHaveBeenCalledTimes(1);
    const mergedPlans = await listPlans('users/u-merge');
    expect(mergedPlans.find((p) => p.status === 'active')?.programName).toBe('Local Device Plan');
    expect((await getProfile('users/u-merge'))?.syncVersion).toBe(3);

    // Outbox pending guard blocks normal sign out unless forced
    expect(await countPendingOutboxItems('u-merge')).toBeGreaterThan(0);
    const guardBlocked = await signOutWithGuard('u-merge');
    expect(guardBlocked.signedOut).toBe(false);
    const guardForced = await signOutWithGuard('u-merge', { force: true });
    expect(guardForced.signedOut).toBe(true);
    expect((await listOutbox('users/u-merge')).length).toBe(0);

    // Choice 2: keep_cloud preserves cloud plan and archives local plan
    const secondLocal = makePlan('Second Local');
    await saveConfirmedIntake('guest', sampleIntake);
    await saveAndActivatePlan('guest', secondLocal);
    await applyMergeChoice('u-cloud', 'keep_cloud', {
      fetchCloudSnapshot: async () => cloudSnap,
      flush: flushSpy,
    });
    const uCloudPlans = await listPlans('users/u-cloud');
    expect(uCloudPlans.find((p) => p.status === 'active')?.programName).toBe('Cloud Program');
  });

  it('deletes account permanently via Edge Function and clears user IndexedDB', async () => {
    await saveConfirmedIntake('users/u-del', sampleIntake);
    const signOutSpy = vi.fn().mockResolvedValue(undefined);
    const res = await deleteAccountPermanently('u-del', {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon-key',
      getAccessToken: async () => 'jwt-token',
      signOutLocal: signOutSpy,
      fetchImpl: async () => new Response(JSON.stringify({ deleted: true }), { status: 200 }),
    });

    expect(res).toEqual({ deleted: true });
    expect(signOutSpy).toHaveBeenCalledTimes(1);
    expect(await getProfile('users/u-del')).toBeUndefined();
  });
});
