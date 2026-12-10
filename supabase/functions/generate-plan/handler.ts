import type { User } from '@supabase/supabase-js';
import type Stripe from 'stripe';
import {
  BlueprintSchema,
  IntakeSchema,
  SCHEMA_VERSION,
  normalizeBlueprintJsonSchema,
  validateBlueprintInvariants,
  type Blueprint,
} from '../_shared/plan-schema/index.ts';
import {
  buildProGeminiPrompt,
  createServiceClient,
  createStripeClient,
  handleOptions,
  hmacSha256Hex,
  jsonResponse,
  verifyUserJwt,
} from '../_shared/runtime.ts';

const MAX_REQUEST_BYTES = 16_384;
const GEMINI_TIMEOUT_MS = 90_000;
const COOLDOWN_MS = 60_000;

export interface SubscriptionRow {
  found: boolean;
  is_comped: boolean;
  user_id?: string;
  stripe_customer_id?: string | null;
  stripe_subscription_id?: string | null;
  status?: 'active' | 'in_grace_period' | 'expired';
  cancel_at_period_end?: boolean;
  period_start?: string | null;
  period_end?: string | null;
  effective_expires_at?: string | null;
  billing_root_hash?: string | null;
  synced_at?: string | null;
}

export interface GeneratePlanDeps {
  getEnv: (name: string) => string | undefined;
  verifyJwt: (authHeader: string | null) => Promise<{ ok: true; user: User } | { ok: false }>;
  checkIdempotency: (
    key: string,
    userId: string
  ) => Promise<{ hit: boolean; response_payload?: Record<string, unknown> }>;
  getSubscription: (userId: string) => Promise<SubscriptionRow>;
  upsertSubscription: (params: {
    userId: string;
    stripeCustomerId: string | null;
    stripeSubscriptionId: string | null;
    status: 'active' | 'in_grace_period' | 'expired';
    cancelAtPeriodEnd: boolean;
    periodStart: string | null;
    periodEnd: string | null;
    effectiveExpiresAt: string | null;
    billingRootHash: string | null;
  }) => Promise<void>;
  listCustomerStripeSubs: (customerId: string) => Promise<Stripe.Subscription[]>;
  reserveQuotaLease: (params: {
    billingRootHash: string;
    periodStart: string;
    periodEnd: string;
    idempotencyKey: string;
  }) => Promise<{ status: string }>;
  commitQuotaLease: (idempotencyKey: string) => Promise<number>;
  releaseQuotaLease: (idempotencyKey: string) => Promise<number>;
  saveIdempotency: (
    key: string,
    userId: string,
    payload: Record<string, unknown>
  ) => Promise<void>;
  writeAudit: (params: {
    requestId: string;
    billingRootHash: string | null;
    status: string;
    errorCode?: string | null;
    stripeStatus?: string | null;
    quotaTransition?: string | null;
    geminiFinishReason?: string | null;
    thoughtsTokens?: number | null;
    outputTokens?: number | null;
    hopLatenciesMs?: Record<string, number> | null;
  }) => Promise<void>;
  fetchImpl: typeof fetch;
  nowMs?: () => number;
}

function isValidRequestId(raw: string | null): raw is string {
  return Boolean(raw && /^[A-Za-z0-9_-]{8,64}$/.test(raw.trim()));
}

function mapStripeSub(sub: Stripe.Subscription): {
  status: 'active' | 'in_grace_period' | 'expired';
  periodStart: string | null;
  periodEnd: string | null;
  effectiveExpiresAt: string | null;
} {
  const periodStart = sub.current_period_start
    ? new Date(sub.current_period_start * 1000).toISOString()
    : null;
  const periodEnd = sub.current_period_end
    ? new Date(sub.current_period_end * 1000).toISOString()
    : null;

  if (sub.status === 'active' || sub.status === 'trialing') {
    return { status: 'active', periodStart, periodEnd, effectiveExpiresAt: periodEnd };
  }
  if (sub.status === 'past_due') {
    const graceMs = sub.current_period_end
      ? sub.current_period_end * 1000 + 3 * 24 * 60 * 60 * 1000
      : Date.now() + 3 * 24 * 60 * 60 * 1000;
    return {
      status: 'in_grace_period',
      periodStart,
      periodEnd,
      effectiveExpiresAt: new Date(graceMs).toISOString(),
    };
  }
  return { status: 'expired', periodStart, periodEnd, effectiveExpiresAt: periodEnd };
}

export async function handleGeneratePlanRequest(
  req: Request,
  deps: GeneratePlanDeps
): Promise<Response> {
  const allowedOrigins = deps.getEnv('ALLOWED_WEB_ORIGINS');
  if (req.method === 'OPTIONS') {
    return handleOptions(req, allowedOrigins);
  }
  if (req.method !== 'POST') {
    return jsonResponse(
      req,
      405,
      { error_code: 'method_not_allowed', message: 'Method not allowed.' },
      allowedOrigins
    );
  }

  const nowMs = deps.nowMs ?? (() => Date.now());
  const rawReqId = req.headers.get('x-request-id');
  const requestId = isValidRequestId(rawReqId) ? rawReqId.trim() : crypto.randomUUID();

  // 1. Validate payload bounds, Idempotency-Key, IntakeSchema, and supportedSchemaVersion
  const rawBody = await req.text();
  if (new TextEncoder().encode(rawBody).length > MAX_REQUEST_BYTES) {
    return jsonResponse(
      req,
      413,
      { error_code: 'payload_too_large', message: 'Request payload exceeds 16 KB limit.', request_id: requestId },
      allowedOrigins
    );
  }

  const idempotencyKey = req.headers.get('idempotency-key')?.trim();
  if (!idempotencyKey || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
    return jsonResponse(
      req,
      400,
      { error_code: 'missing_idempotency_key', message: 'Idempotency-Key header is required.', request_id: requestId },
      allowedOrigins
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    return jsonResponse(
      req,
      400,
      { error_code: 'invalid_json', message: 'Request body must be valid JSON.', request_id: requestId },
      allowedOrigins
    );
  }
  if (!parsedBody || typeof parsedBody !== 'object') {
    return jsonResponse(
      req,
      400,
      { error_code: 'invalid_json', message: 'Request body must be a JSON object.', request_id: requestId },
      allowedOrigins
    );
  }

  const bodyRecord = parsedBody as Record<string, unknown>;
  if (bodyRecord.supportedSchemaVersion !== SCHEMA_VERSION) {
    return jsonResponse(
      req,
      426,
      {
        error_code: 'upgrade_required',
        message: 'App schema version is outdated. Please refresh the page.',
        request_id: requestId,
      },
      allowedOrigins
    );
  }

  const intakeResult = IntakeSchema.safeParse(bodyRecord.intake);
  if (!intakeResult.success) {
    return jsonResponse(
      req,
      400,
      { error_code: 'invalid_intake', message: 'Intake answers failed validation.', request_id: requestId },
      allowedOrigins
    );
  }

  // 2. Verify Supabase user JWT
  const auth = await deps.verifyJwt(req.headers.get('authorization'));
  if (!auth.ok) {
    return jsonResponse(
      req,
      401,
      { error_code: 'unauthorized', message: 'Sign in required.', request_id: requestId },
      allowedOrigins
    );
  }
  const userId = auth.user.id;

  // 3. Check unexpired idempotency replay cache
  const cached = await deps.checkIdempotency(idempotencyKey, userId);
  if (cached.hit && cached.response_payload) {
    return jsonResponse(
      req,
      200,
      { ...cached.response_payload, request_id: requestId },
      allowedOrigins
    );
  }

  // 4. Resolve active Pro subscription or comped email allowlist
  let sub = await deps.getSubscription(userId);
  const isCurrentlyActive = (row: SubscriptionRow): boolean =>
    Boolean(
      row.found &&
        (row.is_comped ||
          ((row.status === 'active' || row.status === 'in_grace_period') &&
            row.effective_expires_at &&
            Date.parse(row.effective_expires_at) > nowMs()))
    );

  if (!isCurrentlyActive(sub) && sub.found && sub.stripe_customer_id) {
    const syncedAtMs = sub.synced_at ? Date.parse(sub.synced_at) : 0;
    if (!sub.synced_at || nowMs() - syncedAtMs >= COOLDOWN_MS) {
      const stripeSubs = await deps.listCustomerStripeSubs(sub.stripe_customer_id);
      const preferred =
        stripeSubs.find((s) => s.status === 'active' || s.status === 'trialing') ??
        stripeSubs.find((s) => s.status === 'past_due') ??
        stripeSubs[0];

      if (preferred) {
        const mapped = mapStripeSub(preferred);
        const hmacSecret = deps.getEnv('BILLING_HASH_HMAC_SECRET') || 'dev-hmac-secret';
        const hash = await hmacSha256Hex(hmacSecret, preferred.id);
        await deps.upsertSubscription({
          userId,
          stripeCustomerId: sub.stripe_customer_id,
          stripeSubscriptionId: preferred.id,
          status: mapped.status,
          cancelAtPeriodEnd: Boolean(preferred.cancel_at_period_end),
          periodStart: mapped.periodStart,
          periodEnd: mapped.periodEnd,
          effectiveExpiresAt: mapped.effectiveExpiresAt,
          billingRootHash: hash,
        });
        sub = {
          found: true,
          is_comped: false,
          user_id: userId,
          stripe_customer_id: sub.stripe_customer_id,
          stripe_subscription_id: preferred.id,
          status: mapped.status,
          period_start: mapped.periodStart,
          period_end: mapped.periodEnd,
          effective_expires_at: mapped.effectiveExpiresAt,
          billing_root_hash: hash,
        };
      } else {
        await deps.upsertSubscription({
          userId,
          stripeCustomerId: sub.stripe_customer_id,
          stripeSubscriptionId: null,
          status: 'expired',
          cancelAtPeriodEnd: false,
          periodStart: null,
          periodEnd: null,
          effectiveExpiresAt: null,
          billingRootHash: null,
        });
      }
    }
  }

  if (!isCurrentlyActive(sub) || !sub.period_start || !sub.period_end) {
    return jsonResponse(
      req,
      403,
      {
        error_code: 'pro_required',
        message: 'An active Block12 Pro subscription is required for One-Tap AI generation.',
        request_id: requestId,
      },
      allowedOrigins
    );
  }

  const hmacSecret = deps.getEnv('BILLING_HASH_HMAC_SECRET') || 'dev-hmac-secret';
  const billingRootHash =
    sub.billing_root_hash ||
    (sub.stripe_subscription_id
      ? await hmacSha256Hex(hmacSecret, sub.stripe_subscription_id)
      : `comped:${userId}`);

  // 5. Acquire atomic 180s quota lease
  const lease = await deps.reserveQuotaLease({
    billingRootHash,
    periodStart: sub.period_start,
    periodEnd: sub.period_end,
    idempotencyKey,
  });

  if (lease.status === 'key_already_released') {
    return jsonResponse(
      req,
      409,
      {
        error_code: 'key_already_released',
        message: 'Previous attempt failed; tap Generate again to start a fresh request.',
        request_id: requestId,
      },
      allowedOrigins
    );
  }
  if (lease.status === 'in_flight') {
    return jsonResponse(
      req,
      409,
      {
        error_code: 'in_flight',
        message: 'Your plan is still generating. Retrying shortly...',
        request_id: requestId,
        retry_after: 5,
      },
      allowedOrigins,
      { 'Retry-After': '5' }
    );
  }
  if (lease.status === 'replay') {
    const recheck = await deps.checkIdempotency(idempotencyKey, userId);
    if (recheck.hit && recheck.response_payload) {
      return jsonResponse(
        req,
        200,
        { ...recheck.response_payload, request_id: requestId },
        allowedOrigins
      );
    }
    return jsonResponse(
      req,
      409,
      {
        error_code: 'replay_expired',
        message: 'Previous generation result expired. Please generate a new plan.',
        request_id: requestId,
      },
      allowedOrigins
    );
  }
  if (
    lease.status === 'rate_limited_hourly' ||
    lease.status === 'rate_limited_cycle' ||
    lease.status === 'quota_exhausted'
  ) {
    const messages: Record<string, string> = {
      rate_limited_hourly: 'Too many failed AI attempts this hour. Please wait and try again.',
      rate_limited_cycle: 'Too many failed AI attempts in this billing cycle.',
      quota_exhausted: 'You have used all 3 AI plan generations for this month.',
    };
    return jsonResponse(
      req,
      429,
      {
        error_code: lease.status,
        message: messages[lease.status],
        request_id: requestId,
      },
      allowedOrigins
    );
  }

  // 6. Call Gemini Flash under 90s AbortController timeout
  const geminiKey = deps.getEnv('GEMINI_API_KEY')?.trim();
  if (!geminiKey) {
    await deps.releaseQuotaLease(idempotencyKey);
    await deps.writeAudit({
      requestId,
      billingRootHash,
      status: 'released',
      errorCode: 'missing_api_key',
      stripeStatus: sub.status ?? 'active',
      quotaTransition: 'reserved->released',
    });
    return jsonResponse(
      req,
      503,
      { error_code: 'missing_api_key', message: 'AI service key not configured.', request_id: requestId },
      allowedOrigins
    );
  }

  const baseUrl = (
    deps.getEnv('GEMINI_API_BASE_URL')?.trim() || 'https://generativelanguage.googleapis.com'
  ).replace(/\/+$/, '');
  const model = deps.getEnv('GEMINI_MODEL')?.trim() || 'gemini-flash-latest';
  const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  const startAiMs = nowMs();

  const buildGeminiBody = (includeThinkingConfig: boolean) =>
    JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [{ text: buildProGeminiPrompt(intakeResult.data) }],
        },
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: normalizeBlueprintJsonSchema(),
        maxOutputTokens: 16384,
        ...(includeThinkingConfig
          ? { thinkingConfig: { thinkingLevel: 'minimal' } }
          : {}),
      },
    });

  let upstreamResp: Response;
  try {
    upstreamResp = await deps.fetchImpl(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': geminiKey,
      },
      body: buildGeminiBody(true),
    });
  } catch (err) {
    clearTimeout(timeoutId);
    await deps.releaseQuotaLease(idempotencyKey);
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const errorCode = isAbort ? 'gemini_timeout' : 'ai_output_invalid';
    await deps.writeAudit({
      requestId,
      billingRootHash,
      status: 'released',
      errorCode,
      stripeStatus: sub.status ?? 'active',
      quotaTransition: 'reserved->released',
      hopLatenciesMs: { gemini_ms: nowMs() - startAiMs },
    });
    return jsonResponse(
      req,
      isAbort ? 504 : 502,
      {
        error_code: errorCode,
        message: isAbort
          ? 'AI generation timed out after 90 seconds. No plan credit was used.'
          : 'Unable to reach AI generation service. No plan credit was used.',
        request_id: requestId,
      },
      allowedOrigins
    );
  }

  let preReadErrText: string | null = null;
  if (!upstreamResp.ok && upstreamResp.status === 400) {
    const errBody = await upstreamResp.text();
    if (errBody.toLowerCase().includes('thinking')) {
      try {
        upstreamResp = await deps.fetchImpl(endpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': geminiKey,
          },
          body: buildGeminiBody(false),
        });
      } catch {
        // Caught cleanly below as preReadErrText fallback
      }
    } else {
      preReadErrText = errBody;
    }
  }
  clearTimeout(timeoutId);
  const geminiLatency = nowMs() - startAiMs;

  if (!upstreamResp.ok) {
    await deps.releaseQuotaLease(idempotencyKey);
    const rawBodyText = preReadErrText ?? (await upstreamResp.text());
    const rawErr = rawBodyText.split(geminiKey).join('[redacted]').slice(0, 200);
    await deps.writeAudit({
      requestId,
      billingRootHash,
      status: 'released',
      errorCode: 'ai_output_invalid',
      stripeStatus: sub.status ?? 'active',
      quotaTransition: 'reserved->released',
      hopLatenciesMs: { gemini_ms: geminiLatency },
    });
    return jsonResponse(
      req,
      502,
      {
        error_code: 'ai_output_invalid',
        message: `AI returned HTTP ${upstreamResp.status}${rawErr ? `: ${rawErr}` : '.'} No plan credit was used.`,
        request_id: requestId,
      },
      allowedOrigins
    );
  }

  let geminiJson: Record<string, unknown>;
  try {
    geminiJson = (await upstreamResp.json()) as Record<string, unknown>;
  } catch {
    await deps.releaseQuotaLease(idempotencyKey);
    await deps.writeAudit({
      requestId,
      billingRootHash,
      status: 'released',
      errorCode: 'ai_output_invalid',
      stripeStatus: sub.status ?? 'active',
      quotaTransition: 'reserved->released',
      hopLatenciesMs: { gemini_ms: geminiLatency },
    });
    return jsonResponse(
      req,
      502,
      {
        error_code: 'ai_output_invalid',
        message: 'AI returned unreadable JSON. No plan credit was used.',
        request_id: requestId,
      },
      allowedOrigins
    );
  }

  const candidates = Array.isArray(geminiJson.candidates)
    ? (geminiJson.candidates as Array<Record<string, unknown>>)
    : [];
  const firstCandidate = candidates[0];
  const finishReason =
    typeof firstCandidate?.finishReason === 'string' ? firstCandidate.finishReason : 'UNKNOWN';
  const usage = geminiJson.usageMetadata as Record<string, unknown> | undefined;
  const thoughtsTokens =
    typeof usage?.thoughtsTokenCount === 'number' ? usage.thoughtsTokenCount : null;
  const outputTokens =
    typeof usage?.candidatesTokenCount === 'number' ? usage.candidatesTokenCount : null;

  if (!firstCandidate || finishReason !== 'STOP') {
    await deps.releaseQuotaLease(idempotencyKey);
    await deps.writeAudit({
      requestId,
      billingRootHash,
      status: 'released',
      errorCode: 'ai_output_invalid',
      stripeStatus: sub.status ?? 'active',
      quotaTransition: 'reserved->released',
      geminiFinishReason: finishReason,
      thoughtsTokens,
      outputTokens,
      hopLatenciesMs: { gemini_ms: geminiLatency },
    });
    return jsonResponse(
      req,
      502,
      {
        error_code: 'ai_output_invalid',
        message: 'AI did not finish generating a complete program. No plan credit was used.',
        request_id: requestId,
      },
      allowedOrigins
    );
  }

  const content = firstCandidate.content as Record<string, unknown> | undefined;
  const parts = Array.isArray(content?.parts)
    ? (content.parts as Array<Record<string, unknown>>)
    : [];
  const textPart =
    parts.find((part) => part.thought !== true && typeof part.text === 'string') ??
    parts.find((part) => typeof part.text === 'string');
  const rawText = typeof textPart?.text === 'string' ? textPart.text : '';

  let blueprintCandidate: unknown;
  try {
    blueprintCandidate = JSON.parse(rawText);
  } catch {
    await deps.releaseQuotaLease(idempotencyKey);
    await deps.writeAudit({
      requestId,
      billingRootHash,
      status: 'released',
      errorCode: 'ai_output_invalid',
      stripeStatus: sub.status ?? 'active',
      quotaTransition: 'reserved->released',
      geminiFinishReason: finishReason,
      thoughtsTokens,
      outputTokens,
      hopLatenciesMs: { gemini_ms: geminiLatency },
    });
    return jsonResponse(
      req,
      502,
      {
        error_code: 'ai_output_invalid',
        message: 'AI output was not valid JSON. No plan credit was used.',
        request_id: requestId,
      },
      allowedOrigins
    );
  }

  const bpResult = BlueprintSchema.safeParse(blueprintCandidate);
  if (!bpResult.success) {
    await deps.releaseQuotaLease(idempotencyKey);
    await deps.writeAudit({
      requestId,
      billingRootHash,
      status: 'released',
      errorCode: 'ai_output_invalid',
      stripeStatus: sub.status ?? 'active',
      quotaTransition: 'reserved->released',
      geminiFinishReason: finishReason,
      thoughtsTokens,
      outputTokens,
      hopLatenciesMs: { gemini_ms: geminiLatency },
    });
    return jsonResponse(
      req,
      502,
      {
        error_code: 'ai_output_invalid',
        message: 'AI program did not match required schema. No plan credit was used.',
        request_id: requestId,
      },
      allowedOrigins
    );
  }

  const invariantCheck = validateBlueprintInvariants(bpResult.data, intakeResult.data);
  if (!invariantCheck.ok) {
    await deps.releaseQuotaLease(idempotencyKey);
    await deps.writeAudit({
      requestId,
      billingRootHash,
      status: 'released',
      errorCode: 'ai_output_invalid',
      stripeStatus: sub.status ?? 'active',
      quotaTransition: 'reserved->released',
      geminiFinishReason: finishReason,
      thoughtsTokens,
      outputTokens,
      hopLatenciesMs: { gemini_ms: geminiLatency },
    });
    return jsonResponse(
      req,
      502,
      {
        error_code: 'ai_output_invalid',
        message: `${invariantCheck.reasons[0] ?? 'AI program failed validation.'} No plan credit was used.`,
        request_id: requestId,
      },
      allowedOrigins
    );
  }

  // 7. Guarded commit + idempotency cache + audit log
  const committedRows = await deps.commitQuotaLease(idempotencyKey);
  if (committedRows === 0) {
    await deps.writeAudit({
      requestId,
      billingRootHash,
      status: 'lease_expired',
      errorCode: 'lease_expired',
      stripeStatus: sub.status ?? 'active',
      quotaTransition: 'reserved->expired',
      geminiFinishReason: finishReason,
      thoughtsTokens,
      outputTokens,
      hopLatenciesMs: { gemini_ms: geminiLatency },
    });
    return jsonResponse(
      req,
      504,
      {
        error_code: 'lease_expired',
        message: 'Generation lease expired before completion. Please try again.',
        request_id: requestId,
      },
      allowedOrigins
    );
  }

  const responsePayload: {
    blueprint: Blueprint;
    request_id: string;
    schema_version: number;
  } = {
    blueprint: bpResult.data,
    request_id: requestId,
    schema_version: SCHEMA_VERSION,
  };

  await deps.saveIdempotency(idempotencyKey, userId, responsePayload);
  await deps.writeAudit({
    requestId,
    billingRootHash,
    status: 'committed',
    stripeStatus: sub.status ?? 'active',
    quotaTransition: 'reserved->committed',
    geminiFinishReason: finishReason,
    thoughtsTokens,
    outputTokens,
    hopLatenciesMs: { gemini_ms: geminiLatency },
  });

  return jsonResponse(req, 200, responsePayload, allowedOrigins);
}

export function createLiveGeneratePlanDeps(): GeneratePlanDeps {
  const client = createServiceClient();
  const stripeKey = Deno.env.get('STRIPE_SECRET_KEY')?.trim();
  const stripeBase = Deno.env.get('STRIPE_API_BASE_URL')?.trim();

  return {
    getEnv: (name) => Deno.env.get(name),
    verifyJwt: (authHeader) => verifyUserJwt(client.auth, authHeader),
    checkIdempotency: async (key, userId) => {
      const { data, error } = await client.rpc('service_check_idempotency', {
        p_idempotency_key: key,
        p_uid: userId,
      });
      if (error || !data) return { hit: false };
      return data as { hit: boolean; response_payload?: Record<string, unknown> };
    },
    getSubscription: async (userId) => {
      const { data, error } = await client.rpc('service_get_subscription', { p_uid: userId });
      if (error || !data) return { found: false, is_comped: false };
      return data as SubscriptionRow;
    },
    upsertSubscription: async (params) => {
      await client.rpc('service_upsert_subscription', {
        p_uid: params.userId,
        p_stripe_customer_id: params.stripeCustomerId,
        p_stripe_subscription_id: params.stripeSubscriptionId,
        p_status: params.status,
        p_cancel_at_period_end: params.cancelAtPeriodEnd,
        p_period_start: params.periodStart,
        p_period_end: params.periodEnd,
        p_effective_expires_at: params.effectiveExpiresAt,
        p_billing_root_hash: params.billingRootHash,
        p_last_event_created: null,
        p_synced_at: new Date().toISOString(),
      });
    },
    listCustomerStripeSubs: async (customerId) => {
      if (!stripeKey) return [];
      const stripe = createStripeClient(stripeKey, stripeBase);
      const res = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 3 });
      return res.data;
    },
    reserveQuotaLease: async (params) => {
      const { data, error } = await client.rpc('service_reserve_pro_quota_lease', {
        p_billing_root_hash: params.billingRootHash,
        p_period_start: params.periodStart,
        p_period_end: params.periodEnd,
        p_idempotency_key: params.idempotencyKey,
        p_lease_seconds: 180,
      });
      if (error || !data) return { status: 'quota_exhausted' };
      return data as { status: string };
    },
    commitQuotaLease: async (key) => {
      const { data } = await client.rpc('service_commit_pro_quota_lease', {
        p_idempotency_key: key,
      });
      return typeof data === 'number' ? data : 0;
    },
    releaseQuotaLease: async (key) => {
      const { data } = await client.rpc('service_release_pro_quota_lease', {
        p_idempotency_key: key,
      });
      return typeof data === 'number' ? data : 0;
    },
    saveIdempotency: async (key, userId, payload) => {
      await client.rpc('service_save_idempotency', {
        p_idempotency_key: key,
        p_uid: userId,
        p_response_payload: payload,
        p_ttl_seconds: 900,
      });
    },
    writeAudit: async (params) => {
      await client.rpc('service_write_generation_audit', {
        p_request_id: params.requestId,
        p_billing_root_hash: params.billingRootHash,
        p_status: params.status,
        p_error_code: params.errorCode ?? null,
        p_stripe_status: params.stripeStatus ?? null,
        p_quota_transition: params.quotaTransition ?? null,
        p_gemini_finish_reason: params.geminiFinishReason ?? null,
        p_thoughts_tokens: params.thoughtsTokens ?? null,
        p_output_tokens: params.outputTokens ?? null,
        p_hop_latencies_ms: params.hopLatenciesMs ?? null,
        p_schema_version: SCHEMA_VERSION,
      });
    },
    fetchImpl: fetch,
  };
}
