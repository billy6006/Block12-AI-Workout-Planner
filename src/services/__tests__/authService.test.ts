import { describe, expect, it, vi } from 'vitest';
import { makeAccountPlan, makeIntake } from '../../test/workoutFixtures.ts';
import {
  applyMergeChoice,
  countPendingOutboxItems,
  deleteAccountPermanently,
  loadTurnstileScript,
  parseProQuotaStatus,
  resendSignupConfirmation,
  resetTurnstileLoaderForTests,
  resolvePostSignInWorkspace,
  sendPasswordResetEmail,
  signInWithTurnstile,
  signOutWithGuard,
  signUpWithTurnstile,
} from '../authService.ts';
import { openCustomerPortal, reconcileSubscription, startProCheckout } from '../stripeClient.ts';
import {
  clearWorkspace,
  getPendingPreview,
  getProfile,
  listOutbox,
  listPlans,
  listScopeExerciseLogs,
  saveAndActivatePlan,
  saveConfirmedIntake,
  saveExerciseLog,
  saveIntakeDraft,
  setPendingPreview,
} from '../localWorkspace.ts';
import { CloudSnapshotError, enqueueProfileSync } from '../syncOutbox.ts';

const sampleIntake = makeIntake();
const makePlan = (name: string) => makeAccountPlan(name, 'free_copy_paste');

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
    expect(reconcileSpy).toHaveBeenCalledTimes(0);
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
    expect(res.kind).toBe('ready');

    const flushSpy = vi.fn().mockResolvedValue({ state: 'backed_up' });
    await applyMergeChoice('u-merge', 'keep_local', {
      fetchCloudSnapshot: async () => cloudSnap,
      flush: flushSpy,
    });
    expect(flushSpy).toHaveBeenCalledTimes(1);
    const mergedPlans = await listPlans('users/u-merge');
    expect(mergedPlans.find((p) => p.status === 'active')?.programName).toBe('Local Device Plan');
    expect((await getProfile('users/u-merge'))?.syncVersion).toBe(3);

    expect(await countPendingOutboxItems('u-merge')).toBeGreaterThan(0);
    const guardBlocked = await signOutWithGuard('u-merge');
    expect(guardBlocked.signedOut).toBe(false);
    const guardForced = await signOutWithGuard('u-merge', { force: true });
    expect(guardForced.signedOut).toBe(true);
    // B12-03: ordinary sign-out preserves local workspace and pending outbox for returning account
    expect((await listOutbox('users/u-merge')).length).toBeGreaterThan(0);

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
      getSessionAuth: async () => ({ accessToken: 'jwt-token', userId: 'u-del' }),
      signOutLocal: signOutSpy,
      fetchImpl: async () => new Response(JSON.stringify({ deleted: true }), { status: 200 }),
    });

    expect(res).toEqual({ deleted: true });
    expect(signOutSpy).toHaveBeenCalledTimes(1);
    expect(await getProfile('users/u-del')).toBeUndefined();
  });

  it('refuses account deletion without fetch or local cleanup when session user mismatches or is missing', async () => {
    await saveConfirmedIntake('users/u-del-safe', sampleIntake);
    const fetchSpy = vi.fn();
    const signOutSpy = vi.fn().mockResolvedValue(undefined);

    const mismatchRes = await deleteAccountPermanently('u-del-safe', {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon-key',
      getSessionAuth: async () => ({ accessToken: 'jwt-other', userId: 'u-other' }),
      signOutLocal: signOutSpy,
      fetchImpl: fetchSpy,
    });
    expect(mismatchRes).toMatchObject({ deleted: false, errorCode: 'account_mismatch' });

    const missingUidRes = await deleteAccountPermanently('u-del-safe', {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon-key',
      getSessionAuth: async () => ({ accessToken: 'jwt-nouid', userId: null }),
      signOutLocal: signOutSpy,
      fetchImpl: fetchSpy,
    });
    expect(missingUidRes).toMatchObject({ deleted: false, errorCode: 'account_mismatch' });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(signOutSpy).not.toHaveBeenCalled();
    expect(await getProfile('users/u-del-safe')).toBeDefined();
  });

  it('preserves local data and session when HTTP 200 response does not explicitly confirm deletion', async () => {
    const scope = 'users/u-unconf' as const;
    await saveConfirmedIntake(scope, sampleIntake);
    await saveAndActivatePlan(scope, makePlan('Keep Me Safe'));

    const unconfirmedBodies = [
      JSON.stringify({ deleted: false }),
      JSON.stringify({}),
      'not-json',
    ];

    for (const body of unconfirmedBodies) {
      const fetchSpy = vi
        .fn()
        .mockResolvedValueOnce(new Response(body, { status: 200 }));
      const signOutSpy = vi.fn().mockResolvedValue(undefined);

      const res = await deleteAccountPermanently('u-unconf', {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon-key',
        getSessionAuth: async () => ({ accessToken: 'jwt-unconf', userId: 'u-unconf' }),
        signOutLocal: signOutSpy,
        fetchImpl: fetchSpy,
      });

      expect(res).toMatchObject({
        deleted: false,
        errorCode: 'unconfirmed_deletion',
      });
      if (!res.deleted) {
        expect(res.message).toMatch(/could not be confirmed/i);
      }
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(signOutSpy).not.toHaveBeenCalled();
      expect(await getProfile(scope)).toBeDefined();
      expect((await listPlans(scope))[0]?.programName).toBe('Keep Me Safe');
    }
  });

  it('clears only the deleted account workspace and skips sign-out if session switched in flight', async () => {
    await saveConfirmedIntake('users/u-del-a', sampleIntake);
    await saveAndActivatePlan('users/u-del-a', makePlan('Account A Plan'));
    await saveConfirmedIntake('users/u-del-b', sampleIntake);
    await saveAndActivatePlan('users/u-del-b', makePlan('Account B Plan'));

    let currentSessionUser = 'u-del-a';
    let resolveFetch!: (resp: Response) => void;
    const fetchSpy = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        })
    );
    const signOutSpy = vi.fn().mockResolvedValue(undefined);

    const deletePromise = deleteAccountPermanently('u-del-a', {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon-key',
      getSessionAuth: async () => ({
        accessToken: `jwt-${currentSessionUser}`,
        userId: currentSessionUser,
      }),
      signOutLocal: signOutSpy,
      fetchImpl: fetchSpy,
    });

    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    currentSessionUser = 'u-del-b';
    resolveFetch(new Response(JSON.stringify({ deleted: true }), { status: 200 }));

    const res = await deletePromise;
    expect(res).toEqual({ deleted: true });
    expect(await getProfile('users/u-del-a')).toBeUndefined();
    expect(await listPlans('users/u-del-a')).toHaveLength(0);
    expect(await getProfile('users/u-del-b')).toBeDefined();
    expect((await listPlans('users/u-del-b'))[0]?.programName).toBe('Account B Plan');
    expect(signOutSpy).not.toHaveBeenCalled();
  });

  it('HC-02: preserves local workspace and guest data when cloud snapshot fails or pending work exists', async () => {
    await clearWorkspace('guest');
    const uid = 'u-hc02-auth';
    const scope = `users/${uid}` as const;
    const localProfile = await saveConfirmedIntake(scope, sampleIntake);
    const { plan: localPlan } = await saveAndActivatePlan(scope, makePlan('Local Pro Plan'));
    await saveExerciseLog({
      scope,
      planId: localPlan.id,
      weekNumber: 1,
      exerciseId: localPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '100', reps: '10' }],
      updatedAt: new Date().toISOString(),
    });

    const activeQuota = {
      status: 'active' as const,
      remaining_plans: 2,
      reserved_plans: 0,
      period_end: new Date(Date.now() + 20 * 86_400_000).toISOString(),
      cancel_at_period_end: false,
      has_active_cloud_data: true,
      active_plan_activated_at: new Date().toISOString(),
    };

    await expect(
      resolvePostSignInWorkspace(
        uid,
        {},
        {
          getQuotaStatus: async () => activeQuota,
          reconcile: async () => ({ status: 'active', cached: true }),
          fetchCloudSnapshot: async () => {
            throw new CloudSnapshotError('permission', 'forbidden', 403);
          },
        }
      )
    ).rejects.toMatchObject({ kind: 'permission' });

    expect((await listPlans(scope))[0]?.programName).toBe('Local Pro Plan');
    expect((await getProfile(scope))?.intake?.weightKg).toBe(80);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);

    await expect(
      resolvePostSignInWorkspace(
        uid,
        {},
        {
          getQuotaStatus: async () => activeQuota,
          reconcile: async () => ({ status: 'active', cached: true }),
          fetchCloudSnapshot: async () => ({ profile: null, plans: [] }),
        }
      )
    ).rejects.toMatchObject({ kind: 'partial' });
    expect((await listPlans(scope))[0]?.programName).toBe('Local Pro Plan');

    await enqueueProfileSync(uid, localProfile);
    const snapshotSpy = vi.fn();
    const res = await resolvePostSignInWorkspace(
      uid,
      {},
      {
        getQuotaStatus: async () => activeQuota,
        reconcile: async () => ({ status: 'active', cached: true }),
        fetchCloudSnapshot: snapshotSpy,
      }
    );
    expect(res.kind).toBe('ready');
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect((await listPlans(scope))[0]?.programName).toBe('Local Pro Plan');
    expect((await listOutbox(scope)).filter((e) => e.status === 'pending')).toHaveLength(1);

    const guestPlan = makePlan('Guest Preserved Plan');
    await saveConfirmedIntake('guest', sampleIntake);
    await saveAndActivatePlan('guest', guestPlan);
    await saveExerciseLog({
      scope: 'guest',
      planId: guestPlan.id,
      weekNumber: 1,
      exerciseId: guestPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '95', reps: '12' }],
      updatedAt: new Date().toISOString(),
    });

    await expect(
      applyMergeChoice(uid, 'keep_cloud', {
        fetchCloudSnapshot: async () => {
          throw new CloudSnapshotError('network', 'offline');
        },
        flush: vi.fn(),
      })
    ).rejects.toMatchObject({ kind: 'network' });
    expect((await listPlans('guest'))[0]?.programName).toBe('Guest Preserved Plan');
    expect(await listScopeExerciseLogs('guest')).toHaveLength(1);
  });

  it('HC-02 Round 2: guards sign-in and guest merge against empty snapshots, malformed plans, and concurrent edits', async () => {
    await clearWorkspace('guest');
    const uid = 'u-hc02-r2-auth';
    const scope = `users/${uid}` as const;
    const localPlan = makePlan('Before Fetch');
    await saveConfirmedIntake(scope, sampleIntake);
    await saveAndActivatePlan(scope, localPlan);
    await saveExerciseLog({
      scope,
      planId: localPlan.id,
      weekNumber: 1,
      exerciseId: localPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '10' }],
      updatedAt: new Date().toISOString(),
    });

    const cloudPlan = makePlan('Valid Cloud Plan');
    const validCloudSnap = {
      profile: {
        active_plan_id: cloudPlan.id,
        sync_version: 5,
        profile_data: { intake: sampleIntake },
        updated_at: new Date().toISOString(),
      },
      plans: [
        {
          id: cloudPlan.id,
          origin: 'pro_ai' as const,
          status: 'active' as const,
          sync_version: 5,
          schema_version: 1,
          plan_data: cloudPlan as unknown as Record<string, unknown>,
          created_at: cloudPlan.createdAt,
          updated_at: cloudPlan.updatedAt,
        },
      ],
    };

    const activeQuota = {
      status: 'active' as const,
      remaining_plans: 2,
      reserved_plans: 0,
      period_end: new Date(Date.now() + 20 * 86_400_000).toISOString(),
      cancel_at_period_end: false,
      has_active_cloud_data: true,
      active_plan_activated_at: new Date().toISOString(),
    };

    await expect(
      resolvePostSignInWorkspace(
        uid,
        {},
        {
          getQuotaStatus: async () => activeQuota,
          reconcile: async () => ({ status: 'active', cached: true }),
          fetchCloudSnapshot: async () => {
            await saveConfirmedIntake(scope, { ...sampleIntake, weightKg: 93 });
            return validCloudSnap;
          },
        }
      )
    ).rejects.toMatchObject({
      name: 'CloudRestoreBlockedError',
      reason: 'concurrent_local_edit',
    });
    expect((await getProfile(scope))?.intake?.weightKg).toBe(93);
    expect((await listPlans(scope))[0]?.programName).toBe('Before Fetch');
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);

    const guestPlan = makePlan('Guest Stays Safe');
    await saveConfirmedIntake('guest', sampleIntake);
    await saveAndActivatePlan('guest', guestPlan);
    await saveExerciseLog({
      scope: 'guest',
      planId: guestPlan.id,
      weekNumber: 1,
      exerciseId: guestPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '115', reps: '8' }],
      updatedAt: new Date().toISOString(),
    });

    await expect(
      applyMergeChoice(uid, 'keep_cloud', {
        fetchCloudSnapshot: async () => ({ profile: null, plans: [] }),
        flush: vi.fn(),
      })
    ).rejects.toMatchObject({ kind: 'partial' });
    expect((await listPlans('guest'))[0]?.programName).toBe('Guest Stays Safe');

    await expect(
      applyMergeChoice(uid, 'keep_cloud', {
        fetchCloudSnapshot: async () => {
          await saveConfirmedIntake(scope, { ...sampleIntake, weightKg: 97 });
          return validCloudSnap;
        },
        flush: vi.fn(),
      })
    ).rejects.toMatchObject({
      name: 'CloudRestoreBlockedError',
      reason: 'concurrent_local_edit',
    });
    expect((await getProfile(scope))?.intake?.weightKg).toBe(97);
    expect((await listPlans('guest'))[0]?.programName).toBe('Guest Stays Safe');

    const cleanMergeUid = 'u-hc02-r2-clean-merge';
    const cleanMergeScope = `users/${cleanMergeUid}` as const;
    await clearWorkspace(cleanMergeScope);
    const flushSpy = vi.fn().mockResolvedValue({ state: 'backed_up' });
    await applyMergeChoice(cleanMergeUid, 'keep_cloud', {
      fetchCloudSnapshot: async () => validCloudSnap,
      flush: flushSpy,
    });
    expect(flushSpy).toHaveBeenCalledTimes(1);
    const mergedLogs = await listScopeExerciseLogs(cleanMergeScope);
    expect(mergedLogs).toHaveLength(1);
    expect(mergedLogs.some((l) => l.planId === guestPlan.id)).toBe(true);
  });

  it('HC-02B: protects both workspaces on local-only conflict, 20-plan cap, interrupted merge, failed upload, and empty promotion', async () => {
    const emptyQuota = {
      status: 'active' as const,
      remaining_plans: 3,
      reserved_plans: 0,
      period_end: new Date(Date.now() + 20 * 86_400_000).toISOString(),
      cancel_at_period_end: false,
      has_active_cloud_data: false,
      active_plan_activated_at: null,
    };

    const uid = 'u-hc02b-local';
    const scope = `users/${uid}` as const;
    await clearWorkspace('guest');
    await clearWorkspace(scope);

    const accountPlan = makePlan('Account Unsynced Plan');
    await saveConfirmedIntake(scope, sampleIntake);
    await saveAndActivatePlan(scope, accountPlan);
    await saveExerciseLog({
      scope,
      planId: accountPlan.id,
      weekNumber: 1,
      exerciseId: accountPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '225', reps: '5' }],
      updatedAt: new Date().toISOString(),
    });
    const acctProf = (await getProfile(scope))!;
    await enqueueProfileSync(uid, acctProf);

    const guestPlan = makePlan('Guest Local Plan');
    await saveConfirmedIntake('guest', sampleIntake);
    await saveAndActivatePlan('guest', guestPlan);
    await saveExerciseLog({
      scope: 'guest',
      planId: guestPlan.id,
      weekNumber: 1,
      exerciseId: guestPlan.weeks[0].sessions[0].exercises[0].exerciseId,
      sets: [{ setNumber: 1, weight: '135', reps: '10' }],
      updatedAt: new Date().toISOString(),
    });

    const conflict = await resolvePostSignInWorkspace(
      uid,
      {},
      {
        getQuotaStatus: async () => emptyQuota,
        reconcile: async () => ({ status: 'active', cached: true }),
        fetchCloudSnapshot: async () => ({ profile: null, plans: [] }),
      }
    );
    expect(conflict).toMatchObject({ kind: 'ready' });
    expect((await listPlans(scope)).map((p) => p.programName)).toEqual(['Account Unsynced Plan']);
    expect((await listPlans('guest')).map((p) => p.programName)).toEqual(['Guest Local Plan']);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(1);
    expect(await listScopeExerciseLogs('guest')).toHaveLength(1);

    await applyMergeChoice(
      uid,
      'keep_cloud',
      {
        flush: async () => {
          throw new Error('network down');
        },
      },
      'local_account'
    );
    const mergedPlans = await listPlans(scope);
    expect(mergedPlans.map((p) => p.programName).sort()).toEqual([
      'Account Unsynced Plan',
      'Guest Local Plan',
    ]);
    expect(await listScopeExerciseLogs(scope)).toHaveLength(2);
    expect((await listOutbox(scope)).filter((e) => e.status === 'pending')).toHaveLength(2);
    expect(await listPlans('guest')).toHaveLength(0);

    const fullUid = 'u-hc02b-full';
    const fullScope = `users/${fullUid}` as const;
    await clearWorkspace('guest');
    await clearWorkspace(fullScope);
    await saveConfirmedIntake(fullScope, sampleIntake);
    for (let i = 0; i < 20; i++) {
      await saveAndActivatePlan(fullScope, makePlan(`Full Plan ${i}`));
    }
    await saveConfirmedIntake('guest', sampleIntake);
    await saveAndActivatePlan('guest', makePlan('Overflow Guest Plan'));

    await expect(
      applyMergeChoice(fullUid, 'keep_cloud', { flush: vi.fn() }, 'local_account')
    ).rejects.toThrow(/20-plan limit/i);
    expect(await listPlans(fullScope)).toHaveLength(20);
    expect((await listPlans('guest'))[0]?.programName).toBe('Overflow Guest Plan');

    const intUid = 'u-hc02b-interrupt';
    await expect(
      applyMergeChoice(intUid, 'keep_cloud', {
        fetchCloudSnapshot: async () => {
          throw new Error('connection reset');
        },
        flush: vi.fn(),
      })
    ).rejects.toThrow(/connection reset/i);
    expect((await listPlans('guest'))[0]?.programName).toBe('Overflow Guest Plan');

    const freshUid = 'u-hc02b-empty-acct';
    const freshScope = `users/${freshUid}` as const;
    await clearWorkspace(freshScope);
    const noPromote = await resolvePostSignInWorkspace(
      freshUid,
      {},
      {
        getQuotaStatus: async () => emptyQuota,
        reconcile: async () => ({ status: 'active', cached: true }),
        fetchCloudSnapshot: async () => ({ profile: null, plans: [] }),
      }
    );
    expect(noPromote.kind).toBe('ready');
    // B12-03: legacy guest data is never automatically promoted into a signed-in account
    expect(await listPlans(freshScope)).toHaveLength(0);
    expect((await listPlans('guest'))[0]?.programName).toBe('Overflow Guest Plan');
  });

  it('HC-02B follow-up: preserves archived guest plan, active guest plan, and guest preview on both cloud merge choices with failed upload', async () => {
    const cloudPlan = makePlan('Cloud Account Plan');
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
          sync_version: 3,
          schema_version: 1,
          plan_data: cloudPlan as unknown as Record<string, unknown>,
          created_at: cloudPlan.createdAt,
          updated_at: cloudPlan.updatedAt,
        },
      ],
    };

    const seedGuestWithArchiveAndPreview = async () => {
      await clearWorkspace('guest');
      const archivedGuest = makePlan('Guest Archived Plan');
      const activeGuest = makePlan('Guest Active Plan');
      await saveConfirmedIntake('guest', sampleIntake);
      await saveAndActivatePlan('guest', archivedGuest);
      await saveAndActivatePlan('guest', activeGuest);
      await setPendingPreview({
        scope: 'guest',
        blueprint: {
          programName: 'Guest Preview Program',
          phases: [
            {
              startWeek: 1,
              endWeek: 2,
              phaseName: 'Base',
              sessions: [1, 2, 3].map((d) => ({
                dayNumber: d,
                focusLabel: `Day ${d}`,
                exercises: [
                  { name: 'Squat', sets: 3, repRange: '8-10', restSeconds: 120, progressionNote: 'Add 5 lbs.' },
                  { name: 'Bench', sets: 3, repRange: '8-10', restSeconds: 120, progressionNote: 'Add 5 lbs.' },
                ],
              })),
            },
            {
              startWeek: 3,
              endWeek: 4,
              phaseName: 'Peak',
              sessions: [1, 2, 3].map((d) => ({
                dayNumber: d,
                focusLabel: `Day ${d}`,
                exercises: [
                  { name: 'Squat', sets: 4, repRange: '6-8', restSeconds: 150, progressionNote: 'Add 5 lbs.' },
                  { name: 'Bench', sets: 4, repRange: '6-8', restSeconds: 150, progressionNote: 'Add 5 lbs.' },
                ],
              })),
            },
          ],
        },
        intake: sampleIntake,
        origin: 'pro_ai',
        createdAt: new Date().toISOString(),
      });
      return { archivedGuest, activeGuest };
    };

    const uidLocal = 'u-hc02b-keep-local-full';
    const scopeLocal = `users/${uidLocal}` as const;
    await clearWorkspace(scopeLocal);
    const g1 = await seedGuestWithArchiveAndPreview();
    await applyMergeChoice(uidLocal, 'keep_local', {
      fetchCloudSnapshot: async () => cloudSnap,
      flush: async () => {
        throw new Error('upload offline');
      },
    });
    const localPlansAfter = await listPlans(scopeLocal);
    expect(localPlansAfter.find((p) => p.status === 'active')?.id).toBe(g1.activeGuest.id);
    expect(localPlansAfter.map((p) => p.programName).sort()).toEqual([
      'Cloud Account Plan',
      'Guest Active Plan',
      'Guest Archived Plan',
    ]);
    const localOutbox = await listOutbox(scopeLocal);
    expect(localOutbox.some((e) => e.opType === 'activate_plan' && e.payload.planId === g1.activeGuest.id)).toBe(true);
    expect(localOutbox.some((e) => e.opType === 'upsert_plan' && e.payload.planId === g1.archivedGuest.id)).toBe(true);
    expect((await getPendingPreview(scopeLocal))?.blueprint.programName).toBe('Guest Preview Program');
    expect(await listPlans('guest')).toHaveLength(0);

    const outboxCountBeforeRetry = localOutbox.length;
    await applyMergeChoice(uidLocal, 'keep_local', {
      fetchCloudSnapshot: async () => cloudSnap,
      flush: async () => undefined,
    });
    expect(await listOutbox(scopeLocal)).toHaveLength(outboxCountBeforeRetry);

    const uidCloud = 'u-hc02b-keep-cloud-full';
    const scopeCloud = `users/${uidCloud}` as const;
    await clearWorkspace(scopeCloud);
    const g2 = await seedGuestWithArchiveAndPreview();
    await applyMergeChoice(uidCloud, 'keep_cloud', {
      fetchCloudSnapshot: async () => cloudSnap,
      flush: async () => {
        throw new Error('upload offline');
      },
    });
    const cloudPlansAfter = await listPlans(scopeCloud);
    expect(cloudPlansAfter.find((p) => p.status === 'active')?.id).toBe(cloudPlan.id);
    expect(cloudPlansAfter.map((p) => p.programName).sort()).toEqual([
      'Cloud Account Plan',
      'Guest Active Plan',
      'Guest Archived Plan',
    ]);
    const cloudOutbox = await listOutbox(scopeCloud);
    expect(cloudOutbox.some((e) => e.opType === 'upsert_plan' && e.payload.planId === g2.activeGuest.id)).toBe(true);
    expect(cloudOutbox.some((e) => e.opType === 'upsert_plan' && e.payload.planId === g2.archivedGuest.id)).toBe(true);
    expect((await getPendingPreview(scopeCloud))?.blueprint.programName).toBe('Guest Preview Program');
    expect(await listPlans('guest')).toHaveLength(0);

    const uidConflict = 'u-hc02b-preview-conflict';
    const scopeConflict = `users/${uidConflict}` as const;
    await clearWorkspace(scopeConflict);
    await seedGuestWithArchiveAndPreview();
    await saveConfirmedIntake(scopeConflict, sampleIntake);
    await saveAndActivatePlan(scopeConflict, makePlan('Account Local Plan'));
    await setPendingPreview({
      scope: scopeConflict,
      blueprint: {
        programName: 'Account Preview Program',
        phases: [
          {
            startWeek: 1,
            endWeek: 2,
            phaseName: 'Base',
            sessions: [1, 2, 3].map((d) => ({
              dayNumber: d,
              focusLabel: `Day ${d}`,
              exercises: [
                { name: 'Deadlift', sets: 3, repRange: '5-8', restSeconds: 150, progressionNote: 'Add 5 lbs.' },
                { name: 'Row', sets: 3, repRange: '8-10', restSeconds: 90, progressionNote: 'Add 5 lbs.' },
              ],
            })),
          },
          {
            startWeek: 3,
            endWeek: 4,
            phaseName: 'Peak',
            sessions: [1, 2, 3].map((d) => ({
              dayNumber: d,
              focusLabel: `Day ${d}`,
              exercises: [
                { name: 'Deadlift', sets: 4, repRange: '3-5', restSeconds: 180, progressionNote: 'Add 5 lbs.' },
                { name: 'Row', sets: 4, repRange: '8-10', restSeconds: 90, progressionNote: 'Add 5 lbs.' },
              ],
            })),
          },
        ],
      },
      intake: sampleIntake,
      origin: 'free_copy_paste',
      createdAt: new Date().toISOString(),
    });

    await expect(
      applyMergeChoice(uidConflict, 'keep_local', { flush: vi.fn() }, 'local_account')
    ).rejects.toThrow(/unsaved plan preview/i);
    expect((await getPendingPreview(scopeConflict))?.blueprint.programName).toBe('Account Preview Program');
    expect((await getPendingPreview('guest'))?.blueprint.programName).toBe('Guest Preview Program');

    await clearWorkspace(scopeConflict);
    await seedGuestWithArchiveAndPreview();
    await expect(
      applyMergeChoice(uidConflict, 'keep_cloud', {
        fetchCloudSnapshot: async () => {
          await saveConfirmedIntake('guest', { ...sampleIntake, weightKg: 101 });
          return cloudSnap;
        },
        flush: vi.fn(),
      })
    ).rejects.toMatchObject({
      name: 'CloudRestoreBlockedError',
      reason: 'concurrent_local_edit',
    });
    expect((await getProfile('guest'))?.intake?.weightKg).toBe(101);
    expect(await listPlans('guest')).toHaveLength(2);

    const uidDraft = 'u-hc02b-drafts';
    const scopeDraft = `users/${uidDraft}` as const;
    await clearWorkspace('guest');
    await clearWorkspace(scopeDraft);
    await saveConfirmedIntake(scopeDraft, sampleIntake);
    await saveIntakeDraft(scopeDraft, { ...sampleIntake, weightKg: 77 });
    await saveConfirmedIntake('guest', sampleIntake);
    await saveIntakeDraft('guest', { ...sampleIntake, weightKg: 88 });
    await expect(
      applyMergeChoice(uidDraft, 'keep_local', { flush: vi.fn() }, 'local_account')
    ).rejects.toThrow(/unfinished setup drafts/i);

    await clearWorkspace(scopeDraft);
    await saveConfirmedIntake(scopeDraft, sampleIntake);
    await applyMergeChoice(uidDraft, 'keep_cloud', { flush: vi.fn() }, 'local_account');
    expect((await getProfile(scopeDraft))?.intakeDraft?.weightKg).toBe(88);
    expect(await listOutbox(scopeDraft)).toHaveLength(1);

    const uidProfOnly = 'u-hc02b-prof-only';
    const scopeProfOnly = `users/${uidProfOnly}` as const;
    await clearWorkspace('guest');
    await clearWorkspace(scopeProfOnly);
    await saveConfirmedIntake('guest', { ...sampleIntake, weightKg: 84 });
    await saveConfirmedIntake(scopeProfOnly, sampleIntake);
    await applyMergeChoice(uidProfOnly, 'keep_local', { flush: vi.fn() }, 'local_account');
    expect((await getProfile(scopeProfOnly))?.intake?.weightKg).toBe(84);
    expect((await listOutbox(scopeProfOnly))[0]?.opType).toBe('upsert_profile');

    const uidPend = 'u-hc02b-acct-pending';
    const scopePend = `users/${uidPend}` as const;
    await clearWorkspace('guest');
    await clearWorkspace(scopePend);
    await saveConfirmedIntake('guest', sampleIntake);
    const pAcct = await saveConfirmedIntake(scopePend, sampleIntake);
    await enqueueProfileSync(uidPend, pAcct);
    await expect(
      applyMergeChoice(uidPend, 'keep_cloud', {
        fetchCloudSnapshot: async () => cloudSnap,
        flush: vi.fn(),
      })
    ).rejects.toMatchObject({
      name: 'CloudRestoreBlockedError',
      reason: 'pending_local_changes',
    });
  });

  it('HC-02B second review: preserves device-only account draft and defers device-only archived account plan', async () => {
    const cloudPlan = makePlan('Cloud Match Plan');
    const cloudSnap = {
      profile: {
        active_plan_id: cloudPlan.id,
        sync_version: 4,
        profile_data: { intake: { ...sampleIntake, weightKg: 80 } },
        updated_at: new Date().toISOString(),
      },
      plans: [
        {
          id: cloudPlan.id,
          origin: 'pro_ai' as const,
          status: 'active' as const,
          sync_version: 4,
          schema_version: 1,
          plan_data: cloudPlan as unknown as Record<string, unknown>,
          created_at: cloudPlan.createdAt,
          updated_at: cloudPlan.updatedAt,
        },
      ],
    };

    for (const choice of ['keep_local', 'keep_cloud'] as const) {
      const uid = `u-hc02b-draft-${choice}`;
      const scope = `users/${uid}` as const;
      await clearWorkspace('guest');
      await clearWorkspace(scope);
      await saveConfirmedIntake(scope, { ...sampleIntake, weightKg: 80 });
      await saveAndActivatePlan(scope, cloudPlan);
      await saveIntakeDraft(scope, { ...sampleIntake, weightKg: 95 });
      await saveConfirmedIntake('guest', { ...sampleIntake, weightKg: 80 });
      await saveAndActivatePlan('guest', makePlan(`Guest Plan ${choice}`));

      await applyMergeChoice(uid, choice, {
        fetchCloudSnapshot: async () => cloudSnap,
        flush: vi.fn(),
      });

      const profAfter = await getProfile(scope);
      expect(profAfter?.intakeDraft?.weightKg).toBe(95);
      expect(await listPlans('guest')).toHaveLength(0);
      expect(await listPlans(scope)).toHaveLength(2);
    }

    for (const choice of ['keep_local', 'keep_cloud'] as const) {
      const uid = `u-hc02b-devonly-${choice}`;
      const scope = `users/${uid}` as const;
      await clearWorkspace('guest');
      await clearWorkspace(scope);
      const localOnlyArchive = makePlan('Device Only Archived Plan');
      await saveConfirmedIntake(scope, sampleIntake);
      await saveAndActivatePlan(scope, localOnlyArchive);
      await saveAndActivatePlan(scope, cloudPlan);
      await saveConfirmedIntake('guest', sampleIntake);
      await saveAndActivatePlan('guest', makePlan('Guest Pending Plan'));

      await expect(
        applyMergeChoice(uid, choice, {
          fetchCloudSnapshot: async () => cloudSnap,
          flush: vi.fn(),
        })
      ).rejects.toThrow(/not in your cloud backup/i);

      expect((await listPlans(scope)).map((p) => p.programName).sort()).toEqual([
        'Cloud Match Plan',
        'Device Only Archived Plan',
      ]);
      expect((await listPlans('guest')).map((p) => p.programName)).toEqual(['Guest Pending Plan']);
      expect(await listOutbox(scope)).toHaveLength(0);
    }
  });

  it('HC-02B second review: rolls back cleanly on DataCloneError and transaction abort during outbox queuing', async () => {
    const cloudPlan = makePlan('Cloud Base Plan');
    const cloudSnap = {
      profile: {
        active_plan_id: cloudPlan.id,
        sync_version: 2,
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

    const runInterruptedCase = async (
      uid: string,
      mode: 'data_clone' | 'tx_abort'
    ) => {
      const scope = `users/${uid}` as const;
      await clearWorkspace('guest');
      await clearWorkspace(scope);
      await saveConfirmedIntake(scope, sampleIntake);
      await saveAndActivatePlan(scope, cloudPlan);

      const guest1 = makePlan('Guest One');
      const guest2 = makePlan('Guest Two');
      await saveConfirmedIntake('guest', sampleIntake);
      await saveAndActivatePlan('guest', guest1);
      await saveAndActivatePlan('guest', guest2);

      const preAccountPlans = (await listPlans(scope)).map((p) => p.id).sort();
      const preGuestPlans = (await listPlans('guest')).map((p) => p.id).sort();
      const preOutbox = await listOutbox(scope);

      const originalAdd = IDBObjectStore.prototype.add;
      let outboxAddCount = 0;
      IDBObjectStore.prototype.add = function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey
      ) {
        if (this.name === 'outbox') {
          outboxAddCount += 1;
          if (outboxAddCount === 2) {
            if (mode === 'data_clone') {
              throw new DOMException('Simulated DataCloneError', 'DataCloneError');
            }
            this.transaction?.abort();
            throw new DOMException('Transaction aborted', 'AbortError');
          }
        }
        return originalAdd.call(this, value, key);
      };

      const flushSpy = vi.fn();
      try {
        await expect(
          applyMergeChoice(uid, 'keep_cloud', {
            fetchCloudSnapshot: async () => cloudSnap,
            flush: flushSpy,
          })
        ).rejects.toThrow(
          mode === 'data_clone' ? /DataCloneError/i : /aborted/i
        );
      } finally {
        IDBObjectStore.prototype.add = originalAdd;
      }

      expect(flushSpy).not.toHaveBeenCalled();
      expect((await listPlans(scope)).map((p) => p.id).sort()).toEqual(preAccountPlans);
      expect((await listPlans('guest')).map((p) => p.id).sort()).toEqual(preGuestPlans);
      expect(await listOutbox(scope)).toEqual(preOutbox);

      const retryFlush = vi.fn();
      await applyMergeChoice(uid, 'keep_cloud', {
        fetchCloudSnapshot: async () => cloudSnap,
        flush: retryFlush,
      });
      expect(retryFlush).toHaveBeenCalledTimes(1);
      expect(await listPlans('guest')).toHaveLength(0);
      expect(await listPlans(scope)).toHaveLength(3);
      const outboxAfter = await listOutbox(scope);
      expect(outboxAfter).toHaveLength(2);
      expect(
        outboxAfter.map((e) => e.payload.planId).sort()
      ).toEqual([guest1.id, guest2.id].sort());
    };

    await runInterruptedCase('u-hc02b-dataclone', 'data_clone');
    await runInterruptedCase('u-hc02b-txabort', 'tx_abort');
  });

  it('Issue #7: rejects empty Turnstile tokens and recovers from failed script load on retry', async () => {
    await expect(signInWithTurnstile('a@b.com', 'Password123!', '')).rejects.toThrow(
      /human verification/i
    );
    await expect(signUpWithTurnstile('a@b.com', 'Password123!', '   ')).rejects.toThrow(
      /human verification/i
    );
    await expect(resendSignupConfirmation('a@b.com', '')).rejects.toThrow(/human verification/i);
    await expect(sendPasswordResetEmail('a@b.com', '  ')).rejects.toThrow(/human verification/i);

    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'site-key-test');
    const origOnLine = navigator.onLine;
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    try {
      resetTurnstileLoaderForTests();
      expect(await loadTurnstileScript()).toBe(false);
      expect(document.querySelector('script[data-block12-turnstile]')).toBeNull();

      Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
      resetTurnstileLoaderForTests();

      const firstLoad = loadTurnstileScript();
      const firstScript = document.querySelector(
        'script[data-block12-turnstile]'
      ) as HTMLScriptElement;
      expect(firstScript).toBeTruthy();
      firstScript.onerror?.(new Event('error'));
      await expect(firstLoad).rejects.toThrow(/unable to load human verification/i);
      expect(document.querySelector('script[data-block12-turnstile]')).toBeNull();

      const secondLoad = loadTurnstileScript();
      const secondScript = document.querySelector(
        'script[data-block12-turnstile]'
      ) as HTMLScriptElement;
      expect(secondScript).toBeTruthy();
      window.turnstile = {
        render: () => 'w-1',
        reset: () => undefined,
      };
      secondScript.onload?.(new Event('load'));
      expect(await secondLoad).toBe(true);
    } finally {
      delete window.turnstile;
      document.querySelector('script[data-block12-turnstile]')?.remove();
      Object.defineProperty(navigator, 'onLine', { value: origOnLine, configurable: true });
      vi.unstubAllEnvs();
    }
  });

  it('R1-03: rejects HTTP 200 malformed/unsupported reconciliation responses via real stripeClient parser instead of falling back to active', async () => {
    const activeQuota = {
      status: 'active' as const,
      remaining_plans: 3,
      reserved_plans: 0,
      period_end: '2027-01-28T12:00:00.000Z',
      cancel_at_period_end: false,
      has_active_cloud_data: false,
      active_plan_activated_at: null,
    };

    const invalidResponses: Array<() => Response> = [
      () => new Response(JSON.stringify({ status: 'checkout_pending', cached: false }), { status: 200 }),
      () => new Response(JSON.stringify({ status: 'fictional_unknown', cached: false }), { status: 200 }),
      () => new Response(JSON.stringify({ cached: false }), { status: 200 }),
      () => new Response(JSON.stringify({ status: null, cached: false }), { status: 200 }),
      () => new Response('not valid json', { status: 200 }),
      () => new Response('[]', { status: 200 }),
    ];

    for (const makeResp of invalidResponses) {
      const snapshotSpy = vi.fn(async () => ({ profile: null, plans: [] }));
      const res = await resolvePostSignInWorkspace(
        'u-r1-03',
        { reconcile: true },
        {
          getQuotaStatus: async () => activeQuota,
          reconcile: () =>
            reconcileSubscription(undefined, {
              getAccessToken: async () => 'tok',
              supabaseUrl: 'https://test.supabase.co',
              anonKey: 'anon',
              fetchImpl: async () => makeResp(),
            }),
          fetchCloudSnapshot: snapshotSpy,
        }
      );
      expect(res.kind).toBe('unverified');
      expect(snapshotSpy).toHaveBeenCalledTimes(0);
    }

    const resNetworkFallback = await resolvePostSignInWorkspace(
      'u-r1-03-net',
      { reconcile: true },
      {
        getQuotaStatus: async () => activeQuota,
        reconcile: () =>
          reconcileSubscription(undefined, {
            getAccessToken: async () => 'tok',
            supabaseUrl: 'https://test.supabase.co',
            anonKey: 'anon',
            fetchImpl: async () => {
              throw new TypeError('Failed to fetch');
            },
          }),
        fetchCloudSnapshot: async () => ({ profile: null, plans: [] }),
      }
    );
    expect(resNetworkFallback.kind).toBe('ready');

    let quotaCall = 0;
    const resRecovered = await resolvePostSignInWorkspace(
      'u-r1-03-rec',
      { reconcile: true },
      {
        getQuotaStatus: async () => {
          quotaCall += 1;
          return activeQuota;
        },
        reconcile: () =>
          reconcileSubscription(undefined, {
            getAccessToken: async () => 'tok',
            supabaseUrl: 'https://test.supabase.co',
            anonKey: 'anon',
            fetchImpl: async () =>
              new Response(JSON.stringify({ status: 'active', cached: false }), { status: 200 }),
          }),
        fetchCloudSnapshot: async () => ({ profile: null, plans: [] }),
      }
    );
    expect(quotaCall).toBe(2);
    expect(resRecovered.kind).toBe('ready');
  });

  it('R1-04: rejects malformed quota counts and invalid/empty timestamps while accepting valid PostgreSQL formats', () => {
    const base = {
      status: 'active',
      remaining_plans: 3,
      reserved_plans: 0,
      period_end: '2027-01-28T12:00:00.000Z',
      cancel_at_period_end: false,
      has_active_cloud_data: true,
      active_plan_activated_at: '2026-12-28T12:00:00.000Z',
    };

    expect(parseProQuotaStatus({ ...base, period_end: 'nonsense' })).toBeNull();
    expect(parseProQuotaStatus({ ...base, period_end: '' })).toBeNull();
    expect(parseProQuotaStatus({ ...base, period_end: '   ' })).toBeNull();
    expect(parseProQuotaStatus({ ...base, remaining_plans: 1e20 })).toBeNull();
    expect(parseProQuotaStatus({ ...base, reserved_plans: 1e20 })).toBeNull();
    expect(parseProQuotaStatus({ ...base, remaining_plans: 0, used_plans: 4 })?.used_plans).toBe(4);
    for (const used_plans of [null, 0, 1.5, -1, 1e20, '2']) {
      expect(parseProQuotaStatus({ ...base, used_plans, reserved_plans: 1 })).toBeNull();
    }
    expect(parseProQuotaStatus({ ...base, active_plan_activated_at: '' })).toBeNull();
    expect(parseProQuotaStatus({ ...base, active_plan_activated_at: '   ' })).toBeNull();
    expect(parseProQuotaStatus({ ...base, active_plan_activated_at: 'not-a-date' })).toBeNull();

    expect(
      parseProQuotaStatus({
        ...base,
        period_end: '2027-01-28 12:00:00+00',
        active_plan_activated_at: '2026-12-28 12:00:00.123456+00:00',
      })
    ).not.toBeNull();
    expect(
      parseProQuotaStatus({
        ...base,
        period_end: null,
        active_plan_activated_at: null,
      })
    ).not.toBeNull();
    expect(parseProQuotaStatus({ ...base, status: 'in_grace_period' })).not.toBeNull();
  });

  it('R2-02: rejects impossible calendar dates and invalid time/offset bounds while accepting valid leap years and PostgreSQL timestamps', () => {
    const base = {
      status: 'active',
      remaining_plans: 3,
      reserved_plans: 0,
      period_end: '2027-01-28T12:00:00.000Z',
      cancel_at_period_end: false,
      has_active_cloud_data: true,
      active_plan_activated_at: '2026-12-28T12:00:00.000Z',
    };

    const invalidDates = [
      '2026-02-30T12:00:00Z',
      '2026-02-29T12:00:00+00:00',
      '1900-02-29T12:00:00Z',
      '2026-04-31T12:00:00Z',
      '2026-00-10T12:00:00Z',
      '2026-13-01T12:00:00Z',
      '2026-01-00T12:00:00Z',
      '2026-01-32T12:00:00Z',
      '2026-01-01T24:00:00Z',
      '2026-01-01T12:60:00Z',
      '2026-01-01T12:00:00+24:00',
    ];

    for (const bad of invalidDates) {
      expect(parseProQuotaStatus({ ...base, period_end: bad }), `period_end=${bad}`).toBeNull();
      expect(
        parseProQuotaStatus({ ...base, active_plan_activated_at: bad }),
        `active_plan_activated_at=${bad}`
      ).toBeNull();
    }

    const validDates = [
      '2024-02-29T12:00:00Z',
      '2000-02-29T12:00:00Z',
      '2026-01-01T00:00:00Z',
      '2026-12-31T23:59:59.999Z',
      '2026-12-28 12:00:00+00',
      '2026-12-28 12:00:00.123456+00:00',
      '2026-12-28T12:00:00-05:30',
      null,
    ];

    for (const good of validDates) {
      expect(parseProQuotaStatus({ ...base, period_end: good }), `period_end=${good}`).not.toBeNull();
      expect(
        parseProQuotaStatus({ ...base, active_plan_activated_at: good }),
        `active_plan_activated_at=${good}`
      ).not.toBeNull();
    }
  });

  it('Sec183: startProCheckout and openCustomerPortal reject javascript:, non-HTTPS, credentialed, and non-Stripe redirect URLs', async () => {
    const unsafeUrls = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://checkout.stripe.com/c/pay/cs_123',
      'https://evil.example/checkout',
      'https://checkout.stripe.com.evil.example/c/pay/cs_123',
      'https://user:pass@checkout.stripe.com/c/pay/cs_123',
      '//checkout.stripe.com/c/pay/cs_123',
    ];
    for (const url of unsafeUrls) {
      const assignLocation = vi.fn();
      const deps = {
        getAccessToken: async () => 'tok',
        supabaseUrl: 'https://test.supabase.co',
        anonKey: 'anon',
        assignLocation,
        fetchImpl: async () => new Response(JSON.stringify({ url }), { status: 200 }),
      };
      await expect(startProCheckout(deps), `checkout:${url}`).rejects.toThrow(/redirect|url/i);
      await expect(openCustomerPortal(deps), `portal:${url}`).rejects.toThrow(/redirect|url/i);
      expect(assignLocation).not.toHaveBeenCalled();
    }

    const assignOk = vi.fn();
    const okDeps = (url: string) => ({
      getAccessToken: async () => 'tok',
      supabaseUrl: 'https://test.supabase.co',
      anonKey: 'anon',
      assignLocation: assignOk,
      fetchImpl: async () => new Response(JSON.stringify({ url }), { status: 200 }),
    });
    expect(await startProCheckout(okDeps('https://checkout.stripe.com/c/pay/cs_live_1'))).toBe(
      'https://checkout.stripe.com/c/pay/cs_live_1'
    );
    expect(await openCustomerPortal(okDeps('https://billing.stripe.com/p/session/bps_1'))).toBe(
      'https://billing.stripe.com/p/session/bps_1'
    );
    expect(assignOk).toHaveBeenCalledTimes(2);
  });
});
