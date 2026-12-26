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

// Server error codes whose responses are definitive: the generate-plan
// handler explicitly released the quota lease and confirmed no plan credit
// was consumed, so clearing the local in-flight record is safe. Any other
// 5xx response is an AMBIGUOUS failure — the server may have committed the
// generation even though the client never saw the result — so the in-flight
// record (and its idempotency key) must be preserved for safe replay.
const DEFINITIVE_SERVER_ERROR_CODES = new Set([
  'ai_output_invalid',
  'missing_api_key',
  'gemini_timeout',
  'lease_expired',
]);
// HC-01 / Issue #6: single per-scope coordination map serializing the entire
// generation lifecycle (reading, creating, dispatching, and clearing the
// persisted in-flight record). Exposes observeActiveGeneration() so UI screens
// can observe an active recovery/generation without ever initiating a new one.
interface ReplayDecision {
  promise: Promise<ProGenerateOutcome>;
  intakeCanonical: string;
}

interface ScopeState {
  tail: Promise<void>;
  currentPromise: Promise<ProGenerateOutcome | null>;
  latestIntakeCanonical: string | null;
  replayDecision: Promise<ReplayDecision | null> | null;
}

const scopeStates = new Map<WorkspaceScope, ScopeState>();

export function isGenerationInProgress(userId: string): boolean {
  return scopeStates.has(`users/${userId}`);
}

export function observeActiveGeneration(
  userId: string
): Promise<ProGenerateOutcome | null> | null {
  return scopeStates.get(`users/${userId}`)?.currentPromise ?? null;
}

export async function resetInFlightGeneration(userId: string): Promise<void> {
  const scope: WorkspaceScope = `users/${userId}`;
  if (!isGenerationInProgress(userId)) {
    await clearInFlightGeneration(scope);
  }
}

async function clearInFlightGenerationIfMatches(
  scope: WorkspaceScope,
  expectedIdempotencyKey: string
): Promise<void> {
  const current = await getInFlightGeneration(scope);
  if (current && current.idempotencyKey === expectedIdempotencyKey) {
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
      await clearInFlightGenerationIfMatches(scope, idempotencyKey);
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

    if (resp.status >= 500 && !DEFINITIVE_SERVER_ERROR_CODES.has(errorCode)) {
      // Ambiguous server failure (e.g. generic HTTP 500, gateway error, or a
      // non-JSON response). The commit may have succeeded server-side while
      // the confirmation was lost. Do NOT clear the in-flight record: keeping
      // it preserves the original idempotency key so the next attempt replays
      // the same server-side request instead of reserving a second lease and
      // potentially consuming a duplicate generation credit.
      return {
        ok: false,
        errorCode,
        message: String(
          payload.message ??
            'Generation hit a server error. Your request stays saved; trying again will safely resume or replay it.'
        ),
        requestId: respRequestId,
        stillInFlight: true,
      };
    }

    await clearInFlightGenerationIfMatches(scope, idempotencyKey);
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

// Issue #6: canonical JSON comparison so two intakes with identical answers
// but different key insertion order still compare equal. Used to decide
// whether a stored in-flight record may be reused.
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

export async function generateProPlan(
  userId: string,
  intake: Intake,
  options?: { customDeps?: Partial<ProGenerationDeps> }
): Promise<ProGenerateOutcome> {
  const deps = { ...getDefaultDeps(), ...options?.customDeps };
  const scope: WorkspaceScope = `users/${userId}`;
  const intakeCanonical = canonicalJson(intake);
  const pendingReplay = scopeStates.get(scope)?.replayDecision;
  if (pendingReplay) {
    // Wait for the in-progress replay decision so identical manual generation
    // shares the replay instead of queuing a second dispatch after it clears
    // the seeded in_flight_generation record.
    const replayed = await pendingReplay;
    if (replayed && replayed.intakeCanonical === intakeCanonical) {
      return replayed.promise;
    }
  }
  const current = scopeStates.get(scope);
  if (current && current.latestIntakeCanonical === intakeCanonical) {
    // Same intake answers already active or queued: share the result.
    return current.currentPromise as Promise<ProGenerateOutcome>;
  }

  // Synchronously enqueue behind any active/queued lifecycle for this scope so
  // reading, creating, dispatching, and clearing in_flight_generation are
  // strictly serialized per user.
  const previousTail = current?.tail ?? Promise.resolve();
  let resolveTail!: () => void;
  const nextTail = new Promise<void>((resolve) => {
    resolveTail = resolve;
  });

  const state: ScopeState = {
    tail: nextTail,
    currentPromise: Promise.resolve(null),
    latestIntakeCanonical: intakeCanonical,
    replayDecision: null,
  };
  scopeStates.set(scope, state);

  const promise = (async (): Promise<ProGenerateOutcome> => {
    await previousTail;
    try {
      const now = deps.nowMs ?? (() => Date.now());
      const existing = await getInFlightGeneration(scope);

      let idempotencyKey: string = crypto.randomUUID();
      let requestId: string = crypto.randomUUID();
      // Issue #6: only reuse a stored in-flight record when it is unexpired AND
      // was created from the SAME intake answers. Reusing a key whose record has
      // different intake would collide with the server-side intake fingerprint
      // binding (rejected as intake_changed) and could let a stale request
      // overwrite a newer one. Different answers -> mint a fresh key/record.
      if (
        existing &&
        Date.parse(existing.expiresAt) > now() &&
        canonicalJson(existing.intake) === intakeCanonical
      ) {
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

      return await dispatchGeneration(scope, intake, idempotencyKey, requestId, deps);
    } finally {
      if (scopeStates.get(scope) === state) {
        scopeStates.delete(scope);
      }
      resolveTail();
    }
  })();

  state.currentPromise = promise;
  return promise;
}

export async function replayInFlightIfPresent(
  userId: string,
  customDeps?: Partial<ProGenerationDeps>
): Promise<ProGenerateOutcome | null> {
  const deps = { ...getDefaultDeps(), ...customDeps };
  const scope: WorkspaceScope = `users/${userId}`;
  const now = deps.nowMs ?? (() => Date.now());

  const existingState = scopeStates.get(scope);
  if (existingState) {
    if (existingState.replayDecision) {
      const replayed = await existingState.replayDecision;
      return replayed ? replayed.promise : null;
    }
    // Another lifecycle is active or queued: never mutate/clear the persisted
    // record. Only share the active/queued promise if it is dispatching THIS
    // record's unexpired intake.
    if (!existingState.latestIntakeCanonical) return null;
    const record = await getInFlightGeneration(scope);
    if (
      record &&
      Date.parse(record.expiresAt) > now() &&
      existingState.latestIntakeCanonical === canonicalJson(record.intake)
    ) {
      return existingState.currentPromise;
    }
    return null;
  }

  // Scope is idle: acquire the lifecycle lock synchronously so reading,
  // expiry-clearing, and replaying in_flight_generation are serialized.
  let resolveTail!: () => void;
  const nextTail = new Promise<void>((resolve) => {
    resolveTail = resolve;
  });

  let resolveReplayDecision!: (value: ReplayDecision | null) => void;
  let replayDecisionSettled = false;
  const replayDecision = new Promise<ReplayDecision | null>((resolve) => {
    resolveReplayDecision = resolve;
  });

  const state: ScopeState = {
    tail: nextTail,
    currentPromise: Promise.resolve(null),
    latestIntakeCanonical: null,
    replayDecision,
  };
  scopeStates.set(scope, state);

  const settleDecision = (value: ReplayDecision | null): void => {
    if (replayDecisionSettled) return;
    replayDecisionSettled = true;
    state.replayDecision = null;
    resolveReplayDecision(value);
  };

  const promise = (async (): Promise<ProGenerateOutcome | null> => {
    try {
      const record = await getInFlightGeneration(scope);
      if (!record) {
        settleDecision(null);
        return null;
      }

      if (Date.parse(record.expiresAt) <= now()) {
        await clearInFlightGenerationIfMatches(scope, record.idempotencyKey);
        settleDecision(null);
        return null;
      }

      // Never discard in_flight_generation while offline
      if (!deps.isOnline()) {
        settleDecision(null);
        return null;
      }

      const intakeCanonical = canonicalJson(record.intake);
      const dispatchPromise = dispatchGeneration(
        scope,
        record.intake,
        record.idempotencyKey,
        record.requestId,
        deps
      );
      state.latestIntakeCanonical = intakeCanonical;
      settleDecision({
        promise: dispatchPromise,
        intakeCanonical,
      });
      return await dispatchPromise;
    } finally {
      settleDecision(null);
      if (scopeStates.get(scope) === state) {
        scopeStates.delete(scope);
      }
      resolveTail();
    }
  })();

  state.currentPromise = promise;
  return promise;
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
