import { orderedBillingEnabled } from '../_shared/billingPolicy.ts';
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
  buildProGeminiSystemInstruction,
  computeIntakeFingerprint,
  createRateLimitChecker,
  createServiceClient,
  createStripeClient,
  createSubscriptionRpcDeps,
  createOrderedSubscriptionRpcDeps,
  handleOptions,
  hmacSha256Hex,
  jsonResponse,
  mapStripeSubscription,
  readLimitedText,
  reconcileExistingSubscription,
  requireBillingHashSecret,
  sha256Hex,
  verifySubscriptionMatchesPrice,
  verifyUserJwt,
  type OrderedSubscriptionRpcDeps,
  type OrderedSubscriptionState,
  type RateLimitCheckFn,
  type RpcClient,
  type SubscriptionDeps,
  type SubscriptionRow,
} from '../_shared/runtime.ts';

const MAX_REQUEST_BYTES = 16_384;
const GEMINI_TIMEOUT_MS = 90_000;
const COOLDOWN_MS = 60_000;

export interface GeneratePlanDeps extends SubscriptionDeps {
  getEnv: (name: string) => string | undefined;
  verifyJwt: (authHeader: string | null) => Promise<{ ok: true; user: User } | { ok: false }>;
  checkIdempotency: (
    key: string,
    userId: string
  ) => Promise<{
    hit: boolean;
    response_payload?: Record<string, unknown>;
    intake_fingerprint?: string | null;
  }>;
  listCustomerStripeSubs: (customerId: string) => Promise<Stripe.Subscription[]>;
  reserveQuotaLease: (params: {
    billingRootHash: string;
    periodStart: string;
    periodEnd: string;
    idempotencyKey: string;
    userId: string;
    intakeFingerprint: string;
    quotaLimit?: number;
  }) => Promise<{ status: string }>;
  releaseQuotaLease: (idempotencyKey: string, userId: string) => Promise<number>;
  commitLeaseAndSaveResult: (params: {
    idempotencyKey: string;
    userId: string;
    intakeFingerprint: string;
    responsePayload: Record<string, unknown>;
    ttlSeconds?: number;
  }) => Promise<{ status: string; response_payload?: Record<string, unknown> }>;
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
  orderedReconcile?: OrderedSubscriptionRpcDeps;
  retrieveStripeSubscription?: (subId: string) => Promise<Stripe.Subscription>;
  checkRateLimit?: RateLimitCheckFn;
}

export function isValidRequestId(raw: string | null): raw is string {
  return Boolean(raw && /^[A-Za-z0-9_-]{8,64}$/.test(raw.trim()));
}

async function safeWriteAudit(
  deps: GeneratePlanDeps,
  params: Parameters<GeneratePlanDeps['writeAudit']>[0]
): Promise<void> {
  try {
    await deps.writeAudit(params);
  } catch (err) {
    console.error('generate-plan: audit write failed (non-fatal)', err);
  }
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

  // Authenticate BEFORE reading/parsing request body to prevent unauthenticated memory/CPU DoS.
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

  if (deps.checkRateLimit) {
    const rl = await deps.checkRateLimit(`generate-plan:${userId}`, 20, 60);
    if (!rl.allowed) {
      return jsonResponse(
        req,
        429,
        { error_code: 'rate_limited', message: 'Too many requests. Please wait a moment and try again.', request_id: requestId },
        allowedOrigins,
        { 'Retry-After': String(rl.retryAfterSeconds ?? 60) }
      );
    }
  }

  const bodyRead = await readLimitedText(req, MAX_REQUEST_BYTES);
  if (!bodyRead.ok) {
    return jsonResponse(
      req,
      413,
      { error_code: 'payload_too_large', message: 'Request payload exceeds 16 KB limit.', request_id: requestId },
      allowedOrigins
    );
  }
  const rawBody = bodyRead.text;

  const idempotencyKey = req.headers.get('idempotency-key')?.trim();
  if (
    !idempotencyKey ||
    idempotencyKey.length < 8 ||
    idempotencyKey.length > 128 ||
    /[\x00-\x1f\x7f]/.test(idempotencyKey)
  ) {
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

  const intakeFingerprint = await computeIntakeFingerprint(intakeResult.data);

  const replayConflict = (errorCode: 'intake_changed' | 'key_already_released' | 'replay_expired') => {
    const messages = {
      intake_changed: 'This request key was already used with different intake answers. Tap Generate again to start a fresh request.',
      key_already_released: 'Previous attempt failed; tap Generate again to start a fresh request.',
      replay_expired: 'Previous generation result expired. Please generate a new plan.',
    };
    return jsonResponse(
      req,
      409,
      { error_code: errorCode, message: messages[errorCode], request_id: requestId },
      allowedOrigins
    );
  };

  const readCachedResponse = async () => {
    const cached = await deps.checkIdempotency(idempotencyKey, userId);
    if (!cached.hit || !cached.response_payload) return null;
    if (cached.intake_fingerprint !== intakeFingerprint) return replayConflict('intake_changed');
    return jsonResponse(
      req,
      200,
      { ...cached.response_payload, request_id: requestId },
      allowedOrigins
    );
  };

  const cached = await readCachedResponse();
  if (cached) return cached;

  let sub: SubscriptionRow;
  if (deps.orderedReconcile) {
    const ordered = deps.orderedReconcile;
    const currentNowMs = nowMs();
    let orderedRow: OrderedSubscriptionState;
    try {
      orderedRow = await ordered.getOrderedSubscription(userId);
    } catch {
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

    const isOrderedActive = (row: typeof orderedRow): boolean => {
      const checkNowMs = nowMs();
      if (!row.found) return false;
      const sMs = row.period_start ? Date.parse(row.period_start) : NaN;
      const eMs = row.effective_expires_at ? Date.parse(row.effective_expires_at) : NaN;
      if (!Number.isFinite(sMs) || !Number.isFinite(eMs) || sMs > checkNowMs || eMs <= checkNowMs) {
        return false;
      }
      if (row.is_comped) {
        return true;
      }
      if (row.needs_reconciliation) return false;
      return row.status === 'active' || row.status === 'in_grace_period';
    };

    if (
      !isOrderedActive(orderedRow) &&
      orderedRow.found &&
      !orderedRow.is_comped &&
      orderedRow.stripe_customer_id &&
      orderedRow.stripe_subscription_id &&
      deps.retrieveStripeSubscription
    ) {
      const syncedMs = orderedRow.synced_at ? Date.parse(orderedRow.synced_at) : NaN;
      const isFresh =
        !orderedRow.needs_reconciliation &&
        Boolean(orderedRow.synced_at) &&
        Number.isFinite(syncedMs) &&
        syncedMs <= currentNowMs &&
        currentNowMs - syncedMs < COOLDOWN_MS;
      if (!isFresh) {
        let reusedInitial = false;
        const outcome = await reconcileExistingSubscription(userId, {
          getOrderedSubscription: async (uid) => {
            if (!reusedInitial && uid === userId) {
              reusedInitial = true;
              return orderedRow;
            }
            return await ordered.getOrderedSubscription(uid);
          },
          reconcileSubscription: ordered.reconcileSubscription,
          nowIso: () => new Date(nowMs()).toISOString(),
          fetchProviderEvidence: async (ctx) => {
            const stripeSub = await deps.retrieveStripeSubscription!(ctx.stripeSubscriptionId);
            const subId = typeof stripeSub?.id === 'string' ? stripeSub.id.trim() : '';
            const custId =
              typeof stripeSub?.customer === 'string'
                ? stripeSub.customer.trim()
                : typeof stripeSub?.customer?.id === 'string'
                  ? stripeSub.customer.id.trim()
                  : '';
            const metaUid =
              typeof stripeSub?.metadata?.supabase_user_id === 'string'
                ? stripeSub.metadata.supabase_user_id.trim()
                : '';
            if (
              !subId ||
              subId !== ctx.stripeSubscriptionId ||
              !custId ||
              custId !== ctx.stripeCustomerId ||
              (metaUid && metaUid !== ctx.userId) ||
              !verifySubscriptionMatchesPrice(stripeSub, deps.getEnv('STRIPE_PRO_MONTHLY_PRICE_ID'))
            ) {
              throw new Error('ownership_mismatch');
            }
            if (
              (stripeSub.status !== 'active' &&
                stripeSub.status !== 'trialing' &&
                stripeSub.status !== 'canceled' &&
                stripeSub.status !== 'incomplete_expired') ||
              typeof stripeSub.cancel_at_period_end !== 'boolean'
            ) {
              throw new Error('ambiguous_status');
            }
            const status =
              stripeSub.status === 'active' || stripeSub.status === 'trialing'
                ? 'active'
                : 'expired';
            const pStart =
              typeof stripeSub.current_period_start === 'number' &&
              Number.isSafeInteger(stripeSub.current_period_start) &&
              stripeSub.current_period_start > 0
                ? new Date(stripeSub.current_period_start * 1000).toISOString()
                : null;
            const pEnd =
              typeof stripeSub.current_period_end === 'number' &&
              Number.isSafeInteger(stripeSub.current_period_end) &&
              stripeSub.current_period_end > 0
                ? new Date(stripeSub.current_period_end * 1000).toISOString()
                : null;
            if (status === 'active' && (!pStart || Date.parse(pStart) > nowMs())) {
              throw new Error('future_period_start');
            }
            const hash = await hmacSha256Hex(
              requireBillingHashSecret(deps.getEnv('BILLING_HASH_HMAC_SECRET')),
              subId
            );
            return {
              stripeCustomerId: custId,
              stripeSubscriptionId: subId,
              status,
              cancelAtPeriodEnd: stripeSub.cancel_at_period_end === true,
              periodStart: pStart,
              periodEnd: pEnd,
              effectiveExpiresAt: pEnd,
              billingRootHash: hash,
              providerEventCreated: null,
            };
          },
        });
        if (outcome.ok) {
          try {
            orderedRow = await ordered.getOrderedSubscription(userId);
          } catch {
            orderedRow = { ...orderedRow, status: 'expired' as const, needs_reconciliation: true };
          }
        }
      }
    }

    if (!isOrderedActive(orderedRow) || !orderedRow.period_start || !orderedRow.period_end) {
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
    sub = orderedRow;
  } else {
    sub = await deps.getSubscription(userId);
  }
  const isCurrentlyActive = (row: SubscriptionRow): boolean =>
    Boolean(
      row.found &&
        (row.is_comped ||
          (!row.needs_reconciliation &&
            (row.status === 'active' || row.status === 'in_grace_period') &&
            row.effective_expires_at &&
            Date.parse(row.effective_expires_at) > nowMs()))
    );

  if (!deps.orderedReconcile && !isCurrentlyActive(sub) && sub.found && sub.stripe_customer_id) {
    const syncedAtMs = sub.synced_at ? Date.parse(sub.synced_at) : 0;
    if (!sub.synced_at || nowMs() - syncedAtMs >= COOLDOWN_MS) {
      const stripeSubs = await deps.listCustomerStripeSubs(sub.stripe_customer_id);
      const preferred =
        stripeSubs.find((s) => s.status === 'active' || s.status === 'trialing') ??
        stripeSubs.find((s) => s.status === 'past_due') ??
        stripeSubs[0];

      if (preferred) {
        const mapped = mapStripeSubscription(preferred);
        const hmacSecret = requireBillingHashSecret(deps.getEnv('BILLING_HASH_HMAC_SECRET'));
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

  const billingRootHash =
    sub.billing_root_hash ||
    (sub.stripe_subscription_id
      ? await hmacSha256Hex(
          requireBillingHashSecret(deps.getEnv('BILLING_HASH_HMAC_SECRET')),
          sub.stripe_subscription_id
        )
      : `comped:${await sha256Hex(userId)}`);

  let quotaLimit: number | undefined;
  const parseAllowance = (name: string): number | undefined => {
    const raw = deps.getEnv(name)?.trim() ?? '';
    if (!/^\d+$/.test(raw)) return undefined;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };
  const trialAllowance = parseAllowance('BLOCK12_TRIAL_AI_ALLOWANCE');
  const paidAllowance = parseAllowance('BLOCK12_PAID_AI_ALLOWANCE');
  if (deps.orderedReconcile && (trialAllowance !== undefined || paidAllowance !== undefined)) {
    if (sub.is_comped) {
      if (paidAllowance === undefined) {
        return jsonResponse(
          req,
          503,
          {
            error_code: 'quota_policy_not_configured',
            message: 'Subscription allowance policy is not configured.',
            request_id: requestId,
          },
          allowedOrigins
        );
      }
      quotaLimit = paidAllowance;
    } else if (sub.stripe_subscription_id) {
      if (!deps.retrieveStripeSubscription) {
        return jsonResponse(
          req,
          503,
          {
            error_code: 'subscription_unavailable',
            message: 'Unable to verify subscription allowance. Please retry.',
            request_id: requestId,
          },
          allowedOrigins
        );
      }
      let liveStripeSub: Stripe.Subscription;
      try {
        liveStripeSub = await deps.retrieveStripeSubscription(sub.stripe_subscription_id);
      } catch {
        return jsonResponse(
          req,
          503,
          {
            error_code: 'subscription_unavailable',
            message: 'Unable to verify subscription allowance. Please retry.',
            request_id: requestId,
          },
          allowedOrigins
        );
      }
      const liveSubCust =
        typeof liveStripeSub.customer === 'string'
          ? liveStripeSub.customer.trim()
          : typeof liveStripeSub.customer?.id === 'string'
            ? liveStripeSub.customer.id.trim()
            : '';
      if (
        liveStripeSub.id !== sub.stripe_subscription_id ||
        (sub.stripe_customer_id && liveSubCust !== sub.stripe_customer_id) ||
        !verifySubscriptionMatchesPrice(liveStripeSub, deps.getEnv('STRIPE_PRO_MONTHLY_PRICE_ID'))
      ) {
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
      if (liveStripeSub.status === 'trialing') {
        if (trialAllowance === undefined) {
          return jsonResponse(
            req,
            503,
            {
              error_code: 'quota_policy_not_configured',
              message: 'Trial allowance policy is not configured.',
              request_id: requestId,
            },
            allowedOrigins
          );
        }
        quotaLimit = trialAllowance;
      } else if (
        liveStripeSub.status === 'active' ||
        (sub.status === 'in_grace_period' && liveStripeSub.status === 'past_due')
      ) {
        if (paidAllowance === undefined) {
          return jsonResponse(
            req,
            503,
            {
              error_code: 'quota_policy_not_configured',
              message: 'Paid allowance policy is not configured.',
              request_id: requestId,
            },
            allowedOrigins
          );
        }
        quotaLimit = paidAllowance;
      } else {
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
    }
  }

  const lease = await deps.reserveQuotaLease({
    billingRootHash,
    periodStart: sub.period_start,
    periodEnd: sub.period_end,
    idempotencyKey,
    userId,
    intakeFingerprint,
    ...(quotaLimit !== undefined ? { quotaLimit } : {}),
  });

  if (lease.status === 'key_already_released') return replayConflict(lease.status);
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
    return (await readCachedResponse()) ?? replayConflict('replay_expired');
  }
  if (
    lease.status === 'rate_limited_hourly' ||
    lease.status === 'rate_limited_cycle' ||
    lease.status === 'quota_exhausted'
  ) {
    const quotaExhaustedMessage =
      quotaLimit === 0
        ? 'No AI plan generations are included in this period.'
        : quotaLimit === 1
          ? 'You have used all 1 AI plan generation for this period.'
          : quotaLimit !== undefined && quotaLimit !== 3
            ? `You have used all ${quotaLimit} AI plan generations for this period.`
            : 'You have used all 3 AI plan generations for this month.';
    const messages: Record<string, string> = {
      rate_limited_hourly: 'Too many failed AI attempts this hour. Please wait and try again.',
      rate_limited_cycle: 'Too many failed AI attempts in this billing cycle.',
      quota_exhausted: quotaExhaustedMessage,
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
  if (lease.status !== 'reserved') {
    return jsonResponse(
      req,
      503,
      {
        error_code: 'quota_unavailable',
        message: 'Unable to reserve an AI generation credit right now. Please try again.',
        request_id: requestId,
      },
      allowedOrigins
    );
  }

  const releaseWithError = async (
    errorCode: 'missing_api_key' | 'gemini_timeout' | 'ai_output_invalid',
    message: string,
    diagnostics?: {
      hopLatenciesMs: { gemini_ms: number };
      geminiFinishReason?: string;
      thoughtsTokens?: number | null;
      outputTokens?: number | null;
    }
  ) => {
    await deps.releaseQuotaLease(idempotencyKey, userId);
    await safeWriteAudit(deps, {
      requestId,
      billingRootHash,
      status: 'released',
      errorCode,
      stripeStatus: sub.status ?? 'active',
      quotaTransition: 'reserved->released',
      ...diagnostics,
    });
    const status = { missing_api_key: 503, gemini_timeout: 504, ai_output_invalid: 502 };
    return jsonResponse(
      req,
      status[errorCode],
      { error_code: errorCode, message, request_id: requestId },
      allowedOrigins
    );
  };

  const geminiKey = deps.getEnv('GEMINI_API_KEY')?.trim();
  if (!geminiKey) {
    return releaseWithError('missing_api_key', 'AI service key not configured.');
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
      systemInstruction: {
        parts: [{ text: buildProGeminiSystemInstruction() }],
      },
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

  const requestGemini = (includeThinking: boolean) =>
    deps.fetchImpl(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': geminiKey,
      },
      body: buildGeminiBody(includeThinking),
    });

  let upstreamResp: Response;
  try {
    upstreamResp = await requestGemini(true);
    if (upstreamResp.status === 400 && (await upstreamResp.text()).toLowerCase().includes('thinking')) {
      upstreamResp = await requestGemini(false);
    }
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'AbortError';
    return releaseWithError(
      timedOut ? 'gemini_timeout' : 'ai_output_invalid',
      timedOut
        ? 'AI generation timed out after 90 seconds. No plan credit was used.'
        : 'Unable to reach AI generation service. No plan credit was used.',
      { hopLatenciesMs: { gemini_ms: nowMs() - startAiMs } }
    );
  } finally {
    clearTimeout(timeoutId);
  }

  const hopLatenciesMs = { gemini_ms: nowMs() - startAiMs };
  if (!upstreamResp.ok) {
    if (!upstreamResp.bodyUsed) await upstreamResp.body?.cancel().catch(() => undefined);
    return releaseWithError(
      'ai_output_invalid',
      'The AI service could not generate your plan. No plan credit was used.',
      { hopLatenciesMs }
    );
  }

  let geminiJson: Record<string, unknown>;
  try {
    geminiJson = (await upstreamResp.json()) as Record<string, unknown>;
  } catch {
    return releaseWithError('ai_output_invalid', 'AI returned unreadable JSON. No plan credit was used.', {
      hopLatenciesMs,
    });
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

  const invalidOutput = (message: string) =>
    releaseWithError('ai_output_invalid', message, {
      hopLatenciesMs,
      geminiFinishReason: finishReason,
      thoughtsTokens,
      outputTokens,
    });

  if (!firstCandidate || finishReason !== 'STOP') {
    return invalidOutput('AI did not finish generating a complete program. No plan credit was used.');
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
    return invalidOutput('AI output was not valid JSON. No plan credit was used.');
  }

  const bpResult = BlueprintSchema.safeParse(blueprintCandidate);
  if (!bpResult.success) {
    return invalidOutput('AI program did not match required schema. No plan credit was used.');
  }

  const invariantCheck = validateBlueprintInvariants(bpResult.data, intakeResult.data);
  if (!invariantCheck.ok) {
    return invalidOutput(`${invariantCheck.reasons[0] ?? 'AI program failed validation.'} No plan credit was used.`);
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

  if (deps.orderedReconcile) {
    let postAiRow: OrderedSubscriptionState;
    try {
      postAiRow = await deps.orderedReconcile.getOrderedSubscription(userId);
    } catch {
      await deps.releaseQuotaLease(idempotencyKey, userId);
      await safeWriteAudit(deps, {
        requestId,
        billingRootHash,
        status: 'released',
        errorCode: 'pro_required',
        stripeStatus: sub.status ?? 'active',
        quotaTransition: 'reserved->released',
        geminiFinishReason: finishReason,
        thoughtsTokens,
        outputTokens,
        hopLatenciesMs,
      });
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
    const postCheckMs = nowMs();
    const psMs = postAiRow.period_start ? Date.parse(postAiRow.period_start) : NaN;
    const peMs = postAiRow.effective_expires_at ? Date.parse(postAiRow.effective_expires_at) : NaN;
    const stillActive =
      postAiRow.found &&
      Number.isFinite(psMs) &&
      Number.isFinite(peMs) &&
      psMs <= postCheckMs &&
      peMs > postCheckMs &&
      (postAiRow.is_comped ||
        (!postAiRow.needs_reconciliation &&
          (postAiRow.status === 'active' || postAiRow.status === 'in_grace_period')));
    if (!stillActive) {
      await deps.releaseQuotaLease(idempotencyKey, userId);
      await safeWriteAudit(deps, {
        requestId,
        billingRootHash,
        status: 'released',
        errorCode: 'pro_required',
        stripeStatus: postAiRow.status ?? 'expired',
        quotaTransition: 'reserved->released',
        geminiFinishReason: finishReason,
        thoughtsTokens,
        outputTokens,
        hopLatenciesMs,
      });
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
  }

  const commit = await deps.commitLeaseAndSaveResult({
    idempotencyKey,
    userId,
    intakeFingerprint,
    responsePayload,
  });

  if (commit.status === 'lease_expired') {
    await safeWriteAudit(deps, {
      requestId,
      billingRootHash,
      status: 'lease_expired',
      errorCode: 'lease_expired',
      stripeStatus: sub.status ?? 'active',
      quotaTransition: 'reserved->expired',
      geminiFinishReason: finishReason,
      thoughtsTokens,
      outputTokens,
      hopLatenciesMs,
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
  if (commit.status === 'intake_mismatch') {
    return jsonResponse(
      req,
      409,
      {
        error_code: 'intake_changed',
        message:
          'A newer request with different intake answers superseded this one. Tap Generate again.',
        request_id: requestId,
      },
      allowedOrigins
    );
  }
  if (commit.status === 'replay_expired' || commit.status === 'key_already_released') {
    return replayConflict(commit.status);
  }
  if (commit.status === 'replay') {
    return jsonResponse(
      req,
      200,
      { ...(commit.response_payload ?? {}), request_id: requestId },
      allowedOrigins
    );
  }
  if (commit.status !== 'committed') {
    throw new Error(`Unexpected quota commit status: ${commit.status}`);
  }

  await safeWriteAudit(deps, {
    requestId,
    billingRootHash,
    status: 'committed',
    stripeStatus: sub.status ?? 'active',
    quotaTransition: 'reserved->committed',
    geminiFinishReason: finishReason,
    thoughtsTokens,
    outputTokens,
    hopLatenciesMs,
  });

  return jsonResponse(req, 200, responsePayload, allowedOrigins);
}

export function createGeneratePlanQuotaRpcDeps(client: RpcClient): Pick<
  GeneratePlanDeps,
  'reserveQuotaLease' | 'commitLeaseAndSaveResult' | 'releaseQuotaLease'
> {
  return {
    reserveQuotaLease: async (params) => {
      const rpcArgs: Record<string, unknown> = {
        p_billing_root_hash: params.billingRootHash,
        p_period_start: params.periodStart,
        p_period_end: params.periodEnd,
        p_idempotency_key: params.idempotencyKey,
        p_uid: params.userId,
        p_intake_fingerprint: params.intakeFingerprint,
        p_lease_seconds: 180,
      };
      if (params.quotaLimit !== undefined) {
        rpcArgs.p_quota_limit = params.quotaLimit;
      }
      const { data, error } = await client.rpc('service_reserve_pro_quota_lease', rpcArgs);
      if (error) {
        throw new Error(`Quota lease reservation failed: ${error.message ?? 'unknown error'}`);
      }
      if (!data) {
        throw new Error('Quota lease reservation returned no result');
      }
      return data as { status: string };
    },
    commitLeaseAndSaveResult: async (params) => {
      const { data, error } = await client.rpc('service_commit_lease_and_save_result', {
        p_idempotency_key: params.idempotencyKey,
        p_uid: params.userId,
        p_intake_fingerprint: params.intakeFingerprint,
        p_response_payload: params.responsePayload,
        p_ttl_seconds: params.ttlSeconds ?? 900,
      });
      if (error) {
        throw new Error(`Quota lease commit failed: ${error.message ?? 'unknown error'}`);
      }
      if (!data || typeof (data as { status?: unknown }).status !== 'string') {
        throw new Error('Quota lease commit returned no result');
      }
      return data as { status: string; response_payload?: Record<string, unknown> };
    },
    releaseQuotaLease: async (key, userId) => {
      const { data } = await client.rpc('service_release_pro_quota_lease', {
        p_idempotency_key: key,
        p_uid: userId,
      });
      return typeof data === 'number' ? data : 0;
    },
  };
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
      if (error || !data) {
        throw new Error(`Idempotency check failed: ${error?.message ?? 'no result'}`);
      }
      return data as {
        hit: boolean;
        response_payload?: Record<string, unknown>;
        intake_fingerprint?: string | null;
      };
    },
    ...createSubscriptionRpcDeps(client),
    ...(orderedBillingEnabled(name => Deno.env.get(name)) ? {
      orderedReconcile: createOrderedSubscriptionRpcDeps(client),
      retrieveStripeSubscription: (id: string) => {
        if (!stripeKey) throw Error('Stripe is unavailable');
        return createStripeClient(stripeKey, stripeBase).subscriptions.retrieve(id);
      },
    } : {}),
    listCustomerStripeSubs: async (customerId) => {
      if (!stripeKey) return [];
      const stripe = createStripeClient(stripeKey, stripeBase);
      const subs: Stripe.Subscription[] = [];
      for await (const s of stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 })) {
        subs.push(s);
      }
      return subs;
    },
    checkRateLimit: createRateLimitChecker(client),
    ...createGeneratePlanQuotaRpcDeps(client),
    writeAudit: async (params) => {
      const { error } = await client.rpc('service_write_generation_audit', {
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
      if (error) {
        throw new Error(`Generation audit failed: ${error.message ?? 'unknown error'}`);
      }
    },
    fetchImpl: fetch,
  };
}
