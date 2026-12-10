// Live Supabase Edge Functions integration suite.
// Runs against `supabase start` + `supabase db reset` + `stubServer.ts` when SUPABASE_LIVE_TEST=true.
import { assertEquals } from '@std/assert';
import { createClient } from '@supabase/supabase-js';
import { SCHEMA_VERSION } from '../_shared/plan-schema/index.ts';
import { startStubServer } from './stubServer.ts';

const LIVE = Deno.env.get('SUPABASE_LIVE_TEST') === 'true';

Deno.test({
  name: 'Stage 2 live Postgres RLS, comped_emails, quota lease & Edge Functions integration',
  ignore: !LIVE,
  fn: async () => {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? 'http://127.0.0.1:54321';
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const stub = startStubServer({ port: 8787 });

    try {
      const admin = createClient(supabaseUrl, serviceKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });

      // Verify private.* is not exposed through PostgREST (PGRST106)
      const privateResp = await fetch(`${supabaseUrl}/rest/v1/subscriptions?select=*`, {
        headers: {
          apikey: anonKey,
          'Accept-Profile': 'private',
        },
      });
      assertEquals(privateResp.status, 406);
      await privateResp.body?.cancel();

      // Create test user + grant comped access or active subscription and run lease stress test
      const email = `stage2-${crypto.randomUUID()}@example.com`;
      const { data: created, error: createErr } = await admin.auth.admin.createUser({
        email,
        password: 'TestPassword123!',
        email_confirm: true,
      });
      if (createErr || !created.user) throw createErr ?? new Error('Failed to create user');
      const uid = created.user.id;

      await admin.rpc('service_upsert_subscription', {
        p_uid: uid,
        p_stripe_customer_id: 'cus_stub_123',
        p_stripe_subscription_id: 'sub_stub_123',
        p_status: 'active',
        p_cancel_at_period_end: false,
        p_period_start: new Date(Date.now() - 3600_000).toISOString(),
        p_period_end: new Date(Date.now() + 30 * 86400_000).toISOString(),
        p_effective_expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
        p_billing_root_hash: 'stub_hash_integration',
        p_last_event_created: 1,
        p_synced_at: new Date().toISOString(),
      });

      const anonClient = createClient(supabaseUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: signInData } = await anonClient.auth.signInWithPassword({
        email,
        password: 'TestPassword123!',
      });
      const jwt = signInData.session?.access_token ?? '';

      // Concurrent 4-request lease stress test against generate-plan (max 3 allowed per cycle)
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
          fetch(`${supabaseUrl}/functions/v1/generate-plan`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${jwt}`,
              apikey: anonKey,
              'Idempotency-Key': `stress-${uid}-${idx}`,
              'X-Request-Id': `req-stress-${idx}`,
            },
            body: JSON.stringify({ intake, supportedSchemaVersion: SCHEMA_VERSION }),
          })
        )
      );
      const statuses = await Promise.all(
        results.map(async (r) => {
          await r.body?.cancel();
          return r.status;
        })
      );
      const okCount = statuses.filter((s) => s === 200).length;
      const quotaExceededCount = statuses.filter((s) => s === 429).length;
      assertEquals(okCount, 3);
      assertEquals(quotaExceededCount, 1);

      // Delete account cleanly via delete-account Edge Function
      const delRes = await fetch(`${supabaseUrl}/functions/v1/delete-account`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          apikey: anonKey,
        },
      });
      assertEquals(delRes.status, 200);
      await delRes.body?.cancel();
    } finally {
      await stub.close();
    }
  },
});
