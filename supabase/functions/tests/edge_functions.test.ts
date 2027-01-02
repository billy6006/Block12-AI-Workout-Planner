import { assertEquals } from '@std/assert';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createLiveGeneratePlanDeps, handleGeneratePlanRequest } from '../generate-plan/handler.ts';
import { createLiveDeleteAccountDeps, handleDeleteAccountRequest } from '../delete-account/handler.ts';
import { SCHEMA_VERSION } from '../_shared/plan-schema/index.ts';
import {
  DISPOSABLE_DB_IDENTITY_SQL,
  DISPOSABLE_DB_MARKER_TABLE,
  INTEGRATION_SUITE_SAFETY_OPTIONS,
  TEST_TURNSTILE_TOKEN,
  assertConfirmedAccountDeletion,
  assertLocalHandlerEnv,
  assertRollbackProbeResult,
  assertSafeIntegrationEnv,
  buildPsqlCommandArgs,
  buildSafePsqlEnv,
  buildScopedRollbackProbeSql,
  deleteDisposableUser,
  runWithCleanup,
  verifyDisposableDatabase,
} from './localSafety.ts';
import { generateBlueprintFixture } from './fixtures.ts';
import { createStripeClient, createOrderedSubscriptionRpcDeps } from '../_shared/runtime.ts';
import { startStubServer } from './stubServer.ts';

const LIVE = Deno.env.get('SUPABASE_LIVE_TEST') === 'true';

async function readApiDisposableMarker(admin: SupabaseClient): Promise<string | null> {
  const { data, error } = await admin
    .from(DISPOSABLE_DB_MARKER_TABLE)
    .select('marker')
    .eq('id', 1)
    .maybeSingle();
  if (error || !data || typeof data.marker !== 'string') return null;
  return data.marker;
}

const functionOrigin = 'http://127.0.0.1:8788';

function serveLocalHandlers(jwt: string) {
  assertLocalHandlerEnv(Deno.env.toObject());
  return Deno.serve(
    { hostname: '127.0.0.1', port: 8788, onError: () => new Response(null, { status: 500 }) },
    (req) => {
      if (req.headers.get('authorization') !== `Bearer ${jwt}`) {
        return new Response(null, { status: 401 });
      }
      assertLocalHandlerEnv(Deno.env.toObject());
      switch (new URL(req.url).pathname) {
        case '/functions/v1/generate-plan':
          return handleGeneratePlanRequest(req, createLiveGeneratePlanDeps());
        case '/functions/v1/delete-account':
          return handleDeleteAccountRequest(req, createLiveDeleteAccountDeps());
        default:
          return new Response(null, { status: 404 });
      }
    }
  );
}

Deno.test({
  name: 'Stage 2 live PostgREST private schema isolation, quota lease & Edge Functions integration',
  ignore: !LIVE,
  fn: async () => {
    const { supabaseUrl, disposableDbMarker } = assertLocalHandlerEnv(Deno.env.toObject());
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    await verifyDisposableDatabase({
      expectedMarker: disposableDbMarker,
      readApiMarker: () => readApiDisposableMarker(admin),
    });

    const runId = Deno.env.get('BLOCK12_TEST_RUN_ID') ?? crypto.randomUUID();
    if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId)) {
      throw new Error('Invalid disposable run ID');
    }
    const customerId = `cus_stage2_${runId}`;
    const subscriptionId = `sub_stage2_${runId}`;
    const billingRootHash = `stub_hash_stage2_${runId}`;
    let stub: ReturnType<typeof startStubServer> | null = null;
    let server: ReturnType<typeof serveLocalHandlers> | null = null;
    let uid: string | null = null;

    await runWithCleanup(
      async () => {
        stub = startStubServer({ port: 8787, customerId, subscriptionId });

        const privateResp = await fetch(`${supabaseUrl}/rest/v1/subscriptions?select=*`, {
          headers: {
            apikey: anonKey,
            'Accept-Profile': 'private',
          },
        });
        assertEquals(privateResp.status, 406);
        assertEquals((await privateResp.json()).code, 'PGRST106');

        const email = `stage2-${runId}@example.com`;
        const { data: created, error: createErr } = await admin.auth.admin.createUser({
          email,
          password: 'TestPassword123!',
          email_confirm: true,
        });
        if (createErr || !created.user) throw createErr ?? new Error('Failed to create user');
        uid = created.user.id;

        const { error: subErr } = await admin.rpc('service_upsert_subscription', {
          p_uid: uid,
          p_stripe_customer_id: customerId,
          p_stripe_subscription_id: subscriptionId,
          p_status: 'active',
          p_cancel_at_period_end: false,
          p_period_start: new Date(Date.now() - 3600_000).toISOString(),
          p_period_end: new Date(Date.now() + 30 * 86400_000).toISOString(),
          p_effective_expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
          p_billing_root_hash: billingRootHash,
          p_last_event_created: 1,
          p_synced_at: new Date().toISOString(),
        });
        if (subErr) throw subErr;

        const anonClient = createClient(supabaseUrl, anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const { data: signInData, error: signInErr } = await anonClient.auth.signInWithPassword({
          email,
          password: 'TestPassword123!',
          options: { captchaToken: TEST_TURNSTILE_TOKEN },
        });
        if (signInErr || !signInData.session?.access_token) {
          throw signInErr ?? new Error('Failed to obtain test session token');
        }
        const jwt = signInData.session.access_token;
        server = serveLocalHandlers(jwt);

        const intake = {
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
        const results = await Promise.all(
          [1, 2, 3, 4].map((idx) =>
            fetch(`${functionOrigin}/functions/v1/generate-plan`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${jwt}`,
                apikey: anonKey,
                'Idempotency-Key': `stress-${uid}-${idx}`,
                'X-Request-Id': `req-stress-${runId}-${idx}`,
              },
              body: JSON.stringify({ intake, supportedSchemaVersion: SCHEMA_VERSION }),
            })
          )
        );
        const parsed = await Promise.all(
          results.map(async (r) => ({
            status: r.status,
            body: (await r.json().catch(() => ({}))) as { error_code?: string },
          }))
        );
        const okCount = parsed.filter((p) => p.status === 200).length;
        const quotaExceeded = parsed.filter((p) => p.status === 429);
        assertEquals(okCount, 3);
        assertEquals(quotaExceeded.length, 1);
        assertEquals(quotaExceeded[0].body.error_code, 'quota_exhausted');

        const delRes = await fetch(`${functionOrigin}/functions/v1/delete-account`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jwt}`,
            apikey: anonKey,
          },
        });
        const delBody = await delRes.json().catch(() => null);
        const stats = stub.getStats();
        assertConfirmedAccountDeletion({
          status: delRes.status,
          body: delBody,
          expectedSubscriptionId: subscriptionId,
          canceledSubscriptionIds: stats.canceledSubscriptionIds,
        });
        uid = null;

        assertEquals(stats.geminiCalls, 3);
        assertEquals(stats.stripeListCalls >= 1, true);
        assertEquals(stats.stripeCancelCalls >= 1, true);
      },
      () => {
        const cleanups = [];
        if (server) {
          const activeServer = server;
          cleanups.push({ label: 'handlers.shutdown', run: () => activeServer.shutdown() });
        }
        if (uid) {
          const targetUid = uid;
          cleanups.push({
            label: 'deleteUser',
            run: () => deleteDisposableUser((id) => admin.auth.admin.deleteUser(id), targetUid),
          });
        }
        if (stub) {
          const activeStub = stub;
          cleanups.push({
            label: 'stub.close',
            run: () => activeStub.close(),
          });
        }
        return cleanups;
      },
      'stage2-edge-functions'
    );
  },
});

Deno.test({
  name: 'Issue #6 live integration: service_commit_lease_and_save_result ownership, mismatch and replay_expired (disposable DB)',
  ignore: !LIVE,
  fn: async () => {
    const { supabaseUrl, disposableDbMarker } = assertSafeIntegrationEnv(
      Deno.env.toObject(),
      INTEGRATION_SUITE_SAFETY_OPTIONS.issue6CommitRpc
    );
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

    const createdUserIds: string[] = [];
    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    await verifyDisposableDatabase({
      expectedMarker: disposableDbMarker,
      readApiMarker: () => readApiDisposableMarker(admin),
    });

    await runWithCleanup(
      async () => {
      const makeUser = async (
        prefix: string
      ): Promise<{ uid: string; billingHash: string }> => {
        const suffix = crypto.randomUUID();
        const email = `issue6-${prefix}-${suffix}@example.com`;
        const billingHash = `stub_hash_issue6_${prefix}_${suffix}`;
        const { data, error } = await admin.auth.admin.createUser({
          email,
          password: 'TestPassword123!',
          email_confirm: true,
        });
        if (error || !data.user) throw error ?? new Error('Failed to create user');
        const uid = data.user.id;
        createdUserIds.push(uid);
        const { error: subErr } = await admin.rpc('service_upsert_subscription', {
          p_uid: uid,
          p_stripe_customer_id: `cus_issue6_${prefix}_${suffix}`,
          p_stripe_subscription_id: `sub_issue6_${prefix}_${suffix}`,
          p_status: 'active',
          p_cancel_at_period_end: false,
          p_period_start: new Date(Date.now() - 3600_000).toISOString(),
          p_period_end: new Date(Date.now() + 30 * 86400_000).toISOString(),
          p_effective_expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
          p_billing_root_hash: billingHash,
          p_last_event_created: 1,
          p_synced_at: new Date().toISOString(),
        });
        if (subErr) throw subErr;
        return { uid, billingHash };
      };

      const userA = await makeUser('a');
      const userB = await makeUser('b');
      const userRace = await makeUser('race');
      const userDuel = await makeUser('duel');
      const userReplay = await makeUser('replay');
      const fpA = 'intake-fingerprint-a';
      const fpOther = 'intake-fingerprint-other';
      const keyA = `idem-issue6-${crypto.randomUUID()}`;
      const keyB = `idem-issue6-${crypto.randomUUID()}`;

      const reserve = async (
        key: string,
        user: { uid: string; billingHash: string },
        fingerprint: string
      ) => {
        const { data, error } = await admin.rpc('service_reserve_pro_quota_lease', {
          p_billing_root_hash: user.billingHash,
          p_period_start: new Date(Date.now() - 3600_000).toISOString(),
          p_period_end: new Date(Date.now() + 30 * 86400_000).toISOString(),
          p_idempotency_key: key,
          p_uid: user.uid,
          p_intake_fingerprint: fingerprint,
          p_lease_seconds: 180,
        });
        if (error) throw error;
        return data as { status: string };
      };
      const commit = async (
        key: string,
        uid: string,
        fingerprint: string,
        payload: Record<string, unknown>,
        ttlSeconds = 900
      ) => {
        const { data, error } = await admin.rpc('service_commit_lease_and_save_result', {
          p_idempotency_key: key,
          p_uid: uid,
          p_intake_fingerprint: fingerprint,
          p_response_payload: payload,
          p_ttl_seconds: ttlSeconds,
        });
        if (error) throw error;
        return data as { status: string; response_payload?: Record<string, unknown> };
      };

      const payloadA = { blueprint: { tag: 'plan-a' }, schema_version: 1 };

      assertEquals((await reserve(keyA, userA, fpA)).status, 'reserved');

      assertEquals((await commit(keyA, userB.uid, fpA, { blueprint: { tag: 'evil' } })).status, 'lease_expired');
      const checkB = (await admin.rpc('service_check_idempotency', {
        p_idempotency_key: keyA,
        p_uid: userB.uid,
      })) as { data: { hit: boolean } };
      assertEquals(checkB.data.hit, false);

      assertEquals((await commit(keyA, userA.uid, fpOther, payloadA)).status, 'intake_mismatch');

      assertEquals((await commit(keyA, userA.uid, fpA, payloadA)).status, 'committed');

      const raceKey = `idem-issue6-${crypto.randomUUID()}`;
      assertEquals((await reserve(raceKey, userRace, fpA)).status, 'reserved');
      const racePayloads = [
        { blueprint: { tag: 'race-a' }, schema_version: 1 },
        { blueprint: { tag: 'race-b' }, schema_version: 2 },
      ];
      const raced = await Promise.all([
        commit(raceKey, userRace.uid, fpA, racePayloads[0]),
        commit(raceKey, userRace.uid, fpA, racePayloads[1]),
      ]);
      assertEquals(raced.map((r) => r.status).sort(), ['committed', 'replay']);
      const raceCached = (await admin.rpc('service_check_idempotency', {
        p_idempotency_key: raceKey,
        p_uid: userRace.uid,
      })) as { data: { hit: boolean; response_payload?: Record<string, unknown> } };
      assertEquals(raceCached.data.hit, true);
      const raceLoser = raced.find((r) => r.status === 'replay');
      assertEquals(raceLoser?.response_payload, raceCached.data.response_payload);
      assertEquals(
        racePayloads.some(
          (p) => JSON.stringify(p) === JSON.stringify(raceCached.data.response_payload)
        ),
        true
      );

      const duelKey = `idem-issue6-${crypto.randomUUID()}`;
      assertEquals((await reserve(duelKey, userDuel, fpA)).status, 'reserved');
      const duel = await Promise.all([
        commit(duelKey, userDuel.uid, fpA, payloadA),
        commit(duelKey, userB.uid, fpA, { blueprint: { tag: 'evil' } }),
      ]);
      assertEquals(duel[0].status, 'committed');
      assertEquals(duel[1].status, 'lease_expired');

      const checkA = (await admin.rpc('service_check_idempotency', {
        p_idempotency_key: keyA,
        p_uid: userA.uid,
      })) as { data: { hit: boolean; intake_fingerprint?: string } };
      assertEquals(checkA.data.hit, true);
      assertEquals(checkA.data.intake_fingerprint, fpA);
      const checkBAgain = (await admin.rpc('service_check_idempotency', {
        p_idempotency_key: keyA,
        p_uid: userB.uid,
      })) as { data: { hit: boolean } };
      assertEquals(checkBAgain.data.hit, false);

      assertEquals((await reserve(keyB, userReplay, fpA)).status, 'reserved');
      assertEquals((await commit(keyB, userReplay.uid, fpA, payloadA, 0)).status, 'committed');
      assertEquals((await commit(keyB, userReplay.uid, fpA, payloadA)).status, 'replay_expired');
    },
      () =>
        createdUserIds.map((uid, idx) => ({
          label: `deleteUser[${idx}]`,
          run: () => deleteDisposableUser((id) => admin.auth.admin.deleteUser(id), uid),
        })),
      'issue6-commit-rpc'
    );
  },
});

Deno.test({
  name: 'Issue #6 live integration: commit transaction rolls back atomically on mid-transaction failure (disposable DB + psql)',
  ignore: !LIVE,
  fn: async () => {
    const { supabaseUrl, dbUrl, disposableDbMarker } = assertSafeIntegrationEnv(
      Deno.env.toObject(),
      INTEGRATION_SUITE_SAFETY_OPTIONS.issue6RollbackPsql
    );
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const safePsqlEnv = buildSafePsqlEnv(Deno.env.toObject());

    const psql = async (sql: string): Promise<string> => {
      const cmd = new Deno.Command('psql', {
        args: buildPsqlCommandArgs(dbUrl),
        clearEnv: true,
        env: safePsqlEnv,
        stdin: 'piped',
        stdout: 'piped',
        stderr: 'piped',
      });
      const child = cmd.spawn();
      const writer = child.stdin.getWriter();
      await writer.write(new TextEncoder().encode(`${sql}\n`));
      await writer.close();
      const { code, stdout } = await child.output();
      const out = new TextDecoder().decode(stdout).trim();
      if (code !== 0) throw new Error(`psql exited with code ${code}`);
      return out;
    };

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    await verifyDisposableDatabase({
      expectedMarker: disposableDbMarker,
      readApiMarker: () => readApiDisposableMarker(admin),
      readPsqlIdentity: () => psql(DISPOSABLE_DB_IDENTITY_SQL),
    });

    let uid: string | null = null;

    await runWithCleanup(
      async () => {
      const email = `issue6-rb-${crypto.randomUUID()}@example.com`;
      const { data: created, error: createErr } = await admin.auth.admin.createUser({
        email,
        password: 'TestPassword123!',
        email_confirm: true,
      });
      if (createErr || !created.user) throw createErr ?? new Error('Failed to create user');
      uid = created.user.id;
      const billingHash = `stub_hash_issue6_rb_${uid}`;
      const { error: subErr } = await admin.rpc('service_upsert_subscription', {
        p_uid: uid,
        p_stripe_customer_id: `cus_issue6_rb_${uid}`,
        p_stripe_subscription_id: `sub_issue6_rb_${uid}`,
        p_status: 'active',
        p_cancel_at_period_end: false,
        p_period_start: new Date(Date.now() - 3600_000).toISOString(),
        p_period_end: new Date(Date.now() + 30 * 86400_000).toISOString(),
        p_effective_expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
        p_billing_root_hash: billingHash,
        p_last_event_created: 1,
        p_synced_at: new Date().toISOString(),
      });
      if (subErr) throw subErr;

      const key = `idem-issue6-rb-${crypto.randomUUID()}`;
      const fp = 'intake-fingerprint-rb';
      const { data: reserveData, error: reserveErr } = await admin.rpc(
        'service_reserve_pro_quota_lease',
        {
          p_billing_root_hash: billingHash,
          p_period_start: new Date(Date.now() - 3600_000).toISOString(),
          p_period_end: new Date(Date.now() + 30 * 86400_000).toISOString(),
          p_idempotency_key: key,
          p_uid: uid,
          p_intake_fingerprint: fp,
          p_lease_seconds: 180,
        }
      );
      if (reserveErr) throw reserveErr;
      assertEquals((reserveData as { status: string }).status, 'reserved');

      const runSuffix = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
      const probeSql = buildScopedRollbackProbeSql({
        runSuffix,
        userId: uid,
        idempotencyKey: key,
        intakeFingerprint: fp,
        expectedMarker: disposableDbMarker,
      });
      const probeOutput = await psql(probeSql);
      assertRollbackProbeResult(probeOutput);

      const { data: commitData, error: commitErr } = await admin.rpc(
        'service_commit_lease_and_save_result',
        {
          p_idempotency_key: key,
          p_uid: uid,
          p_intake_fingerprint: fp,
          p_response_payload: { blueprint: { tag: 'rollback-probe' }, schema_version: 1 },
          p_ttl_seconds: 900,
        }
      );
      if (commitErr) throw commitErr;
      assertEquals((commitData as { status: string }).status, 'committed');

      const committedStatus = await psql(
        `SELECT status FROM private.pro_quota_reservations WHERE user_id = '${uid}' AND idempotency_key = '${key}';`
      );
      assertEquals(committedStatus, 'committed');
    },
      () =>
        uid
          ? [
              {
                label: 'deleteUser',
                run: () => deleteDisposableUser((id) => admin.auth.admin.deleteUser(id), uid!),
              },
            ]
          : [],
      'issue6-rollback-psql'
    );
  },
});

Deno.test({
  name: 'HC-04 live integration: sync_plan_activation is atomic on stale conflicts, null versions, post-write rollback, first-insert races, and 20-plan capacity (disposable DB)',
  ignore: !LIVE,
  fn: async () => {
    const { supabaseUrl, disposableDbMarker } = assertSafeIntegrationEnv(
      Deno.env.toObject(),
      INTEGRATION_SUITE_SAFETY_OPTIONS.hc04PlanActivation
    );
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    await verifyDisposableDatabase({
      expectedMarker: disposableDbMarker,
      readApiMarker: () => readApiDisposableMarker(admin),
    });

    const createdUserIds: string[] = [];
    const makeProUser = async (prefix: string) => {
      const email = `hc04-${prefix}-${crypto.randomUUID()}@example.com`;
      const { data: created, error: createErr } = await admin.auth.admin.createUser({
        email,
        password: 'TestPassword123!',
        email_confirm: true,
      });
      if (createErr || !created.user) throw createErr ?? new Error('Failed to create user');
      const uid = created.user.id;
      createdUserIds.push(uid);
      const { error: subErr } = await admin.rpc('service_upsert_subscription', {
        p_uid: uid,
        p_stripe_customer_id: `cus_hc04_${uid}`,
        p_stripe_subscription_id: `sub_hc04_${uid}`,
        p_status: 'active',
        p_cancel_at_period_end: false,
        p_period_start: new Date(Date.now() - 3600_000).toISOString(),
        p_period_end: new Date(Date.now() + 30 * 86400_000).toISOString(),
        p_effective_expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
        p_billing_root_hash: `hash_hc04_${uid}`,
        p_last_event_created: 1,
        p_synced_at: new Date().toISOString(),
      });
      if (subErr) throw subErr;
      const client = createClient(supabaseUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: signInData, error: signInErr } = await client.auth.signInWithPassword({
        email,
        password: 'TestPassword123!',
        options: { captchaToken: TEST_TURNSTILE_TOKEN },
      });
      if (signInErr || !signInData.session?.access_token) {
        throw signInErr ?? new Error('Failed to obtain test session token');
      }
      return { uid, client };
    };

    const snapshotState = async (
      client: SupabaseClient
    ): Promise<{
      profile: Record<string, unknown> | null;
      plans: Array<Record<string, unknown>>;
    }> => {
      const { data: profile, error: profErr } = await client
        .from('user_profiles')
        .select('user_id, active_plan_id, sync_version, profile_data')
        .maybeSingle();
      if (profErr) throw profErr;
      const { data: plans, error: plansErr } = await client
        .from('plans')
        .select('id, origin, status, sync_version, schema_version, plan_data')
        .order('id', { ascending: true });
      if (plansErr) throw plansErr;
      return {
        profile: (profile as Record<string, unknown> | null) ?? null,
        plans: (plans as Array<Record<string, unknown>> | null) ?? [],
      };
    };

    await runWithCleanup(
      async () => {
      const primary = await makeProUser('primary');
      const other = await makeProUser('other');

      const racePlanA = crypto.randomUUID();
      const racePlanB = crypto.randomUUID();
      const raced = await Promise.all([
        primary.client.rpc('sync_plan_activation', {
          p_expected_profile_sync_version: 0,
          p_profile_data: { tag: 'race-a' },
          p_plan_id: racePlanA,
          p_origin: 'pro_ai',
          p_expected_plan_sync_version: 0,
          p_schema_version: SCHEMA_VERSION,
          p_plan_data: { tag: 'race-a' },
          p_pruned_plan_ids: [],
        }),
        primary.client.rpc('sync_plan_activation', {
          p_expected_profile_sync_version: 0,
          p_profile_data: { tag: 'race-b' },
          p_plan_id: racePlanB,
          p_origin: 'pro_ai',
          p_expected_plan_sync_version: 0,
          p_schema_version: SCHEMA_VERSION,
          p_plan_data: { tag: 'race-b' },
          p_pruned_plan_ids: [],
        }),
      ]);
      for (const r of raced) {
        if (r.error) throw r.error;
      }
      const raceStatuses = raced.map((r) => (r.data as { status: string }).status).sort();
      assertEquals(raceStatuses, ['ok', 'stale_version']);

      const afterRace = await snapshotState(primary.client);
      assertEquals(afterRace.plans.length, 1);
      const planA = afterRace.plans[0].id as string;
      assertEquals(afterRace.plans[0].status, 'active');
      assertEquals(afterRace.plans[0].sync_version, 1);
      assertEquals(afterRace.profile?.active_plan_id, planA);
      assertEquals(afterRace.profile?.sync_version, 1);

      const planB = crypto.randomUUID();
      const planC = crypto.randomUUID();
      for (const [id, tag] of [
        [planB, 'target-b'],
        [planC, 'prune-c'],
      ] as const) {
        const { data, error } = await primary.client.rpc('sync_plan_upsert', {
          p_plan_id: id,
          p_origin: 'free_copy_paste',
          p_status: 'archived',
          p_expected_sync_version: 0,
          p_schema_version: SCHEMA_VERSION,
          p_plan_data: { tag },
        });
        if (error) throw error;
        assertEquals((data as { status: string }).status, 'ok');
      }

      const foreignPlanId = crypto.randomUUID();
      const { data: foreignRes, error: foreignErr } = await other.client.rpc('sync_plan_upsert', {
        p_plan_id: foreignPlanId,
        p_origin: 'free_copy_paste',
        p_status: 'active',
        p_expected_sync_version: 0,
        p_schema_version: SCHEMA_VERSION,
        p_plan_data: { tag: 'foreign' },
      });
      if (foreignErr) throw foreignErr;
      assertEquals((foreignRes as { status: string }).status, 'ok');

      const beforeConflicts = await snapshotState(primary.client);
      assertEquals(beforeConflicts.plans.length, 3);

      const assertNoOpStale = async (args: Record<string, unknown>, label: string) => {
        const { data, error } = await primary.client.rpc('sync_plan_activation', args);
        if (error) throw error;
        assertEquals((data as { status: string }).status, 'stale_version', label);
        const after = await snapshotState(primary.client);
        assertEquals(after, beforeConflicts, `${label}: state must be completely unchanged`);
      };

      await assertNoOpStale(
        {
          p_expected_profile_sync_version: 99,
          p_profile_data: { tag: 'stale-prof' },
          p_plan_id: planB,
          p_origin: 'pro_ai',
          p_expected_plan_sync_version: 1,
          p_schema_version: SCHEMA_VERSION,
          p_plan_data: { tag: 'stale-prof' },
          p_pruned_plan_ids: [planC],
        },
        'stale profile'
      );

      await assertNoOpStale(
        {
          p_expected_profile_sync_version: 1,
          p_profile_data: { tag: 'stale-plan' },
          p_plan_id: planB,
          p_origin: 'pro_ai',
          p_expected_plan_sync_version: 99,
          p_schema_version: SCHEMA_VERSION,
          p_plan_data: { tag: 'stale-plan' },
          p_pruned_plan_ids: [planC],
        },
        'stale target plan'
      );

      await assertNoOpStale(
        {
          p_expected_profile_sync_version: null,
          p_profile_data: { tag: 'null-prof' },
          p_plan_id: planB,
          p_origin: 'pro_ai',
          p_expected_plan_sync_version: 1,
          p_schema_version: SCHEMA_VERSION,
          p_plan_data: { tag: 'null-prof' },
          p_pruned_plan_ids: [planC],
        },
        'null profile version'
      );

      await assertNoOpStale(
        {
          p_expected_profile_sync_version: 1,
          p_profile_data: { tag: 'null-plan' },
          p_plan_id: planB,
          p_origin: 'pro_ai',
          p_expected_plan_sync_version: null,
          p_schema_version: SCHEMA_VERSION,
          p_plan_data: { tag: 'null-plan' },
          p_pruned_plan_ids: [planC],
        },
        'null target plan version'
      );

      await assertNoOpStale(
        {
          p_expected_profile_sync_version: 1,
          p_profile_data: { tag: 'pk-conflict' },
          p_plan_id: foreignPlanId,
          p_origin: 'pro_ai',
          p_expected_plan_sync_version: 0,
          p_schema_version: SCHEMA_VERSION,
          p_plan_data: { tag: 'pk-conflict' },
          p_pruned_plan_ids: [planC],
        },
        'post-write conflict rollback'
      );

      for (let i = 3; i < 20; i++) {
        const nextId = crypto.randomUUID();
        const { data, error } = await primary.client.rpc('sync_plan_upsert', {
          p_plan_id: nextId,
          p_origin: 'free_copy_paste',
          p_status: 'archived',
          p_expected_sync_version: 0,
          p_schema_version: SCHEMA_VERSION,
          p_plan_data: { idx: i },
        });
        if (error) throw error;
        assertEquals((data as { status: string }).status, 'ok');
      }

      const twentyFirst = crypto.randomUUID();
      const { data: capRes, error: capErr } = await primary.client.rpc('sync_plan_activation', {
        p_expected_profile_sync_version: 1,
        p_profile_data: { tag: 'cap' },
        p_plan_id: twentyFirst,
        p_origin: 'pro_ai',
        p_expected_plan_sync_version: 0,
        p_schema_version: SCHEMA_VERSION,
        p_plan_data: { tag: 'cap' },
        p_pruned_plan_ids: [planC],
      });
      if (capErr) throw capErr;
      assertEquals((capRes as { status: string }).status, 'ok');

      const afterCap = await snapshotState(primary.client);
      assertEquals(afterCap.plans.length, 20);
      assertEquals(afterCap.profile?.active_plan_id, twentyFirst);
      assertEquals(
        afterCap.plans.find((p) => p.id === twentyFirst)?.status,
        'active'
      );
      assertEquals(
        afterCap.plans.find((p) => p.id === planA)?.status,
        'archived'
      );
      assertEquals(
        afterCap.plans.some((p) => p.id === planC),
        false
      );
    },
      () =>
        createdUserIds.map((uid, idx) => ({
          label: `deleteUser[${idx}]`,
          run: () => deleteDisposableUser((id) => admin.auth.admin.deleteUser(id), uid),
        })),
      'hc04-plan-activation'
    );
  },
});

Deno.test({
  name: 'RLS live integration: cross-account data isolation, anonymous denial, and lapsed Pro enforcement (disposable DB)',
  ignore: !LIVE,
  fn: async () => {
    const { supabaseUrl, disposableDbMarker } = assertSafeIntegrationEnv(
      Deno.env.toObject(),
      INTEGRATION_SUITE_SAFETY_OPTIONS.rlsCrossAccountIsolation
    );
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    await verifyDisposableDatabase({
      expectedMarker: disposableDbMarker,
      readApiMarker: () => readApiDisposableMarker(admin),
    });

    const createdUserIds: string[] = [];
    const createdReportIds: string[] = [];
    const makeAccount = async (prefix: string, mode: 'active' | 'expired' | 'none') => {
      const email = `rls-${prefix}-${crypto.randomUUID()}@example.com`;
      const { data: created, error: createErr } = await admin.auth.admin.createUser({
        email,
        password: 'TestPassword123!',
        email_confirm: true,
      });
      if (createErr || !created.user) {
        console.error(`[Test5] FAIL: createUser (${prefix}, code=${createErr?.code ?? 'none'})`);
        throw createErr ?? new Error('Failed to create user');
      }
      const uid = created.user.id;
      createdUserIds.push(uid);

      if (mode !== 'none') {
        const now = Date.now();
        const { error: subErr } = await admin.rpc('service_upsert_subscription', {
          p_uid: uid,
          p_stripe_customer_id: `cus_rls_${prefix}_${uid}`,
          p_stripe_subscription_id: `sub_rls_${prefix}_${uid}`,
          p_status: mode === 'active' ? 'active' : 'expired',
          p_cancel_at_period_end: mode === 'expired',
          p_period_start: new Date(now - 30 * 86400_000).toISOString(),
          p_period_end: new Date(now + (mode === 'active' ? 30 : -1) * 86400_000).toISOString(),
          p_effective_expires_at: new Date(now + (mode === 'active' ? 30 : -1) * 86400_000).toISOString(),
          p_billing_root_hash: `hash_rls_${prefix}_${uid}`,
          p_last_event_created: 1,
          p_synced_at: new Date(now).toISOString(),
        });
        if (subErr) {
          console.error(`[Test5] FAIL: upsertSub (${prefix}, code=${subErr.code ?? 'none'})`);
          throw subErr;
        }
      }

      const client = createClient(supabaseUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: signInData, error: signInErr } = await client.auth.signInWithPassword({
        email,
        password: 'TestPassword123!',
        options: { captchaToken: TEST_TURNSTILE_TOKEN },
      });
      if (signInErr || !signInData.session?.access_token) {
        console.error(`[Test5] FAIL: signIn (${prefix}, code=${signInErr?.code ?? 'none'})`);
        throw signInErr ?? new Error('Failed to obtain test session token');
      }
      return { uid, client };
    };

    const adminSnapshot = async (uid: string) => {
      const { data: profile, error: profErr } = await admin
        .from('user_profiles')
        .select('user_id, active_plan_id, sync_version, profile_data')
        .eq('user_id', uid)
        .maybeSingle();
      if (profErr) throw profErr;
      const { data: plans, error: plansErr } = await admin
        .from('plans')
        .select('id, user_id, origin, status, sync_version, schema_version, plan_data')
        .eq('user_id', uid)
        .order('id', { ascending: true });
      if (plansErr) throw plansErr;
      return { profile: profile ?? null, plans: plans ?? [] };
    };

    const assertPgErrorCode = (
      error: { code?: string | null } | null,
      allowedCodes: readonly string[],
      label: string
    ) => {
      const code = typeof error?.code === 'string' ? error.code : null;
      const ok = error !== null && code !== null && allowedCodes.includes(code);
      if (!ok) {
        console.error(
          `[Test5] FAIL: ${label} (expected=${allowedCodes.join('|')}, got=${code ?? 'none'})`
        );
      }
      assertEquals(
        ok,
        true,
        `${label}: expected SQLSTATE [${allowedCodes.join(', ')}], got ${code ?? 'none'}`
      );
    };

    const assertRpcDenied = async (
      client: SupabaseClient,
      fn: string,
      args: Record<string, unknown>,
      label: string
    ) => {
      const { error } = await client.rpc(fn, args);
      assertPgErrorCode(error, ['42501'], label);
    };

    const assertDeniedMutations = async (
      client: SupabaseClient,
      targetUserId: string,
      targetPlanId: string,
      ownerOverrideId: string,
      label: string
    ) => {
      const { data: updProf, error: updProfErr } = await client
        .from('user_profiles')
        .update({ user_id: ownerOverrideId, profile_data: { hacked: true } })
        .eq('user_id', targetUserId)
        .select('user_id');
      if (updProfErr) assertPgErrorCode(updProfErr, ['42501'], `${label}: profile update error`);
      else assertEquals(updProf ?? [], [], `${label}: profile update affected rows`);

      const { data: delProf, error: delProfErr } = await client
        .from('user_profiles')
        .delete()
        .eq('user_id', targetUserId)
        .select('user_id');
      if (delProfErr) assertPgErrorCode(delProfErr, ['42501'], `${label}: profile delete error`);
      else assertEquals(delProf ?? [], [], `${label}: profile delete affected rows`);

      const { data: updPlan, error: updPlanErr } = await client
        .from('plans')
        .update({ user_id: ownerOverrideId, plan_data: { hacked: true } })
        .eq('id', targetPlanId)
        .select('id');
      if (updPlanErr) assertPgErrorCode(updPlanErr, ['42501'], `${label}: plan update error`);
      else assertEquals(updPlan ?? [], [], `${label}: plan update affected rows`);

      const { data: delPlan, error: delPlanErr } = await client
        .from('plans')
        .delete()
        .eq('id', targetPlanId)
        .select('id');
      if (delPlanErr) assertPgErrorCode(delPlanErr, ['42501'], `${label}: plan delete error`);
      else assertEquals(delPlan ?? [], [], `${label}: plan delete affected rows`);
    };

    await runWithCleanup(
      async () => {
        const userA = await makeAccount('a', 'active');
        const userB = await makeAccount('b', 'active');
        const freshProUser = await makeAccount('fresh', 'active');
        const expiredUser = await makeAccount('expired', 'expired');
        const inactiveUser = await makeAccount('inactive', 'none');
        const anonClient = createClient(supabaseUrl, anonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
        });

        const seedOwnAccount = async (user: { uid: string; client: SupabaseClient }, tag: string) => {
          const activePlanId = crypto.randomUUID();
          const archivedPlanId = crypto.randomUUID();
          const tempPlanId = crypto.randomUUID();

          const { data: actData, error: actErr } = await user.client.rpc('sync_plan_activation', {
            p_expected_profile_sync_version: 0,
            p_profile_data: { owner: tag, step: 'activated' },
            p_plan_id: activePlanId,
            p_origin: 'pro_ai',
            p_expected_plan_sync_version: 0,
            p_schema_version: SCHEMA_VERSION,
            p_plan_data: { owner: tag, slot: 'active' },
            p_pruned_plan_ids: [],
          });
          if (actErr) throw actErr;
          assertEquals((actData as { status: string }).status, 'ok');

          const { data: archData, error: archErr } = await user.client.rpc('sync_plan_upsert', {
            p_plan_id: archivedPlanId,
            p_origin: 'free_copy_paste',
            p_status: 'archived',
            p_expected_sync_version: 0,
            p_schema_version: SCHEMA_VERSION,
            p_plan_data: { owner: tag, slot: 'archived' },
          });
          if (archErr) throw archErr;
          assertEquals((archData as { status: string }).status, 'ok');

          const { data: ownProf, error: ownProfErr } = await user.client
            .from('user_profiles')
            .select('user_id, active_plan_id, sync_version, profile_data')
            .eq('user_id', user.uid);
          if (ownProfErr) throw ownProfErr;
          assertEquals(ownProf?.length, 1);
          assertEquals(ownProf?.[0].active_plan_id, activePlanId);

          const { data: ownPlans, error: ownPlansErr } = await user.client
            .from('plans')
            .select('id, user_id, status')
            .order('id', { ascending: true });
          if (ownPlansErr) throw ownPlansErr;
          assertEquals(ownPlans?.length, 2);

          // Migration 0009 revokes direct authenticated INSERT/UPDATE/DELETE on user_profiles & plans;
          // all own-account writes must go through SECURITY DEFINER sync_* RPCs.
          const { error: updProfErr } = await user.client
            .from('user_profiles')
            .update({ profile_data: { owner: tag, step: 'direct-update' } })
            .eq('user_id', user.uid);
          assertPgErrorCode(updProfErr, ['42501'], `${tag}: direct profile update denied`);

          const { error: updPlanErr } = await user.client
            .from('plans')
            .update({ plan_data: { owner: tag, slot: 'archived-updated' } })
            .eq('id', archivedPlanId);
          assertPgErrorCode(updPlanErr, ['42501'], `${tag}: direct plan update denied`);

          const { error: insTmpErr } = await user.client.from('plans').insert({
            id: tempPlanId,
            user_id: user.uid,
            origin: 'free_copy_paste',
            status: 'archived',
            schema_version: SCHEMA_VERSION,
            plan_data: { owner: tag, slot: 'temp' },
          });
          assertPgErrorCode(insTmpErr, ['42501'], `${tag}: direct plan insert denied`);

          const { error: delTmpDirectErr } = await user.client
            .from('plans')
            .delete()
            .eq('id', archivedPlanId);
          assertPgErrorCode(delTmpDirectErr, ['42501'], `${tag}: direct plan delete denied`);

          // Perform legitimate own-account writes through validated RPCs
          const { data: tmpUpsert, error: tmpUpsertErr } = await user.client.rpc('sync_plan_upsert', {
            p_plan_id: tempPlanId,
            p_origin: 'free_copy_paste',
            p_status: 'archived',
            p_expected_sync_version: 0,
            p_schema_version: SCHEMA_VERSION,
            p_plan_data: { owner: tag, slot: 'temp' },
          });
          if (tmpUpsertErr) throw tmpUpsertErr;
          assertEquals((tmpUpsert as { status: string }).status, 'ok');

          const { data: tmpProfSync, error: tmpProfSyncErr } = await user.client.rpc('sync_profile', {
            p_expected_sync_version: 1,
            p_profile_data: { owner: tag, step: 'synced-tmp' },
            p_active_plan_id: tempPlanId,
          });
          if (tmpProfSyncErr) throw tmpProfSyncErr;
          assertEquals((tmpProfSync as { status: string }).status, 'ok');

          const { data: delTmpRpc, error: delTmpRpcErr } = await user.client.rpc('sync_plan_delete', {
            p_plan_id: tempPlanId,
          });
          if (delTmpRpcErr) throw delTmpRpcErr;
          assertEquals((delTmpRpc as { status: string }).status, 'ok');

          const { data: afterDelTmpProf, error: afterDelTmpProfErr } = await user.client
            .from('user_profiles')
            .select('user_id, active_plan_id, sync_version')
            .eq('user_id', user.uid);
          if (afterDelTmpProfErr) throw afterDelTmpProfErr;
          assertEquals(afterDelTmpProf?.length, 1);
          assertEquals(afterDelTmpProf?.[0]?.user_id, user.uid);
          assertEquals(afterDelTmpProf?.[0]?.active_plan_id, null);
          assertEquals(afterDelTmpProf?.[0]?.sync_version, 3);

          const { data: syncNullData, error: syncNullErr } = await user.client.rpc('sync_profile', {
            p_expected_sync_version: 3,
            p_profile_data: { owner: tag, step: 'synced-null' },
            p_active_plan_id: null,
          });
          if (syncNullErr) throw syncNullErr;
          assertEquals((syncNullData as { status: string }).status, 'ok');
          const afterNullSync = await adminSnapshot(user.uid);
          assertEquals(afterNullSync.profile?.active_plan_id, null);

          const { data: syncProfData, error: syncProfErr } = await user.client.rpc('sync_profile', {
            p_expected_sync_version: 4,
            p_profile_data: { owner: tag, step: 'synced' },
            p_active_plan_id: activePlanId,
          });
          if (syncProfErr) throw syncProfErr;
          assertEquals((syncProfData as { status: string }).status, 'ok');
          const afterActiveSync = await adminSnapshot(user.uid);
          assertEquals(afterActiveSync.profile?.active_plan_id, activePlanId);

          const { data: quotaData, error: quotaErr } = await user.client.rpc('get_pro_quota_status');
          if (quotaErr) throw quotaErr;
          assertEquals((quotaData as { status: string }).status, 'active');
          assertEquals((quotaData as { has_active_cloud_data: boolean }).has_active_cloud_data, true);

          return {
            ...user,
            tag,
            activePlanId,
            archivedPlanId,
            baseline: await adminSnapshot(user.uid),
          };
        };

        const acctA = await seedOwnAccount(userA, 'userA');
        const acctB = await seedOwnAccount(userB, 'userB');

        for (const [attacker, victim] of [
          [acctA, acctB],
          [acctB, acctA],
        ] as const) {
          const label = `${attacker.tag}->${victim.tag}`;

          const { data: vProf, error: vProfErr } = await attacker.client
            .from('user_profiles')
            .select('user_id, active_plan_id, profile_data')
            .eq('user_id', victim.uid);
          assertEquals(vProfErr, null);
          assertEquals(vProf ?? [], [], `${label}: must not read victim profile`);

          const { data: allProfs, error: allProfsErr } = await attacker.client
            .from('user_profiles')
            .select('user_id');
          assertEquals(allProfsErr, null);
          assertEquals(allProfs?.map((r) => r.user_id), [attacker.uid]);

          const { data: vPlans, error: vPlansErr } = await attacker.client
            .from('plans')
            .select('id, user_id, plan_data')
            .eq('id', victim.activePlanId);
          assertEquals(vPlansErr, null);
          assertEquals(vPlans ?? [], [], `${label}: must not read victim plan by id`);

          const { data: allPlans, error: allPlansErr } = await attacker.client
            .from('plans')
            .select('user_id');
          assertEquals(allPlansErr, null);
          assertEquals(
            (allPlans ?? []).every((r) => r.user_id === attacker.uid),
            true,
            `${label}: unfiltered plans select leaked foreign rows`
          );

          await assertDeniedMutations(
            attacker.client,
            victim.uid,
            victim.activePlanId,
            attacker.uid,
            label
          );

          const { error: insProfErr } = await attacker.client.from('user_profiles').insert({
            user_id: victim.uid,
            profile_data: { spoof: true },
          });
          assertPgErrorCode(insProfErr, ['42501'], `${label}: spoofed profile insert`);

          const { error: insPlanErr } = await attacker.client.from('plans').insert({
            id: crypto.randomUUID(),
            user_id: victim.uid,
            origin: 'free_copy_paste',
            status: 'archived',
            schema_version: SCHEMA_VERSION,
            plan_data: { spoof: true },
          });
          assertPgErrorCode(insPlanErr, ['42501'], `${label}: spoofed plan insert`);

          const { error: transferErr } = await attacker.client
            .from('plans')
            .update({ user_id: victim.uid })
            .eq('id', attacker.archivedPlanId);
          assertPgErrorCode(transferErr, ['42501'], `${label}: ownership transfer`);

          for (const expectedVersion of [0, 1]) {
            const { data: upRes, error: upErr } = await attacker.client.rpc('sync_plan_upsert', {
              p_plan_id: victim.activePlanId,
              p_origin: 'pro_ai',
              p_status: 'archived',
              p_expected_sync_version: expectedVersion,
              p_schema_version: SCHEMA_VERSION,
              p_plan_data: { hacked: true },
            });
            assertEquals(upErr, null);
            assertEquals((upRes as { status: string }).status, 'stale_version');

            const { data: actRes, error: actErr } = await attacker.client.rpc('sync_plan_activation', {
              p_expected_profile_sync_version: 5,
              p_profile_data: { owner: attacker.tag, hijack: true },
              p_plan_id: victim.activePlanId,
              p_origin: 'pro_ai',
              p_expected_plan_sync_version: expectedVersion,
              p_schema_version: SCHEMA_VERSION,
              p_plan_data: { hacked: true },
              p_pruned_plan_ids: [victim.archivedPlanId],
            });
            assertEquals(actErr, null);
            assertEquals((actRes as { status: string }).status, 'stale_version');
          }

          const { data: delRpcRes, error: delRpcErr } = await attacker.client.rpc('sync_plan_delete', {
            p_plan_id: victim.activePlanId,
          });
          assertEquals(delRpcErr, null);
          assertEquals((delRpcRes as { status: string }).status, 'ok');

          await assertRpcDenied(
            attacker.client,
            'service_get_subscription',
            { p_uid: victim.uid },
            `${label}: service_get_subscription`
          );

          assertEquals(await adminSnapshot(victim.uid), victim.baseline);
          assertEquals(await adminSnapshot(attacker.uid), attacker.baseline);
        }
        console.log('[Test5] PASS: bidirectional direct and sync RPC isolation');

        const { data: anonProfs, error: anonProfsErr } = await anonClient
          .from('user_profiles')
          .select('user_id');
        assertEquals(anonProfsErr, null);
        assertEquals(anonProfs ?? [], []);

        const { data: anonPlans, error: anonPlansErr } = await anonClient
          .from('plans')
          .select('id');
        assertEquals(anonPlansErr, null);
        assertEquals(anonPlans ?? [], []);

        const { error: anonInsProfErr } = await anonClient.from('user_profiles').insert({
          user_id: acctA.uid,
          profile_data: { anon: true },
        });
        assertPgErrorCode(anonInsProfErr, ['42501'], 'anon profile insert');

        const { error: anonInsPlanErr } = await anonClient.from('plans').insert({
          id: crypto.randomUUID(),
          user_id: acctA.uid,
          origin: 'free_copy_paste',
          status: 'archived',
          schema_version: SCHEMA_VERSION,
          plan_data: { anon: true },
        });
        assertPgErrorCode(anonInsPlanErr, ['42501'], 'anon plan insert');

        const anonReportId = crypto.randomUUID();
        createdReportIds.push(anonReportId);
        const { error: anonInsReportErr } = await anonClient.from('plan_reports').insert({
          id: anonReportId,
          user_id: acctA.uid,
          plan_id: acctA.activePlanId,
          reason_code: 'other',
          schema_version: SCHEMA_VERSION,
        });
        assertPgErrorCode(anonInsReportErr, ['42501'], 'anon report insert');

        await assertRpcDenied(anonClient, 'get_pro_quota_status', {}, 'anon get_pro_quota_status');
        await assertRpcDenied(
          anonClient,
          'sync_profile',
          { p_expected_sync_version: 0, p_profile_data: {}, p_active_plan_id: null },
          'anon sync_profile'
        );
        await assertRpcDenied(
          anonClient,
          'sync_plan_upsert',
          {
            p_plan_id: crypto.randomUUID(),
            p_origin: 'free_copy_paste',
            p_status: 'archived',
            p_expected_sync_version: 0,
            p_schema_version: SCHEMA_VERSION,
            p_plan_data: {},
          },
          'anon sync_plan_upsert'
        );
        await assertRpcDenied(
          anonClient,
          'sync_plan_activation',
          {
            p_expected_profile_sync_version: 0,
            p_profile_data: {},
            p_plan_id: crypto.randomUUID(),
            p_origin: 'free_copy_paste',
            p_expected_plan_sync_version: 0,
            p_schema_version: SCHEMA_VERSION,
            p_plan_data: {},
            p_pruned_plan_ids: [],
          },
          'anon sync_plan_activation'
        );
        await assertRpcDenied(
          anonClient,
          'sync_plan_delete',
          { p_plan_id: acctA.activePlanId },
          'anon sync_plan_delete'
        );
        await assertRpcDenied(
          anonClient,
          'service_get_subscription',
          { p_uid: acctA.uid },
          'anon service_get_subscription'
        );

        const privateResp = await fetch(`${supabaseUrl}/rest/v1/subscriptions?select=*`, {
          headers: { apikey: anonKey, 'Accept-Profile': 'private' },
        });
        assertEquals(privateResp.status, 406);
        assertEquals((await privateResp.json()).code, 'PGRST106');
        console.log('[Test5] PASS: anonymous denial and private schema exclusion');

        const expiredPlanId = crypto.randomUUID();
        const { error: seedPlanErr } = await admin.from('plans').insert({
          id: expiredPlanId,
          user_id: expiredUser.uid,
          origin: 'pro_ai',
          status: 'active',
          sync_version: 1,
          schema_version: SCHEMA_VERSION,
          plan_data: { owner: 'expiredUser' },
        });
        if (seedPlanErr) throw seedPlanErr;
        const { error: seedProfErr } = await admin.from('user_profiles').insert({
          user_id: expiredUser.uid,
          active_plan_id: expiredPlanId,
          sync_version: 1,
          profile_data: { owner: 'expiredUser' },
        });
        if (seedProfErr) throw seedProfErr;
        const expiredBaseline = await adminSnapshot(expiredUser.uid);

        for (const [label, user, expectedStatus] of [
          ['expired', expiredUser, 'expired'],
          ['inactive', inactiveUser, 'none'],
        ] as const) {
          const { data: qData, error: qErr } = await user.client.rpc('get_pro_quota_status');
          if (qErr) throw qErr;
          assertEquals((qData as { status: string }).status, expectedStatus, label);
          assertEquals(
            (qData as { has_active_cloud_data: boolean }).has_active_cloud_data,
            false,
            label
          );

          const { data: selProf, error: selProfErr } = await user.client
            .from('user_profiles')
            .select('user_id');
          assertEquals(selProfErr, null);
          assertEquals(selProf ?? [], [], `${label}: must not read profiles`);

          const { data: selPlans, error: selPlansErr } = await user.client
            .from('plans')
            .select('id');
          assertEquals(selPlansErr, null);
          assertEquals(selPlans ?? [], [], `${label}: must not read plans`);

          const { error: insProfErr } = await user.client.from('user_profiles').insert({
            user_id: user.uid,
            profile_data: { blocked: true },
          });
          assertPgErrorCode(insProfErr, ['42501'], `${label}: profile insert`);

          const { error: insPlanErr } = await user.client.from('plans').insert({
            id: crypto.randomUUID(),
            user_id: user.uid,
            origin: 'free_copy_paste',
            status: 'archived',
            schema_version: SCHEMA_VERSION,
            plan_data: { blocked: true },
          });
          assertPgErrorCode(insPlanErr, ['42501'], `${label}: plan insert`);

          const lapsedReportId = crypto.randomUUID();
          createdReportIds.push(lapsedReportId);
          const { error: insRepErr } = await user.client.from('plan_reports').insert({
            id: lapsedReportId,
            user_id: user.uid,
            plan_id: expiredPlanId,
            reason_code: 'other',
            schema_version: SCHEMA_VERSION,
          });
          assertPgErrorCode(insRepErr, ['42501'], `${label}: report insert`);

          if (label === 'expired') {
            await assertDeniedMutations(
              user.client,
              expiredUser.uid,
              expiredPlanId,
              expiredUser.uid,
              'expired->self'
            );
          }
          await assertDeniedMutations(
            user.client,
            acctA.uid,
            acctA.activePlanId,
            user.uid,
            `${label}->userA`
          );

          const { data: spRes, error: spErr } = await user.client.rpc('sync_profile', {
            p_expected_sync_version: 1,
            p_profile_data: { blocked: true },
            p_active_plan_id: null,
          });
          assertEquals(spErr, null);
          assertEquals((spRes as { status: string }).status, 'pro_lapsed');

          const { data: suRes, error: suErr } = await user.client.rpc('sync_plan_upsert', {
            p_plan_id: expiredPlanId,
            p_origin: 'pro_ai',
            p_status: 'archived',
            p_expected_sync_version: 1,
            p_schema_version: SCHEMA_VERSION,
            p_plan_data: { blocked: true },
          });
          assertEquals(suErr, null);
          assertEquals((suRes as { status: string }).status, 'pro_lapsed');

          const { data: saRes, error: saErr } = await user.client.rpc('sync_plan_activation', {
            p_expected_profile_sync_version: 1,
            p_profile_data: { blocked: true },
            p_plan_id: expiredPlanId,
            p_origin: 'pro_ai',
            p_expected_plan_sync_version: 1,
            p_schema_version: SCHEMA_VERSION,
            p_plan_data: { blocked: true },
            p_pruned_plan_ids: [],
          });
          assertEquals(saErr, null);
          assertEquals((saRes as { status: string }).status, 'pro_lapsed');

          const { data: sdRes, error: sdErr } = await user.client.rpc('sync_plan_delete', {
            p_plan_id: expiredPlanId,
          });
          assertEquals(sdErr, null);
          assertEquals((sdRes as { status: string }).status, 'pro_lapsed');
        }

        assertEquals(await adminSnapshot(expiredUser.uid), expiredBaseline);
        assertEquals(await adminSnapshot(acctA.uid), acctA.baseline);
        assertEquals(await adminSnapshot(acctB.uid), acctB.baseline);
        console.log('[Test5] PASS: expired and inactive Pro enforcement');

        const fkFailures: string[] = [];
        for (const [attacker, victim] of [
          [acctA, acctB],
          [acctB, acctA],
        ] as const) {
          const label = `${attacker.tag}->${victim.tag}`;
          const missingPlanId = crypto.randomUUID();

          const { data: directData, error: directErr } = await attacker.client
            .from('user_profiles')
            .update({ active_plan_id: victim.activePlanId })
            .eq('user_id', attacker.uid)
            .select('user_id, active_plan_id');
          const directCode = typeof directErr?.code === 'string' ? directErr.code : 'none';
          if (directErr === null || (directCode !== '23503' && directCode !== '42501')) {
            fkFailures.push(
              `${label} direct active_plan_id (error_code=${directCode}, rows=${directData?.length ?? 0})`
            );
          }

          const { data: rpcData, error: rpcErr } = await attacker.client.rpc('sync_profile', {
            p_expected_sync_version: 5,
            p_profile_data: { owner: attacker.tag, hijack: 'active-plan' },
            p_active_plan_id: victim.activePlanId,
          });
          const rpcCode = typeof rpcErr?.code === 'string' ? rpcErr.code : 'none';
          const rpcStatus =
            rpcData && typeof rpcData === 'object' && 'status' in rpcData
              ? String((rpcData as { status: unknown }).status)
              : 'none';
          if (rpcErr === null || rpcCode !== '23503') {
            fkFailures.push(
              `${label} sync_profile active_plan_id (error_code=${rpcCode}, status=${rpcStatus})`
            );
          }

          const { data: missingDirectData, error: missingDirectErr } = await attacker.client
            .from('user_profiles')
            .update({ active_plan_id: missingPlanId })
            .eq('user_id', attacker.uid)
            .select('user_id, active_plan_id');
          const missingDirectCode =
            typeof missingDirectErr?.code === 'string' ? missingDirectErr.code : 'none';
          if (missingDirectErr === null || (missingDirectCode !== '23503' && missingDirectCode !== '42501')) {
            fkFailures.push(
              `${label} direct missing active_plan_id (error_code=${missingDirectCode}, rows=${missingDirectData?.length ?? 0})`
            );
          }

          const { data: missingRpcData, error: missingRpcErr } = await attacker.client.rpc(
            'sync_profile',
            {
              p_expected_sync_version: 5,
              p_profile_data: { owner: attacker.tag, missing: true },
              p_active_plan_id: missingPlanId,
            }
          );
          const missingRpcCode =
            typeof missingRpcErr?.code === 'string' ? missingRpcErr.code : 'none';
          const missingRpcStatus =
            missingRpcData && typeof missingRpcData === 'object' && 'status' in missingRpcData
              ? String((missingRpcData as { status: unknown }).status)
              : 'none';
          if (missingRpcErr === null || missingRpcCode !== '23503') {
            fkFailures.push(
              `${label} sync_profile missing active_plan_id (error_code=${missingRpcCode}, status=${missingRpcStatus})`
            );
          }

          const { data: nullVerData, error: nullVerErr } = await attacker.client.rpc(
            'sync_profile',
            {
              p_expected_sync_version: null,
              p_profile_data: { owner: attacker.tag, nullVersion: true },
              p_active_plan_id: null,
            }
          );
          assertEquals(nullVerErr, null, `${label} sync_profile null version error`);
          assertEquals(nullVerData, { status: 'stale_version', server_sync_version: 5 });

          const afterAttacker = await adminSnapshot(attacker.uid);
          const afterVictim = await adminSnapshot(victim.uid);
          if (JSON.stringify(afterAttacker) !== JSON.stringify(attacker.baseline)) {
            fkFailures.push(`${label} attacker profile mutated`);
          }
          if (JSON.stringify(afterVictim) !== JSON.stringify(victim.baseline)) {
            fkFailures.push(`${label} victim state mutated`);
          }
        }

        const { error: freshDirectErr } = await freshProUser.client.from('user_profiles').insert({
          user_id: freshProUser.uid,
          active_plan_id: acctA.activePlanId,
          profile_data: { hijack: 'insert' },
        });
        const freshDirectCode =
          typeof freshDirectErr?.code === 'string' ? freshDirectErr.code : 'none';
        if (freshDirectErr === null || (freshDirectCode !== '23503' && freshDirectCode !== '42501')) {
          fkFailures.push(
            `fresh->userA direct insert active_plan_id (error_code=${freshDirectCode})`
          );
        }

        const { data: freshRpcData, error: freshRpcErr } = await freshProUser.client.rpc(
          'sync_profile',
          {
            p_expected_sync_version: 0,
            p_profile_data: { hijack: 'rpc-insert' },
            p_active_plan_id: acctA.activePlanId,
          }
        );
        const freshRpcCode = typeof freshRpcErr?.code === 'string' ? freshRpcErr.code : 'none';
        const freshRpcStatus =
          freshRpcData && typeof freshRpcData === 'object' && 'status' in freshRpcData
            ? String((freshRpcData as { status: unknown }).status)
            : 'none';
        if (freshRpcErr === null || freshRpcCode !== '23503') {
          fkFailures.push(
            `fresh->userA sync_profile insert active_plan_id (error_code=${freshRpcCode}, status=${freshRpcStatus})`
          );
        }

        const { data: freshNullVerData, error: freshNullVerErr } = await freshProUser.client.rpc(
          'sync_profile',
          {
            p_expected_sync_version: null,
            p_profile_data: { nullVersion: true },
            p_active_plan_id: null,
          }
        );
        assertEquals(freshNullVerErr, null, 'fresh sync_profile null version error');
        assertEquals(freshNullVerData, { status: 'stale_version', server_sync_version: 0 });

        const afterFresh = await adminSnapshot(freshProUser.uid);
        if (JSON.stringify(afterFresh) !== JSON.stringify({ profile: null, plans: [] })) {
          fkFailures.push('fresh->userA fresh profile mutated');
        }
        const afterUserAFromFresh = await adminSnapshot(acctA.uid);
        if (JSON.stringify(afterUserAFromFresh) !== JSON.stringify(acctA.baseline)) {
          fkFailures.push('fresh->userA victim state mutated');
        }

        if (fkFailures.length > 0) {
          console.error(`[Test5] FAIL: cross-account active_plan_id: ${fkFailures.join('; ')}`);
        }
        assertEquals(fkFailures, [], `cross-account active_plan_id rejected: ${fkFailures.join('; ')}`);
        console.log('[Test5] PASS: cross-account active_plan_id rejected');
      },
      () => [
        ...(createdReportIds.length > 0
          ? [
              {
                label: 'deletePlanReports',
                run: async () => {
                  const { error } = await admin
                    .from('plan_reports')
                    .delete()
                    .in('id', createdReportIds);
                  if (error) throw new Error('plan_reports cleanup failed');
                },
              },
            ]
          : []),
        ...createdUserIds.map((uid, idx) => ({
          label: `deleteUser[${idx}]`,
          run: () => deleteDisposableUser((id) => admin.auth.admin.deleteUser(id), uid),
        })),
      ],
      'rls-cross-account-isolation'
    );
  },
});

Deno.test({
  name: 'Sec176 gated live CI: sustained quota concurrency, lease expiry, duplicate commit replay, and mid-flight entitlement check',
  ignore: !LIVE,
  fn: async () => {
    const { supabaseUrl, disposableDbMarker } = assertLocalHandlerEnv(Deno.env.toObject());
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    await verifyDisposableDatabase({
      expectedMarker: disposableDbMarker,
      readApiMarker: () => readApiDisposableMarker(admin),
    });

    const runId = crypto.randomUUID();
    const email = `sec176-live-${runId}@example.com`;
    let uid: string | null = null;
    await runWithCleanup(
      async () => {
        const { data: created, error: createErr } = await admin.auth.admin.createUser({
          email,
          password: 'TestPassword123!',
          email_confirm: true,
        });
        if (createErr || !created.user) throw createErr ?? new Error('Failed creating disposable user');
        uid = created.user.id;
        const { error: subErr } = await admin.rpc('service_upsert_subscription', {
          p_uid: uid,
          p_stripe_customer_id: `cus_live_${runId}`,
          p_stripe_subscription_id: `sub_live_${runId}`,
          p_status: 'active',
          p_cancel_at_period_end: false,
          p_period_start: new Date(Date.now() - 3600_000).toISOString(),
          p_period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          p_effective_expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          p_billing_root_hash: `hash_live_${runId}`,
          p_last_event_created: 1,
          p_synced_at: new Date().toISOString(),
        });
        if (subErr) throw subErr;

        const base = {
          p_billing_root_hash: `hash_live_${runId}`,
          p_period_start: new Date(Date.now() - 3600_000).toISOString(),
          p_period_end: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          p_uid: uid,
          p_intake_fingerprint: `fp_live_${runId}`,
        };
        const statusOf = async (name: string, params: Record<string, unknown>) => {
          const { data, error } = await admin.rpc(name, params);
          if (error) throw error;
          return (data as { status: string }).status;
        };
        const reserve = (key: string, ttl = 180) => statusOf('service_reserve_pro_quota_lease', {
          ...base, p_idempotency_key: key, p_lease_seconds: ttl,
        });
        const commit = (key: string) => statusOf('service_commit_lease_and_save_result', {
          p_idempotency_key: key, p_uid: uid, p_intake_fingerprint: base.p_intake_fingerprint,
          p_response_payload: { blueprint: { phases: [] }, schema_version: SCHEMA_VERSION },
        });
        const expiredKey = 'expiry-' + runId;
        assertEquals(await reserve(expiredKey, 1), 'reserved');
        await new Promise((resolve) => setTimeout(resolve, 1100));
        assertEquals(await commit(expiredKey), 'lease_expired');

        const setAccess = async (status: 'expired' | 'active', sequence: number) => {
          const { data, error } = await admin.rpc('service_apply_stripe_webhook', {
            p_event_id: 'evt_quota_' + sequence + '_' + runId,
            p_event_type: 'customer.subscription.updated', p_event_created: sequence,
            p_uid: uid, p_stripe_customer_id: 'cus_live_' + runId, p_stripe_subscription_id: 'sub_live_' + runId,
            p_status: status, p_cancel_at_period_end: false,
            p_period_start: base.p_period_start, p_period_end: base.p_period_end,
            p_effective_expires_at: status === 'expired' ? base.p_period_start : base.p_period_end,
            p_billing_root_hash: base.p_billing_root_hash,
          });
          if (error) throw error;
          assertEquals(data.applied, true);
        };
        const anon = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY') ?? '', {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const { data: signedIn, error: signInError } = await anon.auth.signInWithPassword({
          email, password: 'TestPassword123!', options: { captchaToken: TEST_TURNSTILE_TOKEN },
        });
        if (signInError || !signedIn.session) throw signInError ?? new Error('Missing disposable session');
        const intake = {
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
        const revokedKey = 'revoke-' + runId;
        const result = await handleGeneratePlanRequest(new Request(functionOrigin + '/functions/v1/generate-plan', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + signedIn.session.access_token, 'Idempotency-Key': revokedKey },
          body: JSON.stringify({ intake, supportedSchemaVersion: SCHEMA_VERSION }),
        }), {
          ...createLiveGeneratePlanDeps(),
          orderedReconcile: createOrderedSubscriptionRpcDeps(admin),
          retrieveStripeSubscription: async (id) => ({
            id,
            customer: 'cus_live_' + runId,
            status: 'active',
            cancel_at_period_end: false,
            current_period_start: Math.floor(Date.now() / 1000) - 3600,
            current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
            metadata: { supabase_user_id: uid! },
            items: { data: [{ price: { id: Deno.env.get('STRIPE_PRO_MONTHLY_PRICE_ID') ?? 'price_disposable_trial' } }] },
          }) as unknown as import('stripe').default.Subscription,
          fetchImpl: async () => {
            await setAccess('expired', 2);
            return Response.json({ candidates: [{
              finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(generateBlueprintFixture()) }] },
            }] });
          },
        });
        assertEquals(result.status, 403);
        assertEquals((await result.json()).error_code, 'pro_required');
        assertEquals(await reserve(revokedKey), 'key_already_released');
        await setAccess('active', 3);

        const racers = await Promise.all(Array.from({ length: 6 }, async (_, i) => {
          const key = 'race-' + i + '-' + runId;
          return { key, status: await reserve(key) };
        }));
        const winners = racers.filter(r => r.status === 'reserved');
        assertEquals(winners.length, 3);
        assertEquals(racers.filter(r => r.status === 'quota_exhausted').length, 3);
        const [first, second, third] = winners;
        assertEquals(await commit(first.key), 'committed');
        assertEquals(await commit(first.key), 'replay');
        const release = await admin.rpc('service_release_pro_quota_lease', { p_uid: uid, p_idempotency_key: second.key });
        if (release.error) throw release.error;
        assertEquals(release.data, 1);
        assertEquals(await reserve(second.key), 'key_already_released');
        const finalKey = 'replacement-' + runId;
        assertEquals(await reserve(finalKey), 'reserved');
        assertEquals(await commit(finalKey), 'committed');
        assertEquals(await commit(third.key), 'committed');
        assertEquals(await reserve('overflow-' + runId), 'quota_exhausted');
      },
      () =>
        uid
          ? [{ label: 'deleteSec176User', run: () => deleteDisposableUser((id) => admin.auth.admin.deleteUser(id), uid!) }]
          : [],
      'sec176-live-ci-check'
    );
  },
});

Deno.test({
  name: 'Sec182 combined trial checkout and webhook without browser return',
  ignore: !LIVE,
  fn: async () => {
    const { supabaseUrl, disposableDbMarker } = assertLocalHandlerEnv(Deno.env.toObject());
    const auth = { persistSession: false, autoRefreshToken: false };
    const admin = createClient(supabaseUrl, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth });
    await verifyDisposableDatabase({
      expectedMarker: disposableDbMarker, readApiMarker: () => readApiDisposableMarker(admin),
    });
    const run = crypto.randomUUID();
    const email = 'trial-' + run + '@example.com';
    const password = crypto.randomUUID() + 'Aa1!';
    const sessionId = 'cs_' + run;
    const customerId = 'cus_' + run;
    const subscriptionId = 'sub_' + run;
    const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (error || !data.user) throw error ?? new Error('User creation failed');
    const uid = data.user.id;
    let stub: ReturnType<typeof startStubServer> | undefined;
    try {
      const requests: URLSearchParams[] = [];
      stub = startStubServer({ port: 8787, customerId, subscriptionId,
        trialCheckout: { userId: uid, sessionId, onCreate: form => requests.push(form) } });
      const key = Deno.env.get('SUPABASE_ANON_KEY')!;
      const client = createClient(supabaseUrl, key, { auth });
      const login = await client.auth.signInWithPassword({ email, password,
        options: { captchaToken: TEST_TURNSTILE_TOKEN } });
      if (!login.data.session) throw login.error ?? new Error('Disposable login failed');
      const headers = { apikey: key, authorization: 'Bearer ' + login.data.session.access_token,
        'content-type': 'application/json', origin: 'http://127.0.0.1:5173' };
      const billing = async (body: Record<string, unknown>) => {
        const res = await fetch(supabaseUrl + '/functions/v1/stripe-billing', {
          method: 'POST', headers, body: JSON.stringify(body),
        });
        const payload = await res.json();
        assertEquals(res.status, 200, payload.error_code);
        return payload;
      };
      const { offer, checkoutKind } = await billing({ action: 'access' });
      assertEquals(checkoutKind, 'trial');
      const checkout = await billing({
        action: 'checkout', userId: uid, consentChecked: true, requestKey: crypto.randomUUID(),
        offerId: offer.offerId, termsVersion: offer.termsVersion, currency: offer.currency,
        unitAmountCents: offer.unitAmountCents, billingInterval: offer.billingInterval,
      });
      assertEquals(checkout.sessionId, sessionId);
      assertEquals(requests.length, 1);
      const form = requests[0];
      assertEquals(form.get('subscription_data[trial_period_days]'), '14');
      assertEquals(form.get('payment_method_collection'), 'always');
      assertEquals(form.get('payment_method_types[0]'), 'card');
      assertEquals(form.get('customer'), customerId);
      assertEquals(form.get('client_reference_id'), uid);
      const open = async () => {
        const row = await admin.rpc('service_get_open_checkout_attempt', { p_uid: uid });
        if (row.error) throw row.error;
        return row.data;
      };
      const attempt = (await open()).attempt;
      assertEquals(attempt.status, 'session_created');
      assertEquals(attempt.id, form.get('metadata[checkout_attempt_id]'));
      const stripe = createStripeClient('sk_test_stub_local', 'http://127.0.0.1:8787');
      const payload = JSON.stringify({
        id: 'evt_' + run, object: 'event', created: Math.floor(Date.now() / 1000),
        type: 'checkout.session.completed', data: { object: {
          id: sessionId, mode: 'subscription', status: 'complete', customer: customerId,
          subscription: subscriptionId, client_reference_id: uid,
          customer_details: { email },
          metadata: { checkout_attempt_id: attempt.id, supabase_user_id: uid },
        } },
      });
      const deliver = async () => {
        const header = await stripe.webhooks.generateTestHeaderStringAsync({
          payload, secret: Deno.env.get('STRIPE_WEBHOOK_SECRET')!,
        });
        const resp = await fetch(supabaseUrl + '/functions/v1/stripe-webhook', {
          method: 'POST', headers: { 'stripe-signature': header, 'content-type': 'application/json' },
          body: payload,
        });
        const result = await resp.json();
        assertEquals(resp.status, 200, result.error_code);
        return result;
      };
      assertEquals((await deliver()).applied, true);
      assertEquals((await open()).found, false);
      assertEquals((await deliver()).reason, 'duplicate_event');
      const access = await billing({ action: 'access' });
      assertEquals(access.phase, 'trialing');
      assertEquals(access.checkoutKind, null);
      assertEquals(requests.length, 1);
    } finally {
      try { await stub?.close(); } finally {
        await deleteDisposableUser((id) => admin.auth.admin.deleteUser(id), uid);
      }
    }
  },
});
