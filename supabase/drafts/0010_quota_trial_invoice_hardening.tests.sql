-- ============================================================================
-- DRAFT REGRESSION TESTS — DO NOT EXECUTE AGAINST PRODUCTION OR SHARED DBs.
-- Block12 Section 187: Idempotent SQL regression suite for
-- supabase/migrations/0010_quota_trial_invoice_hardening.sql
--
-- Status: UNEXECUTED static test script (no Docker/SQL executed).
-- Safe to run twice consecutively inside a disposable PostgreSQL 15.20 DB
-- with auth.users + migrations 0001-0010 applied. Always rolls back.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_uid_1 uuid := '00000000-0000-4000-9010-000000000001';
  v_uid_2 uuid := '00000000-0000-4000-9010-000000000002';
  v_now timestamptz := pg_catalog.now();
  v_hash_1 text := 'hash_0010_u1';
  v_usage jsonb;
  v_res jsonb;
  v_q jsonb;
  v_rec jsonb;
  v_fail jsonb;
  v_clr jsonb;
  v_caught boolean;
  v_eff timestamptz;
  v_email_hash text := pg_catalog.repeat('c', 64);
  v_card_1 text := pg_catalog.repeat('d', 64);
  v_card_2 text := pg_catalog.repeat('e', 64);
BEGIN
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  VALUES
    (v_uid_1, 't0010-u1@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_2, 't0010-u2@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');

  PERFORM public.service_reconcile_subscription(
    v_uid_1, 'cus_0010_1', 'sub_0010_a', 'active', FALSE,
    v_now - interval '1 hour', v_now + interval '30 days', v_now + interval '30 days',
    v_hash_1, 0, 100, FALSE, 'reconcile', v_now
  );

  -- T10-1: Dynamic quota consistency (0, 1, 3, 5) across usage, reserve, and get_pro_quota_status
  v_usage := public.service_get_pro_quota_usage(v_uid_1, v_hash_1, v_now - interval '1 hour', 5);
  IF (v_usage->>'quota_limit')::integer <> 5 OR (v_usage->>'remaining_plans')::integer <> 5 THEN
    RAISE EXCEPTION 'T10-1 failed: expected 5/5 for limit 5, got %', v_usage;
  END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_uid_1::text, 'role', 'authenticated')::text, true);
  v_q := public.get_pro_quota_status();
  IF (v_q->>'remaining_plans')::integer <> 5 OR (v_q->>'quota_limit')::integer <> 5 OR (v_q->>'used_plans')::integer <> 0 THEN
    RAISE EXCEPTION 'T10-1 failed: get_pro_quota_status did not report 5 remaining / 0 used, got %', v_q;
  END IF;

  FOR i IN 1..4 LOOP
    v_res := public.service_reserve_pro_quota_lease(
      v_hash_1, v_now - interval '1 hour', v_now + interval '30 days',
      'idem_0010_' || i, v_uid_1, 'fp_0010', 180, 5
    );
    IF v_res->>'status' <> 'reserved' OR (v_res->>'remaining_plans')::integer <> (5 - i) THEN
      RAISE EXCEPTION 'T10-1 failed: slot % unexpected response %', i, v_res;
    END IF;
  END LOOP;

  v_q := public.get_pro_quota_status();
  IF (v_q->>'used_plans')::integer <> 4 OR (v_q->>'remaining_plans')::integer <> 1 THEN
    RAISE EXCEPTION 'T10-1 failed: expected used=4 remaining=1, got %', v_q;
  END IF;

  v_usage := public.service_get_pro_quota_usage(v_uid_1, v_hash_1, v_now - interval '1 hour', 5);
  IF (v_usage->>'used_plans')::integer <> 4 OR (v_usage->>'remaining_plans')::integer <> 1 THEN
    RAISE EXCEPTION 'T10-1 failed: service_get_pro_quota_usage disagreed with status: %', v_usage;
  END IF;

  -- Check limit 0 reports 0 remaining
  v_usage := public.service_get_pro_quota_usage(v_uid_1, v_hash_1, v_now - interval '1 hour', 0);
  IF (v_usage->>'remaining_plans')::integer <> 0 THEN
    RAISE EXCEPTION 'T10-1 failed: limit 0 should report 0 remaining, got %', v_usage;
  END IF;

  -- T10-2: Trial redemption fail-closed validation + multi-card matching
  v_caught := false;
  BEGIN
    PERFORM public.service_record_trial_redemption(v_uid_1, 'offer_0010', NULL, NULL, 'cus_0010_1', 'sub_0010_a');
  EXCEPTION WHEN invalid_parameter_value THEN
    v_caught := true;
  END;
  IF NOT v_caught THEN
    RAISE EXCEPTION 'T10-2 failed: missing identity did not raise invalid_parameter_value';
  END IF;

  v_rec := public.service_record_trial_redemption(
    v_uid_1, 'offer_0010', v_email_hash, ARRAY[v_card_1, v_card_2, v_card_1], 'cus_0010_1', 'sub_0010_a'
  );
  IF COALESCE((v_rec->>'recorded')::boolean, false) IS NOT TRUE OR (v_rec->>'card_count')::integer <> 2 THEN
    RAISE EXCEPTION 'T10-2 failed: unexpected record result %', v_rec;
  END IF;
  IF NOT public.service_check_trial_redemption('offer_0010', v_email_hash, NULL) THEN
    RAISE EXCEPTION 'T10-2 failed: email match failed';
  END IF;
  IF NOT public.service_check_trial_redemption('offer_0010', NULL, ARRAY[v_card_2]) THEN
    RAISE EXCEPTION 'T10-2 failed: card array match failed';
  END IF;
  IF public.service_check_trial_redemption('offer_other', v_email_hash, ARRAY[v_card_1]) THEN
    RAISE EXCEPTION 'T10-2 failed: cross-offer check matched';
  END IF;

  -- T10-3: Scoped invoice failure tracking (duplicate, earlier tightening, independent invoices, tombstone, replacement)
  UPDATE private.subscriptions
  SET status = 'in_grace_period', effective_expires_at = pg_catalog.to_timestamp(1900000500 + 259200)
  WHERE user_id = v_uid_1;

  v_fail := public.service_record_or_get_first_payment_failure(v_uid_1, 'sub_0010_a', 'in_0010_1', 1900000500, 259200);
  IF COALESCE((v_fail->>'applicable')::boolean, false) IS NOT TRUE OR (v_fail->>'first_failed_at')::bigint <> 1900000500 THEN
    RAISE EXCEPTION 'T10-3a failed: initial record %', v_fail;
  END IF;

  -- Later retry preserves earliest
  v_fail := public.service_record_or_get_first_payment_failure(v_uid_1, 'sub_0010_a', 'in_0010_1', 1900000900, 259200);
  IF (v_fail->>'first_failed_at')::bigint <> 1900000500 THEN
    RAISE EXCEPTION 'T10-3b failed: later retry overwrote earliest %', v_fail;
  END IF;

  -- Delayed earlier failure lowers first_failed_at AND tightens grace deadline
  v_fail := public.service_record_or_get_first_payment_failure(v_uid_1, 'sub_0010_a', 'in_0010_1', 1900000200, 259200);
  IF (v_fail->>'first_failed_at')::bigint <> 1900000200 THEN
    RAISE EXCEPTION 'T10-3c failed: earlier failure did not lower timestamp %', v_fail;
  END IF;
  SELECT effective_expires_at INTO v_eff FROM private.subscriptions WHERE user_id = v_uid_1;
  IF v_eff <> pg_catalog.to_timestamp(1900000200 + 259200) THEN
    RAISE EXCEPTION 'T10-3c failed: grace deadline not tightened, got %', v_eff;
  END IF;

  -- Independent second invoice failure returns its own timestamp while summary keeps earlier in_0010_1
  v_fail := public.service_record_or_get_first_payment_failure(v_uid_1, 'sub_0010_a', 'in_0010_2', 1900000600, 259200);
  IF COALESCE((v_fail->>'applicable')::boolean, false) IS NOT TRUE OR (v_fail->>'first_failed_at')::bigint <> 1900000600 THEN
    RAISE EXCEPTION 'T10-3d failed: second invoice returned wrong first_failed_at %', v_fail;
  END IF;
  IF (SELECT first_failed_invoice_id FROM private.subscriptions WHERE user_id = v_uid_1) <> 'in_0010_1' THEN
    RAISE EXCEPTION 'T10-3d failed: summary did not remain pointed at earliest invoice in_0010_1';
  END IF;
  v_clr := public.service_clear_payment_failure(v_uid_1, 'sub_0010_a', 'in_0010_1', 1900000700);
  IF COALESCE((v_clr->>'cleared')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'T10-3d failed: clear returned %', v_clr;
  END IF;
  IF (SELECT first_failed_invoice_id FROM private.subscriptions WHERE user_id = v_uid_1) <> 'in_0010_2' THEN
    RAISE EXCEPTION 'T10-3d failed: clearing in_0010_1 wiped in_0010_2';
  END IF;

  -- Delayed failure for already-cleared in_0010_1 returns applicable=false
  v_fail := public.service_record_or_get_first_payment_failure(v_uid_1, 'sub_0010_a', 'in_0010_1', 1900000100, 259200);
  IF COALESCE((v_fail->>'applicable')::boolean, true) IS NOT FALSE THEN
    RAISE EXCEPTION 'T10-3e failed: cleared invoice reopened grace %', v_fail;
  END IF;

  -- Out-of-order invoice.paid tombstone blocks subsequent invoice.payment_failed
  PERFORM public.service_clear_payment_failure(v_uid_1, 'sub_0010_a', 'in_0010_tomb', 1900000800);
  v_fail := public.service_record_or_get_first_payment_failure(v_uid_1, 'sub_0010_a', 'in_0010_tomb', 1900000750, 259200);
  IF COALESCE((v_fail->>'applicable')::boolean, true) IS NOT FALSE THEN
    RAISE EXCEPTION 'T10-3f failed: tombstoned invoice reopened grace %', v_fail;
  END IF;

  -- Cross-account ownership conflict rejected with 23505
  v_caught := false;
  BEGIN
    PERFORM public.service_record_or_get_first_payment_failure(v_uid_2, 'sub_0010_a', 'in_0010_2', 1900000600, 259200);
  EXCEPTION WHEN unique_violation THEN
    v_caught := true;
  END;
  IF NOT v_caught THEN
    RAISE EXCEPTION 'T10-3g failed: cross-account invoice failure did not raise unique_violation';
  END IF;

  -- Subscription replacement clears summary & blocks superseded sub_0010_a failures
  PERFORM public.service_reconcile_subscription(
    v_uid_1, 'cus_0010_1', 'sub_0010_b', 'active', FALSE,
    v_now - interval '1 hour', v_now + interval '30 days', v_now + interval '30 days',
    'hash_0010_b', 1, 200, TRUE, 'reconcile', v_now
  );
  IF EXISTS (
    SELECT 1 FROM private.subscriptions
    WHERE user_id = v_uid_1 AND (first_failed_invoice_id IS NOT NULL OR first_payment_failure_at IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'T10-3h failed: replacement did not clear old failure summary';
  END IF;
  v_fail := public.service_record_or_get_first_payment_failure(v_uid_1, 'sub_0010_a', 'in_0010_late', 1900001000, 259200);
  IF COALESCE((v_fail->>'applicable')::boolean, true) IS NOT FALSE OR v_fail->>'reason' <> 'superseded_subscription' THEN
    RAISE EXCEPTION 'T10-3h failed: superseded subscription failure was accepted %', v_fail;
  END IF;

  -- T10-4: Privilege isolation for new tables and RPCs
  IF pg_catalog.has_function_privilege('authenticated', 'public.service_get_pro_quota_usage(uuid, text, timestamptz, integer)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('anon', 'public.service_record_or_get_first_payment_failure(uuid, text, text, bigint, integer)', 'EXECUTE')
     OR pg_catalog.has_table_privilege('authenticated', 'private.account_quota_policies', 'SELECT')
     OR pg_catalog.has_table_privilege('authenticated', 'private.subscription_invoice_failures', 'SELECT') THEN
    RAISE EXCEPTION 'T10-4 failed: unauthorized privileges on 0010 objects';
  END IF;

  RAISE NOTICE '0010_quota_trial_invoice_hardening.tests.sql: ALL CHECKS PASSED';
END;
$$;

ROLLBACK;
