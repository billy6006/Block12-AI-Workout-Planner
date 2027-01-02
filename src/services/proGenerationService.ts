import {
  BlueprintSchema,
  SCHEMA_VERSION,
  validateBlueprintInvariants,
  type Blueprint,
  type Intake,
} from '@block12/plan-schema';
import {
  clearInFlightGeneration,
  clearInFlightGenerationIfMatches,
  commitInFlightGenerationSuccess,
  getInFlightGeneration,
  replaceInFlightGenerationIfMatches,
  setInFlightGeneration,
  type WorkspaceScope,
} from './localWorkspace.ts';
import { getSupabaseClient } from './supabaseClient.ts';

const IN_FLIGHT_TTL_MS = 15 * 60 * 1000;
const POLL_DELAYS_MS = [3000, 6000, 12000];

const DEFINITIVE_SERVER_ERROR_CODES = new Set([
  'ai_output_invalid',
  'missing_api_key',
  'gemini_timeout',
  'lease_expired',
]);
interface ReplayDecision {
  promise: Promise<ProGenerateOutcome>;
  intakeCanonical: string;
}

interface ScopeState {
  tail: Promise<void>;
  currentPromise: Promise<ProGenerateOutcome | null>;
  latestIntakeCanonical: string | null;
  replayDecision: Promise<ReplayDecision | null> | null;
  isStale: () => boolean;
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

type ProGenerateOutcome =
  | { ok: true; blueprint: Blueprint; requestId: string }
  | {
      ok: false;
      errorCode: string;
      message: string;
      requestId: string;
      stillInFlight?: boolean;
    };

interface ProGenerationDeps {
  getAccessToken: () => Promise<string | null>;
  fetchImpl: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  isOnline: () => boolean;
  supabaseUrl: string;
  anonKey: string;
  nowMs?: () => number;
  canDispatch?: () => boolean;
  isStale?: () => boolean;
}

function isDispatchAllowed(deps: ProGenerationDeps): boolean {
  if (deps.isStale?.()) return false;
  if (deps.canDispatch && !deps.canDispatch()) return false;
  return true;
}

function getDefaultDeps(userId: string): ProGenerationDeps {
  return {
    getAccessToken: async () => {
      const client = getSupabaseClient();
      if (!client) return null;
      const { data } = await client.auth.getSession();
      const session = data.session;
      return session?.user?.id === userId ? session.access_token : null;
    },
    fetchImpl: (input, init) => fetch(input, init),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    isOnline: () => (typeof navigator === 'undefined' ? true : navigator.onLine),
    supabaseUrl: (import.meta.env.VITE_SUPABASE_URL ?? '').trim().replace(/\/+$/, ''),
    anonKey: (import.meta.env.VITE_SUPABASE_ANON_KEY ?? '').trim(),
  };
}

async function dispatchGeneration(
  scope: WorkspaceScope,
  intake: Intake,
  idempotencyKey: string,
  requestId: string,
  deps: ProGenerationDeps
): Promise<ProGenerateOutcome> {
  if (!isDispatchAllowed(deps)) {
    return {
      ok: false,
      errorCode: 'entitlement_suspended',
      message: 'An active Pro subscription is required to generate an AI plan.',
      requestId,
      stillInFlight: true,
    };
  }
  const token = await deps.getAccessToken();
  if (!isDispatchAllowed(deps)) {
    return {
      ok: false,
      errorCode: 'entitlement_suspended',
      message: 'An active Pro subscription is required to generate an AI plan.',
      requestId,
      stillInFlight: true,
    };
  }
  if (!token || !deps.supabaseUrl) {
    return {
      ok: false,
      errorCode: 'unauthorized',
      message: 'Please sign in to generate a Pro AI plan.',
      requestId,
    };
  }

  for (let poll = 0; poll <= POLL_DELAYS_MS.length; poll++) {
    if (!isDispatchAllowed(deps)) {
      return {
        ok: false,
        errorCode: 'entitlement_suspended',
        message: 'An active Pro subscription is required to generate an AI plan.',
        requestId,
        stillInFlight: true,
      };
    }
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

    if (deps.isStale?.()) {
      return {
        ok: false,
        errorCode: 'stale_workspace',
        message: 'Generation was canceled because your account or subscription changed.',
        requestId: respRequestId,
      };
    }

    if (resp.ok && payload.blueprint) {
      const bpCheck = BlueprintSchema.safeParse(payload.blueprint);
      if (!bpCheck.success || !validateBlueprintInvariants(bpCheck.data, intake).ok) {
        await clearInFlightGenerationIfMatches(scope, idempotencyKey, requestId, {
          isStale: deps.isStale,
        });
        return {
          ok: false,
          errorCode: 'ai_output_invalid',
          message: 'Received an invalid workout program from the server.',
          requestId: respRequestId,
        };
      }
      const blueprint = bpCheck.data;
      const committed = await commitInFlightGenerationSuccess(
        scope,
        idempotencyKey,
        requestId,
        {
          scope,
          blueprint,
          intake,
          origin: 'pro_ai',
          createdAt: new Date().toISOString(),
        },
        { isStale: deps.isStale }
      );
      if (!committed || deps.isStale?.()) {
        return {
          ok: false,
          errorCode: 'stale_workspace',
          message: 'Generation was superseded by a newer request.',
          requestId: respRequestId,
        };
      }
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
      const replaced = await replaceInFlightGenerationIfMatches(
        scope,
        idempotencyKey,
        requestId,
        {
          scope,
          idempotencyKey: nextIdem,
          requestId: nextReq,
          intake,
          createdAt: new Date(now()).toISOString(),
          expiresAt: new Date(now() + IN_FLIGHT_TTL_MS).toISOString(),
          manualRetryOnly: true,
        },
        { isStale: deps.isStale }
      );
      if (!replaced || deps.isStale?.()) {
        return {
          ok: false,
          errorCode: 'stale_workspace',
          message: 'Generation was superseded by a newer request.',
          requestId: respRequestId,
        };
      }
      return {
        ok: false,
        errorCode,
        message: String(payload.message ?? 'Previous attempt failed. Tap Generate again to retry.'),
        requestId: respRequestId,
      };
    }

    if (resp.status >= 500 && !DEFINITIVE_SERVER_ERROR_CODES.has(errorCode)) {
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

    const cleared = await clearInFlightGenerationIfMatches(scope, idempotencyKey, requestId, {
      isStale: deps.isStale,
    });
    if ((!cleared || deps.isStale?.()) && deps.isStale?.()) {
      return {
        ok: false,
        errorCode: 'stale_workspace',
        message: 'Generation was canceled because your account or subscription changed.',
        requestId: respRequestId,
      };
    }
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
  const deps = { ...getDefaultDeps(userId), ...options?.customDeps };
  const scope: WorkspaceScope = `users/${userId}`;
  const intakeCanonical = canonicalJson(intake);
  const existingForPending = scopeStates.get(scope);
  const pendingReplay =
    existingForPending && !existingForPending.isStale()
      ? existingForPending.replayDecision
      : null;
  if (pendingReplay) {
    const replayed = await pendingReplay;
    if (replayed && replayed.intakeCanonical === intakeCanonical) {
      return replayed.promise;
    }
  }
  const rawCurrent = scopeStates.get(scope);
  const current = rawCurrent && !rawCurrent.isStale() ? rawCurrent : undefined;
  if (current && current.latestIntakeCanonical === intakeCanonical) {
    return current.currentPromise as Promise<ProGenerateOutcome>;
  }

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
    isStale: () => Boolean(deps.isStale?.()),
  };
  scopeStates.set(scope, state);

  const promise = (async (): Promise<ProGenerateOutcome> => {
    await previousTail;
    try {
      if (!isDispatchAllowed(deps)) {
        return {
          ok: false,
          errorCode: 'entitlement_suspended',
          message: 'An active Pro subscription is required to generate an AI plan.',
          requestId: crypto.randomUUID(),
        };
      }
      const now = deps.nowMs ?? (() => Date.now());
      const existing = await getInFlightGeneration(scope);

      let idempotencyKey: string = crypto.randomUUID();
      let requestId: string = crypto.randomUUID();
      if (
        existing &&
        Date.parse(existing.expiresAt) > now() &&
        canonicalJson(existing.intake) === intakeCanonical
      ) {
        idempotencyKey = existing.idempotencyKey;
        requestId = existing.requestId;
        if (existing.manualRetryOnly) {
          const updated = await replaceInFlightGenerationIfMatches(
            scope,
            existing.idempotencyKey,
            existing.requestId,
            {
              ...existing,
              manualRetryOnly: false,
            },
            { isStale: deps.isStale }
          );
          if (!updated || deps.isStale?.()) {
            return {
              ok: false,
              errorCode: 'stale_workspace',
              message: 'Generation was superseded by a newer request.',
              requestId,
            };
          }
        }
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
  const deps = { ...getDefaultDeps(userId), ...customDeps };
  const scope: WorkspaceScope = `users/${userId}`;
  const now = deps.nowMs ?? (() => Date.now());

  const existingState = scopeStates.get(scope);
  if (existingState && !existingState.isStale()) {
    if (existingState.replayDecision) {
      const replayed = await existingState.replayDecision;
      return replayed ? replayed.promise : null;
    }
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
    isStale: () => Boolean(deps.isStale?.()),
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
        await clearInFlightGenerationIfMatches(scope, record.idempotencyKey, record.requestId, {
          isStale: deps.isStale,
        });
        settleDecision(null);
        return null;
      }

      if (!deps.isOnline() || !isDispatchAllowed(deps) || record.manualRetryOnly) {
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
