import { afterEach, describe, expect, it, vi } from 'vitest';
import { SCHEMA_VERSION, type Blueprint, type Intake } from '@block12/plan-schema';
import { onRequestOptions, onRequestPost } from '../../../functions/api/generate-plan.ts';
import { generatePlanWithAi } from '../aiGenerationClient.ts';

const validIntake: Intake = {
  biologicalSex: 'male',
  heightCm: 178,
  weightKg: 80,
  displayUnits: 'imperial',
  primaryGoal: 'muscle_gain',
  experienceLevel: 'intermediate',
  trainingDaysPerWeek: 3,
  sessionLengthMinutes: 30,
  equipment: ['full_gym'],
};

function makeBlueprint(): Blueprint {
  const sessions = [1, 2, 3].map((dayNumber) => ({
    dayNumber,
    focusLabel: `Day ${dayNumber}`,
    exercises: [
      {
        name: 'Back Squat',
        sets: 3,
        repRange: '8-10',
        restSeconds: 120,
        progressionNote: 'Add 5 lbs once all 3 sets reach 10.',
      },
      {
        name: 'Bench Press',
        sets: 3,
        repRange: '8-10',
        restSeconds: 120,
        progressionNote: 'Add 5 lbs when sets hit 10 cleanly.',
      },
    ],
  }));

  return {
    programName: 'Test AI 12',
    phases: [
      { startWeek: 1, endWeek: 6, phaseName: 'Accumulation', sessions },
      { startWeek: 7, endWeek: 12, phaseName: 'Peak', sessions },
    ],
  };
}

describe('One-Tap AI generation (Cloudflare Pages Function + client)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('validates requests and invokes Gemini 2.5 Flash cleanly', async () => {
    expect(onRequestOptions().status).toBe(204);

    const missingKeyResp = await onRequestPost({
      request: new Request('https://example.com/api/generate-plan', {
        method: 'POST',
        body: JSON.stringify({
          intake: validIntake,
          supportedSchemaVersion: SCHEMA_VERSION,
        }),
      }),
      env: {},
    });
    expect(missingKeyResp.status).toBe(503);

    const oldVersionResp = await onRequestPost({
      request: new Request('https://example.com/api/generate-plan', {
        method: 'POST',
        body: JSON.stringify({ intake: validIntake, supportedSchemaVersion: 99 }),
      }),
      env: { GEMINI_API_KEY: 'test-key' },
    });
    expect(oldVersionResp.status).toBe(426);

    const badIntakeResp = await onRequestPost({
      request: new Request('https://example.com/api/generate-plan', {
        method: 'POST',
        body: JSON.stringify({ intake: { bad: true }, supportedSchemaVersion: SCHEMA_VERSION }),
      }),
      env: { GEMINI_API_KEY: 'test-key' },
    });
    expect(badIntakeResp.status).toBe(400);

    const hugeResp = await onRequestPost({
      request: new Request('https://example.com/api/generate-plan', {
        method: 'POST',
        body: 'x'.repeat(17_000),
      }),
      env: { GEMINI_API_KEY: 'test-key' },
    });
    expect(hugeResp.status).toBe(413);

    const blueprint = makeBlueprint();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'STOP',
                content: { parts: [{ text: JSON.stringify(blueprint) }] },
              },
            ],
          }),
          { status: 200 }
        )
      )
    );

    const okResp = await onRequestPost({
      request: new Request('https://example.com/api/generate-plan', {
        method: 'POST',
        headers: { 'x-request-id': 'req-123' },
        body: JSON.stringify({
          intake: validIntake,
          supportedSchemaVersion: SCHEMA_VERSION,
        }),
      }),
      env: { GEMINI_API_KEY: 'test-key' },
    });
    expect(okResp.status).toBe(200);
    const okJson = (await okResp.json()) as { blueprint: Blueprint; request_id: string };
    expect(okJson.request_id).toBe('req-123');
    expect(okJson.blueprint.programName).toBe('Test AI 12');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{}' }] } }],
          }),
          { status: 200 }
        )
      )
    );
    const badGeminiResp = await onRequestPost({
      request: new Request('https://example.com/api/generate-plan', {
        method: 'POST',
        body: JSON.stringify({
          intake: validIntake,
          supportedSchemaVersion: SCHEMA_VERSION,
        }),
      }),
      env: { GEMINI_API_KEY: 'test-key' },
    });
    expect(badGeminiResp.status).toBe(502);
  });

  it('handles client generatePlanWithAi success and failure responses', async () => {
    const bp = makeBlueprint();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ blueprint: bp, request_id: 'r1', schema_version: 1 }),
          { status: 200 }
        )
      )
    );
    const ok = await generatePlanWithAi(validIntake);
    expect(ok).toEqual({ ok: true, blueprint: bp, requestId: 'r1' });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ message: 'Missing key', request_id: 'r2' }),
          { status: 503 }
        )
      )
    );
    const err = await generatePlanWithAi(validIntake);
    expect(err).toEqual({ ok: false, message: 'Missing key', requestId: 'r2' });

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
    const netErr = await generatePlanWithAi(validIntake);
    expect(netErr.ok).toBe(false);
  });
});
