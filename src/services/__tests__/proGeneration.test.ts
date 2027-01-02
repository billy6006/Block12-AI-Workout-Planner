import { describe, expect, it, vi } from 'vitest';
import type { Blueprint } from '@block12/plan-schema';
import {
  clearInFlightGeneration,
  closeWorkspaceDb,
  getInFlightGeneration,
  getPendingPreview,
  setInFlightGeneration,
  setPendingPreview,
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
      endWeek: 2,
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
      startWeek: 3,
      endWeek: 4,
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

    const offline = await replayInFlightIfPresent(uid, {
      isOnline: () => false,
      fetchImpl: vi.fn(),
    });
    expect(offline).toBeNull();
    expect(await getInFlightGeneration(`users/${uid}`)).toBeTruthy();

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

describe('proGenerationService ambiguous 5xx retry safety (Issue #5 review condition)', () => {
  const baseDeps = {
    supabaseUrl: 'https://proj.supabase.co',
    anonKey: 'anon',
    getAccessToken: async () => 'jwt',
    isOnline: () => true,
    sleep: async () => {},
  };

  function seedRecord(uid: string, idempotencyKey: string, requestId: string) {
    return setInFlightGeneration({
      scope: `users/${uid}`,
      idempotencyKey,
      requestId,
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
  }

  it('preserves the in-flight record and original idempotency key on ambiguous HTTP 500', async () => {
    const uid = 'u-500-keep';
    await seedRecord(uid, 'idem-keep-500', 'req-keep-500');

    const outcome = await replayInFlightIfPresent(uid, {
      ...baseDeps,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error_code: 'internal_error',
            message: 'Internal server error.',
            request_id: 'req-keep-500',
          }),
          { status: 500 }
        ),
    });

    expect(outcome).toMatchObject({
      ok: false,
      errorCode: 'internal_error',
      stillInFlight: true,
      requestId: 'req-keep-500',
    });

    const record = await getInFlightGeneration(`users/${uid}`);
    expect(record).toBeTruthy();
    expect(record?.idempotencyKey).toBe('idem-keep-500');
    expect(record?.requestId).toBe('req-keep-500');
  });

  it('retries with the original key after a lost confirmation (commit succeeded server-side)', async () => {
    const uid = 'u-500-replay';
    await seedRecord(uid, 'idem-replay', 'req-replay');
    const sentKeys: Array<string | null> = [];

    let call = 0;
    const fetchImpl = async (
      _input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> => {
      call += 1;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      sentKeys.push(headers['Idempotency-Key'] ?? null);
      if (call === 1) {
        return new Response(
          JSON.stringify({
            error_code: 'internal_error',
            message: 'Internal server error.',
            request_id: 'req-replay',
          }),
          { status: 500 }
        );
      }
      return new Response(
        JSON.stringify({ blueprint, request_id: 'req-replay', schema_version: 1 }),
        { status: 200 }
      );
    };

    const first = await replayInFlightIfPresent(uid, { ...baseDeps, fetchImpl });
    expect(first).toMatchObject({ ok: false, stillInFlight: true });
    expect(await getInFlightGeneration(`users/${uid}`)).toBeTruthy();

    const second = await replayInFlightIfPresent(uid, { ...baseDeps, fetchImpl });
    expect(second).toEqual({ ok: true, blueprint, requestId: 'req-replay' });

    expect(sentKeys).toEqual(['idem-replay', 'idem-replay']);
    expect(await getInFlightGeneration(`users/${uid}`)).toBeUndefined();
  });

  it('clears the record on definitive server failures (ai_output_invalid 502)', async () => {
    const uid = 'u-502-clear';
    await seedRecord(uid, 'idem-502', 'req-502');

    const outcome = await replayInFlightIfPresent(uid, {
      ...baseDeps,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error_code: 'ai_output_invalid',
            message: 'AI output could not be parsed. No plan credit was used.',
            request_id: 'req-502',
          }),
          { status: 502 }
        ),
    });

    expect(outcome).toEqual({
      ok: false,
      errorCode: 'ai_output_invalid',
      message: 'AI output could not be parsed. No plan credit was used.',
      requestId: 'req-502',
    });
    expect(await getInFlightGeneration(`users/${uid}`)).toBeUndefined();
  });

  it('keeps a non-definitive 5xx (e.g. 504 without lease_expired code) as ambiguous', async () => {
    const uid = 'u-504-keep';
    await seedRecord(uid, 'idem-504', 'req-504');

    const outcome = await replayInFlightIfPresent(uid, {
      ...baseDeps,
      fetchImpl: async () =>
        new Response('Gateway timeout', { status: 504 }),
    });

    expect(outcome).toMatchObject({
      ok: false,
      errorCode: 'generation_failed',
      stillInFlight: true,
    });
    const record = await getInFlightGeneration(`users/${uid}`);
    expect(record?.idempotencyKey).toBe('idem-504');
  });
});

describe('proGenerationService intake-bound in-flight reuse (Issue #6)', () => {
  it('reuses the in-flight key for the same answers even with different key order', async () => {
    const uid = 'u-canon-reuse';
    await setInFlightGeneration({
      scope: `users/${uid}`,
      idempotencyKey: 'idem-canon-seed',
      requestId: 'req-canon-seed',
      intake: {
        weightKg: 80,
        equipment: ['full_gym' as const],
        sessionLengthMinutes: 30 as const,
        trainingDaysPerWeek: 3,
        experienceLevel: 'intermediate' as const,
        primaryGoal: 'muscle_gain' as const,
        displayUnits: 'imperial' as const,
        heightCm: 178,
        biologicalSex: 'male' as const,
      },
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    const sentKeys: Array<string | null> = [];
    const outcome = await generateProPlan(uid, sampleIntake, {
      customDeps: {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon',
        getAccessToken: async () => 'jwt',
        fetchImpl: async (_input, init) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          sentKeys.push(headers['Idempotency-Key'] ?? null);
          return new Response(
            JSON.stringify({ blueprint, request_id: 'req-canon-seed', schema_version: 1 }),
            { status: 200 }
          );
        },
      },
    });

    expect(outcome).toEqual({ ok: true, blueprint, requestId: 'req-canon-seed' });
    expect(sentKeys).toEqual(['idem-canon-seed']);
  });

  it('mints a fresh key when the stored in-flight record has different intake answers', async () => {
    const uid = 'u-intake-changed';
    await setInFlightGeneration({
      scope: `users/${uid}`,
      idempotencyKey: 'idem-stale-95kg',
      requestId: 'req-stale-95kg',
      intake: { ...sampleIntake, weightKg: 95 },
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    const sentKeys: Array<string | null> = [];
    const outcome = await generateProPlan(uid, sampleIntake, {
      customDeps: {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon',
        getAccessToken: async () => 'jwt',
        fetchImpl: async (_input, init) => {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          sentKeys.push(headers['Idempotency-Key'] ?? null);
          return new Response(
            JSON.stringify({ blueprint, request_id: 'req-fresh', schema_version: 1 }),
            { status: 200 }
          );
        },
      },
    });

    expect(outcome.ok).toBe(true);
    expect(sentKeys).toHaveLength(1);
    expect(sentKeys[0]).not.toBe('idem-stale-95kg');
    const record = await getInFlightGeneration(`users/${uid}`);
    expect(record).toBeUndefined();
  });

  it('clears the in-flight record on server 409 intake_changed / replay_expired', async () => {
    for (const [code, status] of [
      ['intake_changed', 409],
      ['replay_expired', 409],
    ] as const) {
      const uid = `u-clear-${code}`;
      await setInFlightGeneration({
        scope: `users/${uid}`,
        idempotencyKey: `idem-clear-${code}`,
        requestId: `req-clear-${code}`,
        intake: sampleIntake,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      });

      const outcome = await replayInFlightIfPresent(uid, {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon',
        getAccessToken: async () => 'jwt',
        isOnline: () => true,
        sleep: async () => {},
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              error_code: code,
              message: 'Intake answers changed for this idempotency key.',
              request_id: `req-clear-${code}`,
            }),
            { status }
          ),
      });

      expect(outcome).toMatchObject({ ok: false, errorCode: code });
      expect(await getInFlightGeneration(`users/${uid}`)).toBeUndefined();
    }
  });

  it('serializes concurrent different-intake requests and never shares stale results or previews', async () => {
    const uid = 'u-concurrent-intake';

    let releaseFirst!: () => void;
    const gateFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    let firstSettled = false;
    const dispatchOrder: Array<{
      key: string | null;
      weightKg: number;
      firstSettled: boolean;
    }> = [];

    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          intake: { weightKg: number };
        };
        dispatchOrder.push({
          key: headers['Idempotency-Key'] ?? null,
          weightKg: body.intake.weightKg,
          firstSettled,
        });
        if (body.intake.weightKg === 80) {
          await gateFirst;
          return new Response(
            JSON.stringify({ blueprint, request_id: 'req-first', schema_version: 1 }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ blueprint, request_id: 'req-second', schema_version: 1 }),
          { status: 200 }
        );
      }
    );

    const baseDeps = {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon',
      getAccessToken: async () => 'jwt',
      isOnline: () => true,
      sleep: async () => {},
    };

    const p1 = generateProPlan(uid, sampleIntake, { customDeps: { ...baseDeps, fetchImpl: fetchSpy } });
    void p1.then(() => {
      firstSettled = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(isGenerationInProgress(uid)).toBe(true);

    const p2 = generateProPlan(uid, { ...sampleIntake, weightKg: 95 }, {
      customDeps: { ...baseDeps, fetchImpl: fetchSpy },
    });

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;
    expect(r1.requestId).toBe('req-first');
    expect(r2.requestId).toBe('req-second');

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(dispatchOrder).toHaveLength(2);
    expect(dispatchOrder[0].weightKg).toBe(80);
    expect(dispatchOrder[0].firstSettled).toBe(false);
    expect(dispatchOrder[1].weightKg).toBe(95);
    expect(dispatchOrder[1].firstSettled).toBe(true);
    const keys = dispatchOrder.map((entry) => entry.key);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBeTruthy();
    expect(new Set(keys).size).toBe(2);

    const preview = await getPendingPreview(`users/${uid}`);
    expect(preview?.intake.weightKg).toBe(95);

    await resetInFlightGeneration(uid);
  });

  it('preserves the second generation recovery record on ambiguous HTTP 500 after the first succeeds', async () => {
    const uid = 'u-second-500';
    let releaseFirst!: () => void;
    const gateFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const sentRequests: Array<{ key: string | null; weightKg: number }> = [];
    const baseDeps = {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon',
      getAccessToken: async () => 'jwt',
      isOnline: () => true,
      sleep: async () => {},
    };

    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          intake: { weightKg: number };
        };
        sentRequests.push({
          key: headers['Idempotency-Key'] ?? null,
          weightKg: body.intake.weightKg,
        });
        if (body.intake.weightKg === 80) {
          await gateFirst;
          return new Response(
            JSON.stringify({ blueprint, request_id: 'req-first', schema_version: 1 }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            error_code: 'internal_error',
            message: 'Internal server error.',
            request_id: 'req-second',
          }),
          { status: 500 }
        );
      }
    );

    const p1 = generateProPlan(uid, sampleIntake, {
      customDeps: { ...baseDeps, fetchImpl: fetchSpy },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(isGenerationInProgress(uid)).toBe(true);
    const firstRecord = await getInFlightGeneration(`users/${uid}`);
    expect(firstRecord?.intake.weightKg).toBe(80);
    const firstKey = firstRecord?.idempotencyKey;
    expect(firstKey).toBeTruthy();

    const p2 = generateProPlan(uid, { ...sampleIntake, weightKg: 95 }, {
      customDeps: { ...baseDeps, fetchImpl: fetchSpy },
    });
    await new Promise((r) => setTimeout(r, 15));
    const stillFirstRecord = await getInFlightGeneration(`users/${uid}`);
    expect(stillFirstRecord?.idempotencyKey).toBe(firstKey);
    expect(stillFirstRecord?.intake.weightKg).toBe(80);

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toEqual({ ok: true, blueprint, requestId: 'req-first' });
    expect(r2).toMatchObject({
      ok: false,
      errorCode: 'internal_error',
      stillInFlight: true,
      requestId: 'req-second',
    });

    expect(sentRequests).toHaveLength(2);
    expect(sentRequests[0].weightKg).toBe(80);
    expect(sentRequests[1].weightKg).toBe(95);
    const secondKey = sentRequests[1].key;
    expect(secondKey).toBeTruthy();
    expect(secondKey).not.toBe(firstKey);

    const survivingRecord = await getInFlightGeneration(`users/${uid}`);
    expect(survivingRecord).toBeTruthy();
    expect(survivingRecord?.idempotencyKey).toBe(secondKey);
    expect(survivingRecord?.intake.weightKg).toBe(95);

    const replaySent: Array<{ key: string | null; weightKg: number }> = [];
    const replayOutcome = await replayInFlightIfPresent(uid, {
      ...baseDeps,
      fetchImpl: async (_input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          intake: { weightKg: number };
        };
        replaySent.push({
          key: headers['Idempotency-Key'] ?? null,
          weightKg: body.intake.weightKg,
        });
        return new Response(
          JSON.stringify({ blueprint, request_id: 'req-second', schema_version: 1 }),
          { status: 200 }
        );
      },
    });

    expect(replayOutcome).toEqual({ ok: true, blueprint, requestId: 'req-second' });
    expect(replaySent).toEqual([{ key: secondKey, weightKg: 95 }]);
    expect((await getPendingPreview(`users/${uid}`))?.intake.weightKg).toBe(95);
    expect(await getInFlightGeneration(`users/${uid}`)).toBeUndefined();
  });

  it('deduplicates simultaneous replayInFlightIfPresent and generateProPlan for identical intake with the original key', async () => {
    const baseDeps = {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon',
      getAccessToken: async () => 'jwt',
      isOnline: () => true,
      sleep: async () => {},
    };

    const uid = 'u-replay-gen-race';
    await setInFlightGeneration({
      scope: `users/${uid}`,
      idempotencyKey: 'idem-seeded-race',
      requestId: 'req-seeded-race',
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    const sentKeys: Array<string | null> = [];
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        sentKeys.push(headers['Idempotency-Key'] ?? null);
        return new Response(
          JSON.stringify({ blueprint, request_id: 'req-seeded-race', schema_version: 1 }),
          { status: 200 }
        );
      }
    );

    const [replayOutcome, genOutcome] = await Promise.all([
      replayInFlightIfPresent(uid, { ...baseDeps, fetchImpl: fetchSpy }),
      generateProPlan(uid, sampleIntake, { customDeps: { ...baseDeps, fetchImpl: fetchSpy } }),
    ]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sentKeys).toEqual(['idem-seeded-race']);
    expect(replayOutcome).toEqual({ ok: true, blueprint, requestId: 'req-seeded-race' });
    expect(genOutcome).toEqual({ ok: true, blueprint, requestId: 'req-seeded-race' });
    expect(await getInFlightGeneration(`users/${uid}`)).toBeUndefined();
    expect(isGenerationInProgress(uid)).toBe(false);

    const uidRev = 'u-gen-replay-race';
    await setInFlightGeneration({
      scope: `users/${uidRev}`,
      idempotencyKey: 'idem-seeded-race-rev',
      requestId: 'req-seeded-race-rev',
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    const sentKeysRev: Array<string | null> = [];
    const fetchSpyRev = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        sentKeysRev.push(headers['Idempotency-Key'] ?? null);
        return new Response(
          JSON.stringify({ blueprint, request_id: 'req-seeded-race-rev', schema_version: 1 }),
          { status: 200 }
        );
      }
    );

    const [genOutcomeRev, replayOutcomeRev] = await Promise.all([
      generateProPlan(uidRev, sampleIntake, {
        customDeps: { ...baseDeps, fetchImpl: fetchSpyRev },
      }),
      replayInFlightIfPresent(uidRev, { ...baseDeps, fetchImpl: fetchSpyRev }),
    ]);

    expect(fetchSpyRev).toHaveBeenCalledTimes(1);
    expect(sentKeysRev).toEqual(['idem-seeded-race-rev']);
    expect(genOutcomeRev).toEqual({ ok: true, blueprint, requestId: 'req-seeded-race-rev' });
    expect(replayOutcomeRev).toEqual({ ok: true, blueprint, requestId: 'req-seeded-race-rev' });
    expect(await getInFlightGeneration(`users/${uidRev}`)).toBeUndefined();
    expect(isGenerationInProgress(uidRev)).toBe(false);
  });

  it('R1-01: suspends dispatch without clearing record when entitlement is invalidated during token retrieval or 409 polling sleep', async () => {
    const uidTok = 'u-gen-r1-token';
    await setInFlightGeneration({
      scope: `users/${uidTok}`,
      idempotencyKey: 'idem-r1-tok',
      requestId: 'req-r1-tok',
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    let allowed = true;
    let resolveToken!: (tok: string | null) => void;
    const tokenPromise = new Promise<string | null>((res) => {
      resolveToken = res;
    });
    const fetchTok = vi.fn();

    const pendingTok = replayInFlightIfPresent(uidTok, {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon-key',
      isOnline: () => true,
      canDispatch: () => allowed,
      getAccessToken: () => tokenPromise,
      sleep: async () => {},
      fetchImpl: fetchTok,
    });

    await new Promise((r) => setTimeout(r, 10));
    allowed = false;
    resolveToken('jwt-late');

    const outcomeTok = await pendingTok;
    expect(fetchTok).toHaveBeenCalledTimes(0);
    expect(outcomeTok?.ok).toBe(false);
    const preservedTok = await getInFlightGeneration(`users/${uidTok}`);
    expect(preservedTok?.idempotencyKey).toBe('idem-r1-tok');

    const uidPoll = 'u-gen-r1-poll';
    await setInFlightGeneration({
      scope: `users/${uidPoll}`,
      idempotencyKey: 'idem-r1-poll',
      requestId: 'req-r1-poll',
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    let pollAllowed = true;
    let resolveSleep!: () => void;
    const sleepPromise = new Promise<void>((res) => {
      resolveSleep = res;
    });
    const fetchPoll = vi.fn(async () => {
      return new Response(
        JSON.stringify({ error_code: 'in_flight', request_id: 'req-r1-poll' }),
        { status: 409, headers: { 'Retry-After': '1' } }
      );
    });

    const pendingPoll = replayInFlightIfPresent(uidPoll, {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon-key',
      isOnline: () => true,
      canDispatch: () => pollAllowed,
      getAccessToken: async () => 'jwt',
      sleep: () => sleepPromise,
      fetchImpl: fetchPoll,
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(fetchPoll).toHaveBeenCalledTimes(1);
    pollAllowed = false;
    resolveSleep();

    const outcomePoll = await pendingPoll;
    expect(fetchPoll).toHaveBeenCalledTimes(1);
    expect(outcomePoll?.ok).toBe(false);
    const preservedPoll = await getInFlightGeneration(`users/${uidPoll}`);
    expect(preservedPoll?.idempotencyKey).toBe('idem-r1-poll');

    const uidStale = 'u-gen-r1-stale';
    let stale = false;
    let resolveFetch!: (resp: Response) => void;
    const fetchStale = vi.fn(
      () =>
        new Promise<Response>((res) => {
          resolveFetch = res;
        })
    );
    const pendingStale = generateProPlan(uidStale, sampleIntake, {
      customDeps: {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon-key',
        isOnline: () => true,
        canDispatch: () => !stale,
        isStale: () => stale,
        getAccessToken: async () => 'jwt',
        sleep: async () => {},
        fetchImpl: fetchStale,
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    stale = true;
    resolveFetch(
      new Response(JSON.stringify({ blueprint, request_id: 'req-stale', schema_version: 1 }), {
        status: 200,
      })
    );
    const outcomeStale = await pendingStale;
    expect(outcomeStale.ok).toBe(false);
    expect(await getPendingPreview(`users/${uidStale}`)).toBeUndefined();
  });

  it('R2-01: retires stale generation during json parsing, prevents joining retired scope state, and protects recovery keys on late error/release responses', async () => {
    const uidJson = 'u-gen-r2-json';
    const scopeJson = `users/${uidJson}` as const;
    await setInFlightGeneration({
      scope: scopeJson,
      idempotencyKey: 'idem-r2-json',
      requestId: 'req-r2-json',
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    let staleJson = false;
    let resolveJson!: (val: unknown) => void;
    const jsonGate = new Promise<unknown>((res) => {
      resolveJson = res;
    });
    const fetchJson = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: () => jsonGate,
    }) as unknown as Response);

    const pendingJson = replayInFlightIfPresent(uidJson, {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon-key',
      isOnline: () => true,
      isStale: () => staleJson,
      canDispatch: () => !staleJson,
      getAccessToken: async () => 'jwt',
      sleep: async () => {},
      fetchImpl: fetchJson,
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(fetchJson).toHaveBeenCalledTimes(1);
    staleJson = true;
    resolveJson({ blueprint, request_id: 'req-r2-json', schema_version: 1 });

    const outJson = await pendingJson;
    expect(outJson?.ok).toBe(false);
    expect(outJson && !outJson.ok ? outJson.errorCode : '').toBe('stale_workspace');
    expect(await getPendingPreview(scopeJson)).toBeUndefined();
    expect((await getInFlightGeneration(scopeJson))?.idempotencyKey).toBe('idem-r2-json');

    const uidOverlap = 'u-gen-r2-overlap';
    const scopeOverlap = `users/${uidOverlap}` as const;
    await setInFlightGeneration({
      scope: scopeOverlap,
      idempotencyKey: 'idem-r2-overlap',
      requestId: 'req-r2-overlap',
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });

    let op1Stale = false;
    let resolveOp1!: (resp: Response) => void;
    const op1Fetch = vi.fn(
      () =>
        new Promise<Response>((res) => {
          resolveOp1 = res;
        })
    );
    const op1Promise = replayInFlightIfPresent(uidOverlap, {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon-key',
      isOnline: () => true,
      isStale: () => op1Stale,
      canDispatch: () => !op1Stale,
      getAccessToken: async () => 'jwt',
      sleep: async () => {},
      fetchImpl: op1Fetch,
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(op1Fetch).toHaveBeenCalledTimes(1);
    op1Stale = true;

    const newerBlueprint: Blueprint = { ...blueprint, programName: 'Newer Recovery Plan' };
    const op2Fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ blueprint: newerBlueprint, request_id: 'req-r2-overlap-2', schema_version: 1 }),
        { status: 200 }
      )
    );
    const op2Outcome = await replayInFlightIfPresent(uidOverlap, {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon-key',
      isOnline: () => true,
      isStale: () => false,
      canDispatch: () => true,
      getAccessToken: async () => 'jwt',
      sleep: async () => {},
      fetchImpl: op2Fetch,
    });
    expect(op2Fetch).toHaveBeenCalledTimes(1);
    expect(op2Outcome).toEqual({
      ok: true,
      blueprint: newerBlueprint,
      requestId: 'req-r2-overlap-2',
    });

    resolveOp1(
      new Response(
        JSON.stringify({ blueprint: { ...blueprint, programName: 'Stale Plan' }, request_id: 'req-r2-overlap', schema_version: 1 }),
        { status: 200 }
      )
    );
    const op1Outcome = await op1Promise;
    expect(op1Outcome?.ok).toBe(false);
    expect((await getPendingPreview(scopeOverlap))?.blueprint.programName).toBe('Newer Recovery Plan');

    const uidErr = 'u-gen-r2-err';
    const scopeErr = `users/${uidErr}` as const;
    await setInFlightGeneration({
      scope: scopeErr,
      idempotencyKey: 'idem-r2-err',
      requestId: 'req-r2-err',
      intake: sampleIntake,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    let errStale = false;
    let resolveErr!: (resp: Response) => void;
    const errPromise = replayInFlightIfPresent(uidErr, {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon-key',
      isOnline: () => true,
      isStale: () => errStale,
      canDispatch: () => !errStale,
      getAccessToken: async () => 'jwt',
      sleep: async () => {},
      fetchImpl: () =>
        new Promise<Response>((res) => {
          resolveErr = res;
        }),
    });
    await new Promise((r) => setTimeout(r, 15));
    errStale = true;
    resolveErr(
      new Response(JSON.stringify({ error_code: 'key_already_released', request_id: 'req-r2-err' }), {
        status: 409,
      })
    );
    const errOutcome = await errPromise;
    expect(errOutcome?.ok).toBe(false);
    expect((await getInFlightGeneration(scopeErr))?.idempotencyKey).toBe('idem-r2-err');
  });

  it('Package B: key_already_released marks retry record manualRetryOnly so automatic replay never auto-dispatches a fresh billable request', async () => {
    const uid = 'u-gen-pkg-b';
    const scope = `users/${uid}` as const;
    const sentKeys: string[] = [];
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      sentKeys.push(headers['Idempotency-Key'] ?? '');
      if (sentKeys.length === 1) {
        return new Response(
          JSON.stringify({
            error_code: 'key_already_released',
            message: 'Previous attempt failed. Tap Generate again to retry.',
            request_id: 'req-rel-1',
          }),
          { status: 409 }
        );
      }
      return new Response(
        JSON.stringify({ blueprint, request_id: 'req-rel-2', schema_version: 1 }),
        { status: 200 }
      );
    });

    const first = await generateProPlan(uid, sampleIntake, {
      customDeps: {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon-key',
        isOnline: () => true,
        getAccessToken: async () => 'jwt',
        sleep: async () => {},
        fetchImpl: fetchSpy,
      },
    });
    expect(first.ok).toBe(false);
    expect(first.ok ? '' : first.errorCode).toBe('key_already_released');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await closeWorkspaceDb();
    const afterRelease = await getInFlightGeneration(scope);
    expect(afterRelease).toBeTruthy();
    expect(afterRelease?.idempotencyKey).not.toBe(sentKeys[0]);
    expect(afterRelease?.manualRetryOnly).toBe(true);

    const autoReplay = await replayInFlightIfPresent(uid, {
      supabaseUrl: 'https://proj.supabase.co',
      anonKey: 'anon-key',
      isOnline: () => true,
      getAccessToken: async () => 'jwt',
      sleep: async () => {},
      fetchImpl: fetchSpy,
    });
    expect(autoReplay).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const manualRetry = await generateProPlan(uid, sampleIntake, {
      customDeps: {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon-key',
        isOnline: () => true,
        getAccessToken: async () => 'jwt',
        sleep: async () => {},
        fetchImpl: fetchSpy,
      },
    });
    expect(manualRetry.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(sentKeys[1]).toBe(afterRelease?.idempotencyKey);
    expect(await getInFlightGeneration(scope)).toBeUndefined();
  });

  it('R1 B1: late key_already_released for K1 never overwrites newer K2 or recreates a deleted row', async () => {
    const uid = 'u-gen-r1-b1';
    const scope = `users/${uid}` as const;
    const k2Record = {
      scope,
      idempotencyKey: 'idem-k2-newer',
      requestId: 'req-k2-newer',
      intake: { ...sampleIntake, weightKg: 92 },
      createdAt: '2026-12-29T11:00:00.000Z',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };

    const outcome = await generateProPlan(uid, sampleIntake, {
      customDeps: {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon-key',
        isOnline: () => true,
        getAccessToken: async () => 'jwt',
        sleep: async () => {},
        fetchImpl: async () => {
          await setInFlightGeneration(k2Record);
          return new Response(
            JSON.stringify({
              error_code: 'key_already_released',
              message: 'Previous attempt failed.',
              request_id: 'req-k1-old',
            }),
            { status: 409 }
          );
        },
      },
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? '' : outcome.errorCode).toBe('stale_workspace');

    await closeWorkspaceDb();
    expect(await getInFlightGeneration(scope)).toEqual(k2Record);

    const uidDel = 'u-gen-r1-b1-deleted';
    const scopeDel = `users/${uidDel}` as const;
    const delOutcome = await generateProPlan(uidDel, sampleIntake, {
      customDeps: {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon-key',
        isOnline: () => true,
        getAccessToken: async () => 'jwt',
        sleep: async () => {},
        fetchImpl: async () => {
          await clearInFlightGeneration(scopeDel);
          return new Response(
            JSON.stringify({
              error_code: 'key_already_released',
              message: 'Previous attempt failed.',
              request_id: 'req-k1-deleted',
            }),
            { status: 409 }
          );
        },
      },
    });

    expect(delOutcome.ok).toBe(false);
    expect(delOutcome.ok ? '' : delOutcome.errorCode).toBe('stale_workspace');

    await closeWorkspaceDb();
    expect(await getInFlightGeneration(scopeDel)).toBeUndefined();
  });

  it('R1 B2: late HTTP 200 success for K1 never replaces newer preview or K2 (explicit and replay)', async () => {
    for (const mode of ['explicit', 'replay'] as const) {
      const uid = `u-gen-r1-b2-${mode}`;
      const scope = `users/${uid}` as const;
      const newerPreview = {
        scope,
        blueprint: { ...blueprint, programName: 'Newer' },
        intake: { ...sampleIntake, weightKg: 94 },
        origin: 'pro_ai' as const,
        createdAt: '2026-12-29T12:00:00.000Z',
      };
      const k2Record = {
        scope,
        idempotencyKey: `idem-k2-${mode}`,
        requestId: `req-k2-${mode}`,
        intake: { ...sampleIntake, weightKg: 94 },
        createdAt: '2026-12-29T12:01:00.000Z',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      };
      const olderBlueprint = { ...blueprint, programName: 'Older' };

      if (mode === 'replay') {
        await setInFlightGeneration({
          scope,
          idempotencyKey: 'idem-k1-replay',
          requestId: 'req-k1-replay',
          intake: sampleIntake,
          createdAt: '2026-12-29T11:55:00.000Z',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        });
      }

      const customDeps = {
        supabaseUrl: 'https://proj.supabase.co',
        anonKey: 'anon-key',
        isOnline: () => true,
        getAccessToken: async () => 'jwt',
        sleep: async () => {},
        fetchImpl: async () => {
          await setInFlightGeneration(k2Record);
          await setPendingPreview(newerPreview);
          return new Response(
            JSON.stringify({
              blueprint: olderBlueprint,
              request_id: `req-k1-old-${mode}`,
              schema_version: 1,
            }),
            { status: 200 }
          );
        },
      };

      const outcome =
        mode === 'explicit'
          ? await generateProPlan(uid, sampleIntake, { customDeps })
          : await replayInFlightIfPresent(uid, customDeps);

      expect(outcome).toBeTruthy();
      expect(outcome?.ok).toBe(false);
      expect(outcome && !outcome.ok ? outcome.errorCode : '').toBe('stale_workspace');

      await closeWorkspaceDb();
      expect((await getPendingPreview(scope))?.blueprint.programName).toBe('Newer');
      expect(await getInFlightGeneration(scope)).toEqual(k2Record);
    }
  });

  it('R2-04: operation expiring during in_flight_generation readwrite read aborts 200, 409, and 422 transactions cleanly', async () => {
    const cases = [
      {
        label: '200',
        status: 200,
        body: { blueprint: { ...blueprint, programName: 'Retired-200' }, request_id: 'req-200', schema_version: 1 },
      },
      {
        label: '409',
        status: 409,
        body: { error_code: 'key_already_released', message: 'Released', request_id: 'req-409' },
      },
      {
        label: '422',
        status: 422,
        body: { error_code: 'bad_input', message: 'Invalid intake', request_id: 'req-422' },
      },
    ] as const;

    for (const c of cases) {
      const uid = `u-gen-r2-04-${c.label}`;
      const scope = `users/${uid}` as const;
      let stale = false;
      let originalRecord: Awaited<ReturnType<typeof getInFlightGeneration>>;
      const prePreview = {
        scope,
        blueprint: { ...blueprint, programName: `Pre-${c.label}` },
        intake: sampleIntake,
        origin: 'pro_ai' as const,
        createdAt: '2026-12-29T09:00:00.000Z',
      };
      await setPendingPreview(prePreview);

      const origGet = IDBObjectStore.prototype.get;
      let armed = false;
      const restoreRef: { fn: (() => void) | null } = { fn: null };

      try {
        const outcome = await generateProPlan(uid, sampleIntake, {
          customDeps: {
            supabaseUrl: 'https://proj.supabase.co',
            anonKey: 'anon-key',
            isOnline: () => true,
            getAccessToken: async () => 'jwt',
            sleep: async () => {},
            isStale: () => stale,
            fetchImpl: async () => {
              originalRecord = await getInFlightGeneration(scope);
              armed = true;
              const spy = vi
                .spyOn(IDBObjectStore.prototype, 'get')
                .mockImplementation(function (
                  this: IDBObjectStore,
                  key: IDBValidKey | IDBKeyRange
                ) {
                  if (armed && this.name === 'in_flight_generation' && key === scope) {
                    armed = false;
                    stale = true;
                  }
                  return origGet.call(this, key);
                });
              restoreRef.fn = () => spy.mockRestore();
              return new Response(JSON.stringify(c.body), { status: c.status });
            },
          },
        });

        expect(outcome.ok).toBe(false);
        expect(outcome.ok ? '' : outcome.errorCode).toBe('stale_workspace');
      } finally {
        restoreRef.fn?.();
      }

      await closeWorkspaceDb();
      expect(await getInFlightGeneration(scope)).toEqual(originalRecord);
      expect((await getPendingPreview(scope))?.blueprint.programName).toBe(`Pre-${c.label}`);
    }
  });

  it('R3-01: retirement during final in_flight_generation write request aborts 200, 409, and 422 cleanly', async () => {
    const cases = [
      {
        label: '200',
        op: 'delete' as const,
        status: 200,
        body: { blueprint: { ...blueprint, programName: 'Final-200' }, request_id: 'req-f200', schema_version: 1 },
      },
      {
        label: '409',
        op: 'put' as const,
        status: 409,
        body: { error_code: 'key_already_released', message: 'Released', request_id: 'req-f409' },
      },
      {
        label: '422',
        op: 'delete' as const,
        status: 422,
        body: { error_code: 'bad_input', message: 'Invalid intake', request_id: 'req-f422' },
      },
    ];

    for (const timing of ['success_listener', 'after_return'] as const) {
      for (const c of cases) {
        const uid = `u-gen-r3-01-${c.label}-${timing}`;
        const scope = `users/${uid}` as const;
        let stale = false;
        let originalRecord: Awaited<ReturnType<typeof getInFlightGeneration>>;
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        const proc = (globalThis as {
          process?: {
            on: (event: string, listener: (reason: unknown) => void) => void;
            off: (event: string, listener: (reason: unknown) => void) => void;
          };
        }).process;
        proc?.on('unhandledRejection', onUnhandled);

        await setPendingPreview({
          scope,
          blueprint: { ...blueprint, programName: 'Earlier' },
          intake: sampleIntake,
          origin: 'pro_ai' as const,
          createdAt: '2026-12-29T08:00:00.000Z',
        });

        const origDelete = IDBObjectStore.prototype.delete;
        const origPut = IDBObjectStore.prototype.put;
        let armed = false;
        const restoreRef: { fn: (() => void) | null } = { fn: null };

        try {
          const outcome = await generateProPlan(uid, sampleIntake, {
            customDeps: {
              supabaseUrl: 'https://proj.supabase.co',
              anonKey: 'anon-key',
              isOnline: () => true,
              getAccessToken: async () => 'jwt',
              sleep: async () => {},
              isStale: () => stale,
              fetchImpl: async () => {
                originalRecord = await getInFlightGeneration(scope);
                armed = true;
                if (c.op === 'delete') {
                  const spy = vi
                    .spyOn(IDBObjectStore.prototype, 'delete')
                    .mockImplementation(function (
                      this: IDBObjectStore,
                      key: IDBValidKey | IDBKeyRange
                    ) {
                      const req = origDelete.call(this, key);
                      if (armed && this.name === 'in_flight_generation' && key === scope) {
                        armed = false;
                        if (timing === 'after_return') {
                          stale = true;
                        } else {
                          req.addEventListener(
                            'success',
                            () => {
                              stale = true;
                            },
                            { once: true }
                          );
                        }
                      }
                      return req;
                    });
                  restoreRef.fn = () => spy.mockRestore();
                } else {
                  const spy = vi
                    .spyOn(IDBObjectStore.prototype, 'put')
                    .mockImplementation(function (
                      this: IDBObjectStore,
                      value: unknown,
                      key?: IDBValidKey
                    ) {
                      const req = origPut.call(this, value, key);
                      if (armed && this.name === 'in_flight_generation') {
                        armed = false;
                        if (timing === 'after_return') {
                          stale = true;
                        } else {
                          req.addEventListener(
                            'success',
                            () => {
                              stale = true;
                            },
                            { once: true }
                          );
                        }
                      }
                      return req;
                    });
                  restoreRef.fn = () => spy.mockRestore();
                }
                return new Response(JSON.stringify(c.body), { status: c.status });
              },
            },
          });

          expect(outcome.ok).toBe(false);
          expect(outcome.ok ? '' : outcome.errorCode).toBe('stale_workspace');
        } finally {
          restoreRef.fn?.();
          proc?.off('unhandledRejection', onUnhandled);
        }

        await closeWorkspaceDb();
        expect(unhandled).toHaveLength(0);
        expect(await getInFlightGeneration(scope)).toEqual(originalRecord);
        expect((await getPendingPreview(scope))?.blueprint.programName).toBe('Earlier');
      }
    }
  });

  it('Sec184: generateProPlan rejects malformed server blueprints and never dispatches another user session token', async () => {
    const uid = 'sec184-gen-user';
    const scope = `users/${uid}` as const;
    await clearInFlightGeneration(scope);

    // 1. Tampered/malformed blueprint returned by server must be rejected and NOT saved as pending preview
    const badOutcome = await generateProPlan(uid, sampleIntake, {
      customDeps: {
        getAccessToken: async () => 'tok-ok',
        supabaseUrl: 'https://test.supabase.co',
        anonKey: 'anon',
        isOnline: () => true,
        sleep: async () => undefined,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              blueprint: { programName: 'Bad', phases: [] },
              request_id: 'req-sec184-bad-bp',
              schema_version: 1,
            }),
            { status: 200 }
          ),
      },
    });
    expect(badOutcome.ok).toBe(false);
    expect(badOutcome.ok ? '' : badOutcome.errorCode).toBe('ai_output_invalid');
    expect(await getPendingPreview(scope)).toBeUndefined();

    // 2. Default getAccessToken must bind strictly to session.user.id === userId
    const supaMod = await import('../supabaseClient.ts');
    const supaSpy = vi.spyOn(supaMod, 'getSupabaseClient').mockReturnValue({
      auth: {
        getSession: async () => ({
          data: {
            session: {
              access_token: 'tok-other-user',
              user: { id: 'different-user-id' },
            },
          },
        }),
      },
    } as unknown as ReturnType<typeof supaMod.getSupabaseClient>);
    const fetchSpy = vi.fn();
    try {
      const mismatchOutcome = await generateProPlan(uid, sampleIntake, {
        customDeps: {
          supabaseUrl: 'https://test.supabase.co',
          anonKey: 'anon',
          isOnline: () => true,
          sleep: async () => undefined,
          fetchImpl: fetchSpy as unknown as typeof fetch,
        },
      });
      expect(mismatchOutcome.ok).toBe(false);
      expect(mismatchOutcome.ok ? '' : mismatchOutcome.errorCode).toBe('unauthorized');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      supaSpy.mockRestore();
      await clearInFlightGeneration(scope);
    }
  });
});
