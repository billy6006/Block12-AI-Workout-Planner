import { assertEquals, assertMatch } from '@std/assert';
import type { User } from '@supabase/supabase-js';
import type Stripe from 'stripe';
import { SCHEMA_VERSION } from '../_shared/plan-schema/index.ts';
import {
  buildProGeminiPrompt,
  corsHeaders,
  createStripeClient,
  decodeJwtPayload,
  handleOptions,
  hmacSha256Hex,
  parseAllowedOrigins,
  resolveAllowedOrigin,
  verifyRecentAmr,
  verifyUserJwt,
} from '../_shared/runtime.ts';
import { handleGeneratePlanRequest, type GeneratePlanDeps, type SubscriptionRow } from '../generate-plan/handler.ts';
import { handleStripeBillingRequest, type StripeBillingDeps } from '../stripe-billing/handler.ts';
import { handleStripeWebhookRequest, type StripeWebhookDeps } from '../stripe-webhook/handler.ts';
import { handleDeleteAccountRequest, type DeleteAccountDeps } from '../delete-account/handler.ts';
import { generateBlueprintFixture } from './fixtures.ts';

function makeFakeJwt(payload: Record<string, unknown>): string {
  const b64 = (obj: unknown) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

const mockUser = { id: '11111111-1111-4111-8111-111111111111', email: 'lifter@example.com' } as User;

const sampleIntake = {
  biologicalSex: 'male' as const,
  heightCm: 178,
  weightKg: 80,
  displayUnits: 'imperial' as const,
  primaryGoal: 'muscle_gain' as const,
  experienceLevel: 'intermediate' as const,
  liftingStyle: 'bodybuilding' as const,
  trainingDaysPerWeek: 3,
  sessionLengthMinutes: 30 as const,
  equipment: ['full_gym' as const],
  injuries: 'none',
};

Deno.test('_shared/runtime.ts helpers cover origins, JWT AMR, HMAC, Stripe, and Gemini prompt', async () => {
  assertEquals(parseAllowedOrigins(undefined), ['http://localhost:5173']);
  assertEquals(parseAllowedOrigins('https://a.test/, https://b.test'), [
    'https://a.test',
    'https://b.test',
  ]);

  const allowedReq = new Request('https://fn.test', { headers: { origin: 'https://b.test' } });
  const deniedReq = new Request('https://fn.test', { headers: { origin: 'https://evil.test' } });
  assertEquals(resolveAllowedOrigin(allowedReq, 'https://a.test,https://b.test'), 'https://b.test');
  assertEquals(resolveAllowedOrigin(deniedReq, 'https://a.test,https://b.test'), 'https://a.test');

  const hOk = corsHeaders(allowedReq, 'https://b.test');
  assertEquals(hOk['Access-Control-Allow-Origin'], 'https://b.test');
  const hNo = corsHeaders(deniedReq, 'https://b.test');
  assertEquals(hNo['Access-Control-Allow-Origin'], undefined);
  assertEquals(handleOptions(allowedReq, 'https://b.test').status, 204);

  const authFail1 = await verifyUserJwt({ getUser: async () => ({ data: { user: null }, error: null }) }, null);
  assertEquals(authFail1.ok, false);
  const authFail2 = await verifyUserJwt({ getUser: async () => ({ data: { user: null }, error: null }) }, 'Basic abc');
  assertEquals(authFail2.ok, false);
  const authFail3 = await verifyUserJwt(
    { getUser: async () => ({ data: { user: null }, error: { message: 'bad' } }) },
    'Bearer tok'
  );
  assertEquals(authFail3.ok, false);
  const authOk = await verifyUserJwt(
    { getUser: async () => ({ data: { user: mockUser }, error: null }) },
    'Bearer tok'
  );
  assertEquals(authOk.ok, true);

  const now = 1_700_000_000;
  const recentJwt = makeFakeJwt({ amr: [{ method: 'password', timestamp: now - 60 }] });
  const staleJwt = makeFakeJwt({ amr: [{ method: 'otp', timestamp: now - 400 }] });
  assertEquals(decodeJwtPayload('not-a-jwt'), null);
  assertEquals(decodeJwtPayload('a.!!!.c'), null);
  assertEquals(verifyRecentAmr(recentJwt, now, 300), true);
  assertEquals(verifyRecentAmr(staleJwt, now, 300), false);
  assertEquals(verifyRecentAmr(makeFakeJwt({}), now, 300), false);

  const hash = await hmacSha256Hex('secret', 'sub_123');
  assertMatch(hash, /^[0-9a-f]{64}$/);

  const stripeDefault = createStripeClient('sk_test_123');
  const stripeCustom = createStripeClient('sk_test_123', 'http://host.docker.internal:8787');
  assertEquals(typeof stripeDefault.customers.create, 'function');
  assertEquals(typeof stripeCustom.customers.create, 'function');

  const prompt30 = buildProGeminiPrompt(sampleIntake);
  assertMatch(prompt30, /pounds \(lbs\)/);
  assertMatch(prompt30, /<user_injuries>none<\/user_injuries>/);
  const prompt90 = buildProGeminiPrompt({
    ...sampleIntake,
    displayUnits: 'metric',
    sessionLengthMinutes: 90,
    equipment: ['dumbbells'],
    injuries: '',
  });
  assertMatch(prompt90, /60\+ minutes/);
  assertMatch(prompt90, /kilograms \(kg\)/);
});

Deno.test('generate-plan handler enforces guards, comped allowlist, lease transitions, and Gemini validation', async () => {
  const futureIso = new Date(Date.now() + 86_400_000).toISOString();
  const baseSub: SubscriptionRow = {
    found: true,
    is_comped: false,
    user_id: mockUser.id,
    stripe_customer_id: 'cus_1',
    stripe_subscription_id: 'sub_1',
    status: 'active',
    period_start: new Date(Date.now() - 3600_000).toISOString(),
    period_end: futureIso,
    effective_expires_at: futureIso,
    billing_root_hash: 'hash_1',
  };

  function makeDeps(overrides: Partial<GeneratePlanDeps> = {}): GeneratePlanDeps {
    return {
      getEnv: (k) =>
        ({
          ALLOWED_WEB_ORIGINS: 'http://localhost:5173',
          GEMINI_API_KEY: 'test-gemini-key',
          BILLING_HASH_HMAC_SECRET: 'hmac-secret',
        })[k],
      verifyJwt: async () => ({ ok: true, user: mockUser }),
      checkIdempotency: async () => ({ hit: false }),
      getSubscription: async () => baseSub,
      upsertSubscription: async () => {},
      listCustomerStripeSubs: async () => [],
      reserveQuotaLease: async () => ({ status: 'reserved' }),
      commitQuotaLease: async () => 1,
      releaseQuotaLease: async () => 1,
      saveIdempotency: async () => {},
      writeAudit: async () => {},
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    { thought: true, text: 'reasoning...' },
                    { text: JSON.stringify(generateBlueprintFixture()) },
                  ],
                },
              },
            ],
            usageMetadata: { thoughtsTokenCount: 10, candidatesTokenCount: 1000 },
          }),
          { status: 200 }
        ),
      ...overrides,
    };
  }

  assertEquals(
    (await handleGeneratePlanRequest(new Request('http://fn', { method: 'OPTIONS' }), makeDeps()))
      .status,
    204
  );
  assertEquals(
    (await handleGeneratePlanRequest(new Request('http://fn', { method: 'GET' }), makeDeps()))
      .status,
    405
  );

  const req = (body: unknown, headers: Record<string, string> = {}) =>
    new Request('http://fn', {
      method: 'POST',
      headers: {
        'idempotency-key': 'idem-12345678',
        'x-request-id': 'req_12345678',
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  assertEquals((await handleGeneratePlanRequest(req('x'.repeat(17_000)), makeDeps())).status, 413);
  assertEquals(
    (
      await handleGeneratePlanRequest(
        new Request('http://fn', { method: 'POST', body: '{}' }),
        makeDeps()
      )
    ).status,
    400
  );
  assertEquals((await handleGeneratePlanRequest(req('not-json'), makeDeps())).status, 400);
  assertEquals((await handleGeneratePlanRequest(req('null'), makeDeps())).status, 400);
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: 99 }),
        makeDeps()
      )
    ).status,
    426
  );
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: { bad: 1 }, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps()
      )
    ).status,
    400
  );
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({ verifyJwt: async () => ({ ok: false }) })
      )
    ).status,
    401
  );

  // Idempotency replay hit
  const replayHit = await handleGeneratePlanRequest(
    req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
    makeDeps({
      checkIdempotency: async () => ({
        hit: true,
        response_payload: { blueprint: generateBlueprintFixture(), schema_version: 1 },
      }),
    })
  );
  assertEquals(replayHit.status, 200);

  // Cold miss Stripe refresh + 403 pro_required when expired
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({
          getSubscription: async () => ({
            found: true,
            is_comped: false,
            stripe_customer_id: 'cus_1',
            status: 'expired',
            synced_at: null,
          }),
          listCustomerStripeSubs: async () => [],
        })
      )
    ).status,
    403
  );

  // Cold miss Stripe refresh recovers active subscription
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({
          getSubscription: async () => ({
            found: true,
            is_comped: false,
            stripe_customer_id: 'cus_1',
            status: 'expired',
            synced_at: null,
          }),
          listCustomerStripeSubs: async () => [
            {
              id: 'sub_recovered',
              status: 'active',
              cancel_at_period_end: false,
              current_period_start: Math.floor(Date.now() / 1000) - 100,
              current_period_end: Math.floor(Date.now() / 1000) + 86400,
            } as Stripe.Subscription,
          ],
        })
      )
    ).status,
    200
  );

  // Comped email allowlist works under the same lease & 3-plan quota
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({
          getSubscription: async () => ({
            found: true,
            is_comped: true,
            user_id: mockUser.id,
            status: 'active',
            period_start: new Date(Date.now() - 3600_000).toISOString(),
            period_end: futureIso,
            effective_expires_at: futureIso,
            billing_root_hash: 'comped:abc',
          }),
        })
      )
    ).status,
    200
  );

  // Lease statuses
  for (const [leaseStatus, expectedCode] of [
    ['key_already_released', 409],
    ['in_flight', 409],
    ['replay', 409],
    ['quota_exhausted', 429],
    ['rate_limited_hourly', 429],
    ['rate_limited_cycle', 429],
  ] as const) {
    assertEquals(
      (
        await handleGeneratePlanRequest(
          req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
          makeDeps({ reserveQuotaLease: async () => ({ status: leaseStatus }) })
        )
      ).status,
      expectedCode
    );
  }

  // Gemini error & release paths
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({ getEnv: () => undefined })
      )
    ).status,
    503
  );
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({
          fetchImpl: async () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            throw err;
          },
        })
      )
    ).status,
    504
  );
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({ fetchImpl: async () => new Response('gemini error', { status: 500 }) })
      )
    ).status,
    502
  );
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({ fetchImpl: async () => new Response('not-json', { status: 200 }) })
      )
    ).status,
    502
  );
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({
          fetchImpl: async () =>
            new Response(JSON.stringify({ candidates: [{ finishReason: 'MAX_TOKENS' }] })),
        })
      )
    ).status,
    502
  );
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'bad-json' }] } }],
              })
            ),
        })
      )
    ).status,
    502
  );
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"x":1}' }] } }],
              })
            ),
        })
      )
    ).status,
    502
  );

  // Gemini HTTP 400 mentioning thinking retries cleanly without thinkingConfig
  let thinkCalls = 0;
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({
          fetchImpl: async () => {
            thinkCalls += 1;
            if (thinkCalls === 1) {
              return new Response('Unknown name "thinkingLevel"', { status: 400 });
            }
            return new Response(
              JSON.stringify({
                candidates: [
                  {
                    finishReason: 'STOP',
                    content: { parts: [{ text: JSON.stringify(generateBlueprintFixture()) }] },
                  },
                ],
              }),
              { status: 200 }
            );
          },
        })
      )
    ).status,
    200
  );

  // Gemini network failure (non-AbortError) & invariant failure
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({
          fetchImpl: async () => {
            throw new TypeError('network down');
          },
        })
      )
    ).status,
    502
  );
  const badInvariantBp = generateBlueprintFixture();
  badInvariantBp.phases[0].startWeek = 2;
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                candidates: [
                  { finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(badInvariantBp) }] } },
                ],
              })
            ),
        })
      )
    ).status,
    502
  );

  // Lease 'replay' returns 200 if idempotency recheck finds cached payload
  let idempCalls = 0;
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({
          reserveQuotaLease: async () => ({ status: 'replay' }),
          checkIdempotency: async () => {
            idempCalls += 1;
            return idempCalls === 1
              ? { hit: false }
              : { hit: true, response_payload: { blueprint: generateBlueprintFixture(), schema_version: 1 } };
          },
        })
      )
    ).status,
    200
  );

  // Lease expired on guarded commit
  assertEquals(
    (
      await handleGeneratePlanRequest(
        req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
        makeDeps({ commitQuotaLease: async () => 0 })
      )
    ).status,
    504
  );

  // Happy path commit
  const okRes = await handleGeneratePlanRequest(
    req({ intake: sampleIntake, supportedSchemaVersion: SCHEMA_VERSION }),
    makeDeps()
  );
  assertEquals(okRes.status, 200);
});

Deno.test('stripe-billing handler handles checkout, portal, and cooldown reconcile bypass', async () => {
  const futureIso = new Date(Date.now() + 86_400_000).toISOString();
  function makeDeps(overrides: Partial<StripeBillingDeps> = {}): StripeBillingDeps {
    return {
      getEnv: (k) =>
        ({
          ALLOWED_WEB_ORIGINS: 'http://localhost:5173',
          STRIPE_PRO_MONTHLY_PRICE_ID: 'price_123',
          BILLING_HASH_HMAC_SECRET: 'hmac-secret',
        })[k],
      verifyJwt: async () => ({ ok: true, user: mockUser }),
      getSubscription: async () => ({ found: false, is_comped: false }),
      upsertSubscription: async () => {},
      createStripeCustomer: async () => 'cus_new',
      createCheckoutSession: async () => 'https://checkout.stripe.test/1',
      createPortalSession: async () => 'https://portal.stripe.test/1',
      retrieveCheckoutSession: async () =>
        ({
          id: 'cs_1',
          client_reference_id: mockUser.id,
          subscription: 'sub_1',
          customer: 'cus_new',
        }) as unknown as Stripe.Checkout.Session,
      retrieveSubscription: async () =>
        ({
          id: 'sub_1',
          status: 'active',
          cancel_at_period_end: false,
          current_period_start: 1_700_000_000,
          current_period_end: 1_800_000_000,
        }) as unknown as Stripe.Subscription,
      listCustomerSubscriptions: async () => [],
      ...overrides,
    };
  }

  assertEquals(
    (await handleStripeBillingRequest(new Request('http://fn', { method: 'OPTIONS' }), makeDeps()))
      .status,
    204
  );
  assertEquals(
    (await handleStripeBillingRequest(new Request('http://fn', { method: 'GET' }), makeDeps()))
      .status,
    405
  );
  assertEquals(
    (
      await handleStripeBillingRequest(
        new Request('http://fn', { method: 'POST', body: '{}' }),
        makeDeps({ verifyJwt: async () => ({ ok: false }) })
      )
    ).status,
    401
  );
  assertEquals(
    (
      await handleStripeBillingRequest(
        new Request('http://fn', { method: 'POST', body: 'bad' }),
        makeDeps()
      )
    ).status,
    400
  );

  // Checkout already active -> 409; unpaid -> 200 url
  assertEquals(
    (
      await handleStripeBillingRequest(
        new Request('http://fn', {
          method: 'POST',
          body: JSON.stringify({ action: 'checkout' }),
        }),
        makeDeps({
          getSubscription: async () => ({
            found: true,
            is_comped: false,
            status: 'active',
            effective_expires_at: futureIso,
          }),
        })
      )
    ).status,
    409
  );
  const coRes = await handleStripeBillingRequest(
    new Request('http://fn', { method: 'POST', body: JSON.stringify({ action: 'checkout' }) }),
    makeDeps()
  );
  assertEquals(coRes.status, 200);
  assertEquals((await coRes.json()).url, 'https://checkout.stripe.test/1');

  // Portal without customer -> 404; with customer -> 200
  assertEquals(
    (
      await handleStripeBillingRequest(
        new Request('http://fn', { method: 'POST', body: JSON.stringify({ action: 'portal' }) }),
        makeDeps()
      )
    ).status,
    404
  );
  assertEquals(
    (
      await handleStripeBillingRequest(
        new Request('http://fn', { method: 'POST', body: JSON.stringify({ action: 'portal' }) }),
        makeDeps({
          getSubscription: async () => ({
            found: true,
            is_comped: false,
            stripe_customer_id: 'cus_1',
          }),
        })
      )
    ).status,
    200
  );

  // Reconcile comped -> cached true
  assertEquals(
    (
      await handleStripeBillingRequest(
        new Request('http://fn', { method: 'POST', body: JSON.stringify({ action: 'reconcile' }) }),
        makeDeps({
          getSubscription: async () => ({ found: true, is_comped: true, status: 'active' }),
        })
      )
    ).status,
    200
  );

  // Reconcile cooldown vs sessionId bypass
  const recentSync = new Date(Date.now() - 5_000).toISOString();
  const cachedRes = await handleStripeBillingRequest(
    new Request('http://fn', { method: 'POST', body: JSON.stringify({ action: 'reconcile' }) }),
    makeDeps({
      getSubscription: async () => ({
        found: true,
        is_comped: false,
        status: 'expired',
        stripe_customer_id: 'cus_1',
        synced_at: recentSync,
      }),
    })
  );
  assertEquals((await cachedRes.json()).cached, true);

  const bypassRes = await handleStripeBillingRequest(
    new Request('http://fn', {
      method: 'POST',
      body: JSON.stringify({ action: 'reconcile', sessionId: 'cs_1' }),
    }),
    makeDeps({
      getSubscription: async () => ({
        found: true,
        is_comped: false,
        status: 'expired',
        stripe_customer_id: 'cus_1',
        synced_at: recentSync,
      }),
    })
  );
  assertEquals(bypassRes.status, 200);
  assertEquals((await bypassRes.json()).cached, false);

  // Mismatched sessionId -> 403
  assertEquals(
    (
      await handleStripeBillingRequest(
        new Request('http://fn', {
          method: 'POST',
          body: JSON.stringify({ action: 'reconcile', sessionId: 'cs_other' }),
        }),
        makeDeps({
          retrieveCheckoutSession: async () =>
            ({ id: 'cs_other', client_reference_id: 'other-user' }) as Stripe.Checkout.Session,
        })
      )
    ).status,
    403
  );

  // Customer sub lookup empty -> expired
  assertEquals(
    (
      await handleStripeBillingRequest(
        new Request('http://fn', { method: 'POST', body: JSON.stringify({ action: 'reconcile' }) }),
        makeDeps({
          getSubscription: async () => ({
            found: true,
            is_comped: false,
            stripe_customer_id: 'cus_1',
            status: 'expired',
          }),
        })
      )
    ).status,
    200
  );

  // Customer sub lookup returns active/past_due
  assertEquals(
    (
      await handleStripeBillingRequest(
        new Request('http://fn', { method: 'POST', body: JSON.stringify({ action: 'reconcile' }) }),
        makeDeps({
          getSubscription: async () => ({
            found: true,
            is_comped: false,
            stripe_customer_id: 'cus_1',
            status: 'expired',
          }),
          listCustomerSubscriptions: async () => [
            {
              id: 'sub_past',
              status: 'past_due',
              cancel_at_period_end: false,
              current_period_start: 1_700_000_000,
              current_period_end: 1_800_000_000,
            } as Stripe.Subscription,
          ],
        })
      )
    ).status,
    200
  );

  assertEquals(
    (
      await handleStripeBillingRequest(
        new Request('http://fn', { method: 'POST', body: JSON.stringify({ action: 'unknown' }) }),
        makeDeps()
      )
    ).status,
    400
  );
});

Deno.test('stripe-webhook handler verifies signatures and maps Stripe subscription/refund events', async () => {
  let lastAppliedStatus: string | null = null;
  function makeDeps(overrides: Partial<StripeWebhookDeps> = {}): StripeWebhookDeps {
    return {
      getEnv: (k) =>
        ({
          STRIPE_WEBHOOK_SECRET: 'whsec_test',
          BILLING_HASH_HMAC_SECRET: 'hmac-secret',
        })[k],
      constructEvent: async (raw) => JSON.parse(raw) as Stripe.Event,
      retrieveSubscription: async () =>
        ({
          id: 'sub_1',
          customer: 'cus_1',
          status: 'active',
          cancel_at_period_end: false,
          current_period_start: 1_700_000_000,
          current_period_end: 1_800_000_000,
          metadata: { supabase_user_id: mockUser.id },
        }) as unknown as Stripe.Subscription,
      resolveUserByStripe: async () => mockUser.id,
      applyWebhook: async (p) => {
        lastAppliedStatus = p.status;
        return { applied: true, status: p.status ?? undefined };
      },
      ...overrides,
    };
  }

  assertEquals(
    (await handleStripeWebhookRequest(new Request('http://fn', { method: 'GET' }), makeDeps()))
      .status,
    405
  );
  assertEquals(
    (
      await handleStripeWebhookRequest(
        new Request('http://fn', { method: 'POST', body: '{}' }),
        makeDeps()
      )
    ).status,
    400
  );
  assertEquals(
    (
      await handleStripeWebhookRequest(
        new Request('http://fn', {
          method: 'POST',
          headers: { 'stripe-signature': 'bad' },
          body: '{}',
        }),
        makeDeps({
          constructEvent: async () => {
            throw new Error('bad sig');
          },
        })
      )
    ).status,
    400
  );

  const postEvent = (type: string, obj: Record<string, unknown>, deps = makeDeps()) =>
    handleStripeWebhookRequest(
      new Request('http://fn', {
        method: 'POST',
        headers: { 'stripe-signature': 'sig' },
        body: JSON.stringify({
          id: `evt_${type}`,
          created: 1_700_000_000,
          type,
          data: { object: obj },
        }),
      }),
      deps
    );

  assertEquals(
    (
      await postEvent('checkout.session.completed', {
        subscription: 'sub_1',
        customer: 'cus_1',
        client_reference_id: mockUser.id,
      })
    ).status,
    200
  );
  assertEquals(lastAppliedStatus, 'active');

  await postEvent('customer.subscription.deleted', {
    id: 'sub_1',
    customer: 'cus_1',
    current_period_start: 1_700_000_000,
    current_period_end: 1_800_000_000,
  });
  assertEquals(lastAppliedStatus, 'expired');

  await postEvent('customer.subscription.updated', {
    id: 'sub_1',
    customer: 'cus_1',
    status: 'past_due',
    cancel_at_period_end: true,
    current_period_start: 1_700_000_000,
    current_period_end: 1_800_000_000,
  });
  assertEquals(lastAppliedStatus, 'in_grace_period');

  await postEvent('invoice.payment_failed', {
    subscription: 'sub_1',
    customer: 'cus_1',
    next_payment_attempt: null,
  });
  assertEquals(lastAppliedStatus, 'expired');

  await postEvent('charge.refunded', {
    customer: 'cus_1',
    amount: 1000,
    amount_refunded: 1000,
  });
  assertEquals(lastAppliedStatus, 'expired');

  // Partial refund leaves status unchanged (null)
  await postEvent('charge.refunded', {
    customer: 'cus_1',
    amount: 1000,
    amount_refunded: 300,
  });
  assertEquals(lastAppliedStatus, null);

  // Invoice paid & payment_failed with grace period + metadata lookup fallback
  await postEvent('invoice.paid', {
    subscription: 'sub_1',
    customer: 'cus_1',
  });
  assertEquals(lastAppliedStatus, 'active');

  await postEvent('invoice.payment_failed', {
    subscription: 'sub_1',
    customer: 'cus_1',
    next_payment_attempt: 1_800_000_500,
  });
  assertEquals(lastAppliedStatus, 'in_grace_period');

  // checkout.session.completed with incomplete subscription skips grant
  await postEvent(
    'checkout.session.completed',
    { subscription: 'sub_inc', customer: 'cus_1' },
    makeDeps({
      retrieveSubscription: async () =>
        ({
          id: 'sub_inc',
          status: 'incomplete',
          metadata: {},
        }) as unknown as Stripe.Subscription,
    })
  );
  assertEquals(lastAppliedStatus, null);

  // customer.subscription.created resolves user via fallback lookup when metadata lacks uid
  await postEvent('customer.subscription.created', {
    id: 'sub_new',
    customer: 'cus_1',
    status: 'canceled',
    cancel_at_period_end: false,
    current_period_start: 1_700_000_000,
    current_period_end: 1_800_000_000,
    metadata: {},
  });
  assertEquals(lastAppliedStatus, 'expired');

  // Expanded subscription object / deleted with null dates / invoice.paid recovering canceled sub
  await postEvent('checkout.session.completed', {
    subscription: { id: 'sub_1' },
    customer: { id: 'cus_1' },
    client_reference_id: mockUser.id,
  });
  assertEquals(lastAppliedStatus, 'active');

  await postEvent('customer.subscription.deleted', {
    id: 'sub_1',
    customer: { id: 'cus_1' },
  });
  assertEquals(lastAppliedStatus, 'expired');

  await postEvent('customer.subscription.updated', {
    id: 'sub_1',
    customer: 'cus_1',
    status: 'past_due',
  });
  assertEquals(lastAppliedStatus, 'in_grace_period');

  await postEvent(
    'invoice.paid',
    { subscription: { id: 'sub_1' }, customer: { id: 'cus_1' } },
    makeDeps({
      retrieveSubscription: async () =>
        ({
          id: 'sub_1',
          status: 'canceled',
          cancel_at_period_end: false,
          metadata: {},
        }) as unknown as Stripe.Subscription,
    })
  );
  assertEquals(lastAppliedStatus, 'active');
});

Deno.test('delete-account handler checks fresh AMR, auto-cancels Stripe, and deletes auth user', async () => {
  const nowSec = 1_700_000_000;
  const freshToken = makeFakeJwt({ amr: [{ method: 'password', timestamp: nowSec - 30 }] });
  const staleToken = makeFakeJwt({ amr: [{ method: 'password', timestamp: nowSec - 600 }] });

  let canceledSub = '';
  let deletedUid = '';

  function makeDeps(overrides: Partial<DeleteAccountDeps> = {}): DeleteAccountDeps {
    return {
      getEnv: () => 'http://localhost:5173',
      verifyJwt: async (h) => ({
        ok: true,
        user: mockUser,
        token: h?.replace('Bearer ', '') ?? '',
      }),
      getSubscription: async () => ({
        found: true,
        is_comped: false,
        stripe_subscription_id: 'sub_active',
        status: 'active',
      }),
      cancelStripeSubscription: async (id) => {
        canceledSub = id;
      },
      deleteAuthUser: async (uid) => {
        deletedUid = uid;
      },
      nowSeconds: () => nowSec,
      ...overrides,
    };
  }

  assertEquals(
    (await handleDeleteAccountRequest(new Request('http://fn', { method: 'OPTIONS' }), makeDeps()))
      .status,
    204
  );
  assertEquals(
    (await handleDeleteAccountRequest(new Request('http://fn', { method: 'GET' }), makeDeps()))
      .status,
    405
  );
  assertEquals(
    (
      await handleDeleteAccountRequest(
        new Request('http://fn', { method: 'POST' }),
        makeDeps({ verifyJwt: async () => ({ ok: false }) })
      )
    ).status,
    401
  );

  // Stale AMR -> 403 reauth_required
  assertEquals(
    (
      await handleDeleteAccountRequest(
        new Request('http://fn', {
          method: 'POST',
          headers: { authorization: `Bearer ${staleToken}` },
        }),
        makeDeps()
      )
    ).status,
    403
  );

  // Stripe error other than resource_missing -> 502 abort without deleting auth user
  assertEquals(
    (
      await handleDeleteAccountRequest(
        new Request('http://fn', {
          method: 'POST',
          headers: { authorization: `Bearer ${freshToken}` },
        }),
        makeDeps({
          cancelStripeSubscription: async () => {
            throw new Error('Stripe network outage');
          },
        })
      )
    ).status,
    502
  );
  assertEquals(deletedUid, '');

  // Already canceled Stripe sub -> still deletes auth user cleanly
  assertEquals(
    (
      await handleDeleteAccountRequest(
        new Request('http://fn', {
          method: 'POST',
          headers: { authorization: `Bearer ${freshToken}` },
        }),
        makeDeps({
          cancelStripeSubscription: async () => {
            throw { code: 'resource_missing', message: 'No such subscription' };
          },
        })
      )
    ).status,
    200
  );

  // Happy path active sub cancel + delete
  deletedUid = '';
  const ok = await handleDeleteAccountRequest(
    new Request('http://fn', {
      method: 'POST',
      headers: { authorization: `Bearer ${freshToken}` },
    }),
    makeDeps()
  );
  assertEquals(ok.status, 200);
  assertEquals(canceledSub, 'sub_active');
  assertEquals(deletedUid, mockUser.id);
});
