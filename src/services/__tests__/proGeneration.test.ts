import { describe, expect, it, vi } from 'vitest';
import type { Blueprint } from '@block12/plan-schema';
import {
  getInFlightGeneration,
  getPendingPreview,
  setInFlightGeneration,
} from '../localWorkspace.ts';
import {
  generateProPlan,
  isGenerationInProgress,
  replayInFlightIfPresent,
  resetInFlightGeneration,
} from '../proGenerationService.ts';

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

const blueprint: Blueprint = {
  programName: 'Pro AI Plan',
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
            name: 'Back Squat',
            sets: 3,
            repRange: '8-10',
            restSeconds: 120,
            progressionNote: 'Add 5 lbs cleanly.',
          },
          {
            name: 'Bench Press',
            sets: 3,
            repRange: '8-10',
            restSeconds: 120,
            progressionNote: 'Add 5 lbs cleanly.',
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
            name: 'Back Squat',
            sets: 4,
            repRange: '5-7',
            restSeconds: 150,
            progressionNote: 'Add 5 lbs cleanly.',
          },
          {
            name: 'Bench Press',
            sets: 4,
            repRange: '5-7',
            restSeconds: 150,
            progressionNote: 'Add 5 lbs cleanly.',
          },
        ],
      })),
    },
  ],
};

describe('proGenerationService idempotency & in_flight recovery', () => {
  it('preserves in_flight_generation when offline and replays when online', async () => {
    const uid = 'u-gen';
    await setInFlightGeneration({
      scope: `users/${uid}`,
      idempotencyKey: 'idem-123',
      requestId: 'req-123',
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    // Offline preserves record without network call
    const offline = await replayInFlightIfPresent(uid, {
      isOnline: () => false,
      fetchImpl: vi.fn(),
    });
    expect(offline).toBeNull();
    expect(await getInFlightGeneration(`users/${uid}`)).toBeTruthy();

    // Online 409 in_flight poll then 200 writes pending_preview & clears in_flight
    let calls = 0;
    const outcome = await replayInFlightIfPresent(uid, {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon-key',
      getAccessToken: async () => 'jwt',
      isOnline: () => true,
      sleep: async () => {},
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(
            JSON.stringify({ error_code: 'in_flight', request_id: 'req-123' }),
            { status: 409, headers: { 'Retry-After': '1' } }
          );
        }
        return new Response(
          JSON.stringify({ blueprint, request_id: 'req-123', schema_version: 1 }),
          { status: 200 }
        );
      },
    });

    expect(outcome).toEqual({ ok: true, blueprint, requestId: 'req-123' });
    expect(await getInFlightGeneration(`users/${uid}`)).toBeUndefined();
    expect((await getPendingPreview(`users/${uid}`))?.origin).toBe('pro_ai');
  });

  it('mints fresh idempotency key on key_already_released and handles 429 quota_exhausted', async () => {
    const uid = 'u-gen-err';
    const rel = await generateProPlan(uid, sampleIntake, {
      customDeps: {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon',
        getAccessToken: async () => 'jwt',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              error_code: 'key_already_released',
              message: 'Retry needed',
              request_id: 'req-rel',
            }),
            { status: 409 }
          ),
      },
    });
    expect(rel.ok).toBe(false);
    expect(await getInFlightGeneration(`users/${uid}`)).toBeTruthy();

    const exhausted = await generateProPlan(uid, sampleIntake, {
      customDeps: {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon',
        getAccessToken: async () => 'jwt',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              error_code: 'quota_exhausted',
              message: '3/3 used',
              request_id: 'req-429',
            }),
            { status: 429 }
          ),
      },
    });
    expect(exhausted).toEqual({
      ok: false,
      errorCode: 'quota_exhausted',
      message: '3/3 used',
      requestId: 'req-429',
    });
    expect(await getInFlightGeneration(`users/${uid}`)).toBeUndefined();
    expect(isGenerationInProgress(uid)).toBe(false);

    // Concurrent generateProPlan + replayInFlightIfPresent share one HTTP fetch
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const fetchSpy = vi.fn().mockImplementation(async () => {
      await gate;
      return new Response(
        JSON.stringify({ blueprint, request_id: 'req-sf', schema_version: 1 }),
        { status: 200 }
      );
    });
    const sfUid = 'u-single-flight';
    const p1 = generateProPlan(sfUid, sampleIntake, {
      customDeps: {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon',
        getAccessToken: async () => 'jwt',
        fetchImpl: fetchSpy,
      },
    });
    // Wait a tick for IndexedDB write before calling replayInFlightIfPresent
    await new Promise((r) => setTimeout(r, 15));
    expect(isGenerationInProgress(sfUid)).toBe(true);
    const p2 = replayInFlightIfPresent(sfUid, {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon',
      getAccessToken: async () => 'jwt',
      isOnline: () => true,
      fetchImpl: fetchSpy,
    });
    releaseFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(r1.ok).toBe(true);
    expect(r2?.ok).toBe(true);

    await setInFlightGeneration({
      scope: `users/${sfUid}`,
      idempotencyKey: 'stale-k',
      requestId: 'stale-r',
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await resetInFlightGeneration(sfUid);
    expect(await getInFlightGeneration(`users/${sfUid}`)).toBeUndefined();
  });
});
