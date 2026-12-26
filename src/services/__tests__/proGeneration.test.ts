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
        // Ambiguous failure: the server committed the plan but the client
        // never saw the confirmation.
        return new Response(
          JSON.stringify({
            error_code: 'internal_error',
            message: 'Internal server error.',
            request_id: 'req-replay',
          }),
          { status: 500 }
        );
      }
      // Retry with the same key: server idempotency check replays the
      // stored blueprint instead of consuming a second credit.
      return new Response(
        JSON.stringify({ blueprint, request_id: 'req-replay', schema_version: 1 }),
        { status: 200 }
      );
    };

    const first = await replayInFlightIfPresent(uid, { ...baseDeps, fetchImpl });
    expect(first).toMatchObject({ ok: false, stillInFlight: true });
    // Record must survive the ambiguous failure for the retry to reuse it.
    expect(await getInFlightGeneration(`users/${uid}`)).toBeTruthy();

    const second = await replayInFlightIfPresent(uid, { ...baseDeps, fetchImpl });
    expect(second).toEqual({ ok: true, blueprint, requestId: 'req-replay' });

    // Both attempts must carry the ORIGINAL idempotency key; the retry must
    // not mint a fresh one.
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
    // Definitive failure: the handler released the lease, so clearing is safe
    // and the next attempt mints a fresh key.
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
      // Same answers as sampleIntake, different property insertion order:
      // canonical comparison must still match.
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
      // A stale request from DIFFERENT answers: reusing its key would collide
      // with the server-side intake fingerprint binding.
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
    // The record now reflects the new answers.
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
      // Safe-clear: the key is retired, the next attempt mints a fresh one.
      expect(await getInFlightGeneration(`users/${uid}`)).toBeUndefined();
    }
  });

  it('serializes concurrent different-intake requests and never shares stale results or previews', async () => {
    const uid = 'u-concurrent-intake';

    // Release gate for the FIRST (80 kg) request's fetch.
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
          // The first request stays in flight until the test releases it.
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

    // Request 1: sampleIntake (80 kg), held in flight by the gate.
    const p1 = generateProPlan(uid, sampleIntake, { customDeps: { ...baseDeps, fetchImpl: fetchSpy } });
    // Mark firstSettled only once p1 has fully resolved (preview written,
    // in-flight record cleared). Registered before p2 exists, so it fires
    // before the serialization wait-loop resumes.
    void p1.then(() => {
      firstSettled = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(isGenerationInProgress(uid)).toBe(true);

    // Request 2: DIFFERENT answers (95 kg) dispatched while request 1 is in
    // flight. It must NOT share request 1's promise, and must not dispatch in
    // parallel with it.
    const p2 = generateProPlan(uid, { ...sampleIntake, weightKg: 95 }, {
      customDeps: { ...baseDeps, fetchImpl: fetchSpy },
    });

    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);

    // Each request gets its own result — no shared/stale outcome.
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;
    expect(r1.requestId).toBe('req-first');
    expect(r2.requestId).toBe('req-second');

    // Exactly two dispatches, serialized: the second only started after the
    // first had fully settled, and each carried a distinct idempotency key.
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

    // The newer request's preview lands LAST and wins the pending preview.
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

    // Request 1 (80 kg) held in flight.
    const p1 = generateProPlan(uid, sampleIntake, {
      customDeps: { ...baseDeps, fetchImpl: fetchSpy },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(isGenerationInProgress(uid)).toBe(true);
    const firstRecord = await getInFlightGeneration(`users/${uid}`);
    expect(firstRecord?.intake.weightKg).toBe(80);
    const firstKey = firstRecord?.idempotencyKey;
    expect(firstKey).toBeTruthy();

    // Request 2 (95 kg) queued while Request 1 is still active; receives an
    // ambiguous HTTP 500 once dispatched.
    const p2 = generateProPlan(uid, { ...sampleIntake, weightKg: 95 }, {
      customDeps: { ...baseDeps, fetchImpl: fetchSpy },
    });
    await new Promise((r) => setTimeout(r, 15));
    // Request 2 must NOT have overwritten Request 1's recovery record yet.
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

    // Request 2's recovery record must survive with its exact key and intake.
    const survivingRecord = await getInFlightGeneration(`users/${uid}`);
    expect(survivingRecord).toBeTruthy();
    expect(survivingRecord?.idempotencyKey).toBe(secondKey);
    expect(survivingRecord?.intake.weightKg).toBe(95);

    // Replaying afterwards reuses Request 2's exact preserved key and succeeds.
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

    // Order 1: replayInFlightIfPresent() and generateProPlan() simultaneously.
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

    // Order 2: reverse call order generateProPlan() and replayInFlightIfPresent().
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
});
