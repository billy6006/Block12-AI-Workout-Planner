import { SCHEMA_VERSION, type Blueprint, type Intake } from '@block12/plan-schema';
import type { ProQuotaStatus } from './authService.ts';
import {
  clearInFlightGeneration,
  getInFlightGeneration,
  setInFlightGeneration,
  setPendingPreview,
  type WorkspaceScope,
} from './localWorkspace.ts';
import { getSupabaseClient } from './supabaseClient.ts';

const IN_FLIGHT_TTL_MS = 15 * 60 * 1000;
const POLL_DELAYS_MS = [3000, 6000, 12000];
const activeGenerationPromises = new Map<string, Promise<ProGenerateOutcome>>();

export function isGenerationInProgress(userId: string): boolean {
  return activeGenerationPromises.has(`users/${userId}`);
}

export async function resetInFlightGeneration(userId: string): Promise<void> {
  const scope: WorkspaceScope = `users/${userId}`;
  if (!activeGenerationPromises.has(scope)) {
    await clearInFlightGeneration(scope);
  }
}

export type ProGenerateOutcome =
  | { ok: true; blueprint: Blueprint; requestId: string }
  | {
      ok: false;
      errorCode: string;
      message: string;
      requestId: string;
      stillInFlight?: boolean;
    };

export interface ProGenerationDeps {
  getAccessToken: () => Promise<string | null>;
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  isOnline: () => boolean;
  supabaseUrl: string;
  anonKey: string;
  nowMs?: () => number;
}

function getDefaultDeps(): ProGenerationDeps {
  return {
    getAccessToken: async () => {
      const client = getSupabaseClient();
      if (!client) return null;
      const { data } = await client.auth.getSession();
      return data.session?.access_token ?? null;
    },
    fetchImpl: (input, init) => fetch(input, init),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    isOnline: () => (typeof navigator === 'undefined' ? true : navigator.onLine),
    supabaseUrl: (import.meta.env.VITE_SUPABASE_URL ?? '').trim().replace(/\/+$/, ''),
    anonKey: (import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim(),
  };
}

export async function fetchQuotaStatus(): Promise<ProQuotaStatus | null> {
  const client = getSupabaseClient();
  if (!client) return null;
  const { data, error } = await client.rpc('get_pro_quota_status');
  if (error || !data) return null;
  return data as ProQuotaStatus;
}

async function dispatchGeneration(
  scope: WorkspaceScope,
  intake: Intake,
  idempotencyKey: string,
  requestId: string,
  deps: ProGenerationDeps
): Promise<ProGenerateOutcome> {
  const token = await deps.getAccessToken();
  if (!token || !deps.supabaseUrl) {
    return {
      ok: false,
      errorCode: 'unauthorized',
      message: 'Please sign in to generate a Pro AI plan.',
      requestId,
    };
  }

  for (let poll = 0; poll <= POLL_DELAYS_MS.length; poll++) {
    let resp: Response;
    try {
      resp = await deps.fetchImpl(`${deps.supabaseUrl}/functions/v1/generate-plan`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          apikey: deps.anonKey,
          'X-Request-Id': requestId,
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          intake,
          supportedSchemaVersion: SCHEMA_VERSION,
        }),
      });
    } catch {
      return {
        ok: false,
        errorCode: 'network_error',
        message: 'Connection interrupted while generating. Your request stays saved to resume automatically.',
        requestId,
        stillInFlight: true,
      };
    }

    const payload = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    const respRequestId =
      typeof payload.request_id === 'string' ? payload.request_id : requestId;
    const errorCode = String(payload.error_code ?? 'generation_failed');

    if (resp.ok && payload.blueprint) {
      const blueprint = payload.blueprint as Blueprint;
      await setPendingPreview({
        scope,
        blueprint,
        intake,
        origin: 'pro_ai',
        createdAt: new Date().toISOString(),
      });
      await clearInFlightGeneration(scope);
      return { ok: true, blueprint, requestId: respRequestId };
    }

    if (resp.status === 409 && errorCode === 'in_flight') {
      if (poll < POLL_DELAYS_MS.length) {
        const retryHeader = Number(resp.headers.get('Retry-After'));
        const delayMs =
          Number.isFinite(retryHeader) && retryHeader > 0
            ? retryHeader * 1000
            : POLL_DELAYS_MS[poll];
        await deps.sleep(delayMs);
        continue;
      }
      return {
        ok: false,
        errorCode: 'in_flight',
        message: String(payload.message ?? 'Generation is still finishing. Please try again shortly.'),
        requestId: respRequestId,
        stillInFlight: true,
      };
    }

    if (resp.status === 409 && errorCode === 'key_already_released') {
      const nextIdem = crypto.randomUUID();
      const nextReq = crypto.randomUUID();
      const now = deps.nowMs ?? (() => Date.now());
      await setInFlightGeneration({
        scope,
        idempotencyKey: nextIdem,
        requestId: nextReq,
        intake,
        createdAt: new Date(now()).toISOString(),
        expiresAt: new Date(now() + IN_FLIGHT_TTL_MS).toISOString(),
      });
      return {
        ok: false,
        errorCode,
        message: String(payload.message ?? 'Previous attempt failed. Tap Generate again to retry.'),
        requestId: respRequestId,
      };
    }

    // Terminal non-network error clears in_flight_generation
    await clearInFlightGeneration(scope);
    return {
      ok: false,
      errorCode,
      message: String(payload.message ?? `AI generation failed (HTTP ${resp.status}).`),
      requestId: respRequestId,
    };
  }

  return {
    ok: false,
    errorCode: 'in_flight',
    message: 'Generation still in progress.',
    requestId,
    stillInFlight: true,
  };
}

function runSingleFlight(
  scope: WorkspaceScope,
  intake: Intake,
  idempotencyKey: string,
  requestId: string,
  deps: ProGenerationDeps
): Promise<ProGenerateOutcome> {
  const existingPromise = activeGenerationPromises.get(scope);
  if (existingPromise) {
    return existingPromise;
  }

  const promise = dispatchGeneration(scope, intake, idempotencyKey, requestId, deps).finally(() => {
    if (activeGenerationPromises.get(scope) === promise) {
      activeGenerationPromises.delete(scope);
    }
  });
  activeGenerationPromises.set(scope, promise);
  return promise;
}

export async function generateProPlan(
  userId: string,
  intake: Intake,
  options?: { customDeps?: Partial<ProGenerationDeps> }
): Promise<ProGenerateOutcome> {
  const deps = { ...getDefaultDeps(), ...options?.customDeps };
  const scope: WorkspaceScope = `users/${userId}`;
  const active = activeGenerationPromises.get(scope);
  if (active) {
    return active;
  }

  const now = deps.nowMs ?? (() => Date.now());
  const existing = await getInFlightGeneration(scope);

  let idempotencyKey: string = crypto.randomUUID();
  let requestId: string = crypto.randomUUID();
  if (existing && Date.parse(existing.expiresAt) > now()) {
    idempotencyKey = existing.idempotencyKey;
    requestId = existing.requestId;
  } else {
    await setInFlightGeneration({
      scope,
      idempotencyKey,
      requestId,
      intake,
      createdAt: new Date(now()).toISOString(),
      expiresAt: new Date(now() + IN_FLIGHT_TTL_MS).toISOString(),
    });
  }

  return runSingleFlight(scope, intake, idempotencyKey, requestId, deps);
}

export async function replayInFlightIfPresent(
  userId: string,
  customDeps?: Partial<ProGenerationDeps>
): Promise<ProGenerateOutcome | null> {
  const deps = { ...getDefaultDeps(), ...customDeps };
  const scope: WorkspaceScope = `users/${userId}`;
  const active = activeGenerationPromises.get(scope);
  if (active) {
    return active;
  }

  const record = await getInFlightGeneration(scope);
  if (!record) return null;

  const now = deps.nowMs ?? (() => Date.now());
  if (Date.parse(record.expiresAt) <= now()) {
    await clearInFlightGeneration(scope);
    return null;
  }

  // Never discard in_flight_generation while offline
  if (!deps.isOnline()) {
    return null;
  }

  return runSingleFlight(
    scope,
    record.intake,
    record.idempotencyKey,
    record.requestId,
    deps
  );
}

export type PlanReportReason =
  | 'unsafe_exercise'
  | 'broken_structure'
  | 'wrong_equipment'
  | 'other';

export async function submitPlanReport(
  planId: string | null,
  reasonCode: PlanReportReason,
  note?: string
): Promise<{ ok: boolean; error?: string }> {
  const client = getSupabaseClient();
  if (!client) {
    return { ok: false, error: 'Not connected to cloud.' };
  }
  const { data: sessionData } = await client.auth.getSession();
  const userId = sessionData.session?.user.id;
  if (!userId) {
    return { ok: false, error: 'Sign in required.' };
  }

  const trimmedNote = note?.trim().slice(0, 500) || null;
  const { error } = await client.from('plan_reports').insert({
    user_id: userId,
    plan_id: planId,
    reason_code: reasonCode,
    note: trimmedNote,
    schema_version: SCHEMA_VERSION,
  });
  if (error) {
    return { ok: false, error: error.message };
  }
  return { ok: true };
}
