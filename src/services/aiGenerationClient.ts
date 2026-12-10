import {
  SCHEMA_VERSION,
  type Blueprint,
  type Intake,
} from '@block12/plan-schema';

export type AiGenerateResult =
  | { ok: true; blueprint: Blueprint; requestId: string }
  | { ok: false; message: string; requestId: string };

/** Sends intake answers to the configured One-Tap AI endpoint (/api/generate-plan). */
export async function generatePlanWithAi(intake: Intake): Promise<AiGenerateResult> {
  const endpoint = import.meta.env.VITE_AI_GENERATE_URL || '/api/generate-plan';
  const requestId = crypto.randomUUID();

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Request-Id': requestId,
      },
      body: JSON.stringify({
        intake,
        supportedSchemaVersion: SCHEMA_VERSION,
      }),
    });
  } catch {
    return {
      ok: false,
      message: 'Network error while contacting AI generator. Check your connection or use Free Copy-Paste below.',
      requestId,
    };
  }

  let data: Record<string, unknown> | null = null;
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    data = null;
  }

  const serverRequestId =
    typeof data?.request_id === 'string' ? data.request_id : requestId;

  if (!response.ok || !data?.blueprint) {
    const message =
      typeof data?.message === 'string'
        ? data.message
        : `AI generation failed (HTTP ${response.status}).`;
    return {
      ok: false,
      message,
      requestId: serverRequestId,
    };
  }

  return {
    ok: true,
    blueprint: data.blueprint as Blueprint,
    requestId: serverRequestId,
  };
}
