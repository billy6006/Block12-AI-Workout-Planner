-- ============================================================================
-- DRAFT REGRESSION TESTS — DO NOT EXECUTE AGAINST PRODUCTION OR SHARED DBs.
-- Block12 Section 187: Idempotent SQL regression suite for
-- supabase/migrations/0009_security_and_launch_hardening.sql
--
-- Status: UNEXECUTED static test script (no Docker/SQL executed).
-- Safe to run twice consecutively inside a disposable PostgreSQL 15.20 DB
-- with auth.users + migrations 0001-0009 applied. Always rolls back.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_uid_1 uuid := '00000000-0000-4000-9009-000000000001';
  v_uid_2 uuid := '00000000-0000-4000-9009-000000000002';
  v_uid_comp uuid := '00000000-0000-4000-9009-000000000003';
  v_now timestamptz := pg_catalog.now();
  v_hash_1 text := 'hash_0009_u1';
  v_hash_comp_1 text;
  v_hash_comp_2 text;
  v_res jsonb;
  v_ts bigint;
  v_email_hash text := pg_catalog.repeat('a', 64);
  v_card_hash text := pg_catalog.repeat('b', 64);
  v_snap jsonb;
  v_rl jsonb;
  v_err boolean;
BEGIN
  -- Seed synthetic accounts
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  VALUES
    (v_uid_1, 't0009-u1@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_2, 't0009-u2@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_comp, 't0009-comp@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');

  -- T09-1: pro_quota_reservations FK preserves rows on auth.users delete (ON DELETE SET NULL)
  INSERT INTO private.pro_quota_reservations (
    billing_root_hash, period_start, period_end, idempotency_key,
    user_id, intake_fingerprint, status, lease_expires_at
  ) VALUES (
    v_hash_1, v_now - interval '1 hour', v_now + interval '30 days', 'idem_0009_del_1',
    v_uid_2, 'fp_0009', 'committed', v_now + interval '3 minutes'
  );
  DELETE FROM auth.users WHERE id = v_uid_2;
  IF NOT EXISTS (
    SELECT 1 FROM private.pro_quota_reservations
    WHERE idempotency_key = 'idem_0009_del_1' AND user_id IS NULL
  ) THEN
    RAISE EXCEPTION 'T09-1 failed: quota reservation was deleted instead of user_id SET NULL';
  END IF;

  -- T09-2: comped_billing_hash is email-bound and survives delete/recreate
  v_hash_comp_1 := private.comped_billing_hash(v_uid_comp);
  IF v_hash_comp_1 NOT LIKE 'comped_email:%' THEN
    RAISE EXCEPTION 'T09-2 failed: expected comped_email prefix, got %', v_hash_comp_1;
  END IF;
  DELETE FROM auth.users WHERE id = v_uid_comp;
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  VALUES ('00000000-0000-4000-9009-000000000004', '  T0009-COMP@EXAMPLE.INVALID ', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');
  v_hash_comp_2 := private.comped_billing_hash('00000000-0000-4000-9009-000000000004'::uuid);
  IF v_hash_comp_1 <> v_hash_comp_2 THEN
    RAISE EXCEPTION 'T09-2 failed: email-bound comped hash changed across recreate (% vs %)', v_hash_comp_1, v_hash_comp_2;
  END IF;

  -- T09-3: Dynamic p_quota_limit enforcement (0, 1, 3, 5)
  v_res := public.service_reserve_pro_quota_lease(
    'hash_0009_lim0', v_now - interval '1 hour', v_now + interval '30 days',
    'idem_0009_l0', v_uid_1, 'fp_l0', 180, 0
  );
  IF v_res->>'status' <> 'quota_exhausted' THEN
    RAISE EXCEPTION 'T09-3 failed: limit 0 did not exhaust, got %', v_res;
  END IF;

  v_res := public.service_reserve_pro_quota_lease(
    'hash_0009_lim1', v_now - interval '1 hour', v_now + interval '30 days',
    'idem_0009_l1a', v_uid_1, 'fp_l1', 180, 1
  );
  IF v_res->>'status' <> 'reserved' THEN
    RAISE EXCEPTION 'T09-3 failed: limit 1 first reservation failed, got %', v_res;
  END IF;
  v_res := public.service_reserve_pro_quota_lease(
    'hash_0009_lim1', v_now - interval '1 hour', v_now + interval '30 days',
    'idem_0009_l1b', v_uid_1, 'fp_l1', 180, 1
  );
  IF v_res->>'status' <> 'quota_exhausted' THEN
    RAISE EXCEPTION 'T09-3 failed: limit 1 second reservation did not exhaust, got %', v_res;
  END IF;

  -- Reserve 4 slots under limit 5
  FOR i IN 1..5 LOOP
    v_res := public.service_reserve_pro_quota_lease(
      'hash_0009_lim5', v_now - interval '1 hour', v_now + interval '30 days',
      'idem_0009_l5_' || i, v_uid_1, 'fp_l5', 180, 5
    );
    IF v_res->>'status' <> 'reserved' THEN
      RAISE EXCEPTION 'T09-3 failed: limit 5 slot % failed, got %', i, v_res;
    END IF;
  END LOOP;
  v_res := public.service_reserve_pro_quota_lease(
    'hash_0009_lim5', v_now - interval '1 hour', v_now + interval '30 days',
    'idem_0009_l5_6', v_uid_1, 'fp_l5', 180, 5
  );
  IF v_res->>'status' <> 'quota_exhausted' THEN
    RAISE EXCEPTION 'T09-3 failed: limit 5 slot 6 did not exhaust, got %', v_res;
  END IF;

  -- T09-4: trial_redemptions ledger persists and matches email/card
  PERFORM public.service_record_trial_redemption(
    v_uid_1, 'offer_0009', v_email_hash, v_card_hash, 'cus_0009', 'sub_0009'
  );
  IF NOT public.service_check_trial_redemption('offer_0009', v_email_hash, NULL) THEN
    RAISE EXCEPTION 'T09-4 failed: email redemption check returned false';
  END IF;
  IF NOT public.service_check_trial_redemption('offer_0009', NULL, v_card_hash) THEN
    RAISE EXCEPTION 'T09-4 failed: card redemption check returned false';
  END IF;
  IF public.service_check_trial_redemption('offer_other', v_email_hash, v_card_hash) THEN
    RAISE EXCEPTION 'T09-4 failed: cross-offer redemption check returned true';
  END IF;

  -- T09-5: 0009 payment failure timestamp tracking preserves earliest
  PERFORM public.service_reconcile_subscription(
    v_uid_1, 'cus_0009', 'sub_0009_a', 'active', FALSE,
    v_now - interval '1 hour', v_now + interval '14 days', v_now + interval '14 days',
    v_hash_1, 0, 100, FALSE, 'reconcile', v_now
  );
  v_ts := public.service_record_or_get_first_payment_failure(v_uid_1, 'in_0009_1', 1900000500);
  IF v_ts <> 1900000500 THEN
    RAISE EXCEPTION 'T09-5 failed: expected 1900000500, got %', v_ts;
  END IF;
  v_ts := public.service_record_or_get_first_payment_failure(v_uid_1, 'in_0009_1', 1900000900);
  IF v_ts <> 1900000500 THEN
    RAISE EXCEPTION 'T09-5 failed: later retry overwrote earliest timestamp (%)', v_ts;
  END IF;
  v_ts := public.service_record_or_get_first_payment_failure(v_uid_1, 'in_0009_1', 1900000200);
  IF v_ts <> 1900000200 THEN
    RAISE EXCEPTION 'T09-5 failed: earlier delivery did not lower timestamp (%)', v_ts;
  END IF;
  PERFORM public.service_clear_payment_failure(v_uid_1);

  -- T09-6: service_get_account_billing_snapshot exposes real superseded subscriptions
  PERFORM public.service_reconcile_subscription(
    v_uid_1, 'cus_0009', 'sub_0009_b', 'active', FALSE,
    v_now - interval '1 hour', v_now + interval '28 days', v_now + interval '28 days',
    'hash_0009_b', 1, 200, TRUE, 'reconcile', v_now
  );
  v_snap := public.service_get_account_billing_snapshot(v_uid_1);
  IF v_snap->>'current_subscription_id' <> 'sub_0009_b'
     OR NOT ((v_snap->'superseded_subscription_ids') @> '["sub_0009_a"]'::jsonb) THEN
    RAISE EXCEPTION 'T09-6 failed: snapshot mismatch %', v_snap;
  END IF;

  -- T09-7: service_check_rate_limit enforces cap and run_ttl_cleanup preserves trial_redemptions
  v_rl := public.service_check_rate_limit('rl_0009_test', 2, 60);
  IF COALESCE((v_rl->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'T09-7 failed: request 1 denied %', v_rl;
  END IF;
  v_rl := public.service_check_rate_limit('rl_0009_test', 2, 60);
  IF COALESCE((v_rl->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'T09-7 failed: request 2 denied %', v_rl;
  END IF;
  v_rl := public.service_check_rate_limit('rl_0009_test', 2, 60);
  IF COALESCE((v_rl->>'allowed')::boolean, true) IS NOT FALSE THEN
    RAISE EXCEPTION 'T09-7 failed: request 3 was not rate-limited %', v_rl;
  END IF;
  INSERT INTO private.edge_rate_limits (bucket, window_start, request_count)
  VALUES ('rl_0009_old', v_now - interval '48 hours', 1);
  PERFORM private.run_ttl_cleanup();
  IF EXISTS (SELECT 1 FROM private.edge_rate_limits WHERE bucket = 'rl_0009_old') THEN
    RAISE EXCEPTION 'T09-7 failed: old rate limit row was not cleaned up';
  END IF;
  IF NOT public.service_check_trial_redemption('offer_0009', v_email_hash, NULL) THEN
    RAISE EXCEPTION 'T09-7 failed: run_ttl_cleanup deleted trial_redemptions';
  END IF;

  -- T09-8: Direct INSERT/UPDATE/DELETE privileges revoked on public.user_profiles and public.plans
  IF pg_catalog.has_table_privilege('authenticated', 'public.user_profiles', 'INSERT')
     OR pg_catalog.has_table_privilege('authenticated', 'public.user_profiles', 'UPDATE')
     OR pg_catalog.has_table_privilege('authenticated', 'public.user_profiles', 'DELETE')
     OR pg_catalog.has_table_privilege('anon', 'public.plans', 'INSERT')
     OR pg_catalog.has_table_privilege('authenticated', 'public.plans', 'UPDATE')
     OR pg_catalog.has_table_privilege('authenticated', 'public.plans', 'DELETE') THEN
    RAISE EXCEPTION 'T09-8 failed: direct table write privileges still granted on user_profiles/plans';
  END IF;

  -- T09-9: service_* RPCs strictly restricted to service_role
  v_err := pg_catalog.has_function_privilege('authenticated', 'public.service_check_rate_limit(text, integer, integer)', 'EXECUTE')
        OR pg_catalog.has_function_privilege('anon', 'public.service_get_account_billing_snapshot(uuid)', 'EXECUTE')
        OR pg_catalog.has_function_privilege('authenticated', 'public.service_record_trial_redemption(uuid, text, text, text, text, text)', 'EXECUTE');
  IF v_err THEN
    RAISE EXCEPTION 'T09-9 failed: non-service role has EXECUTE on 0009 service RPC';
  END IF;

  RAISE NOTICE '0009_security_and_launch_hardening.tests.sql: ALL 9 CHECKS PASSED';
END;
$$;

ROLLBACK;
