-- ============================================================================
-- DRAFT TEST SCRIPT — DO NOT EXECUTE AGAINST PRODUCTION OR SHARED DATABASES.
-- Block12 B12-TRIAL-02C-2B-R4: Rollback-only SQL regression tests for
-- supabase/drafts/0008_subscription_ordering.sql (UNEXECUTED — STATIC DRAFT)
--
-- Prerequisites (later, in an approved disposable PostgreSQL 15+ DB only):
--   - Migrations 0001-0005 applied unchanged.
--   - supabase/drafts/0006_checkout_attempts.sql applied unchanged.
--   - supabase/drafts/0007_subscription_ownership.sql applied unchanged.
--   - supabase/drafts/0008_subscription_ordering.sql applied.
--
-- Defaults to ROLLBACK so zero synthetic rows persist.
-- Every assertion uses null-safe IS DISTINCT FROM, explicit SQLSTATE + message
-- prefix checks, dynamic non-expired timestamps, and full 8-table to_jsonb()
-- snapshots where zero-write behavior is verified.
--
-- NOTE: Single-session sequential tests do NOT prove concurrent locking.
-- See supabase/drafts/0008_subscription_ordering.md for Procedures P08-A..P08-F.
-- ============================================================================

-- T08 baseline snapshot captured outside the test transaction in a temp table.
DROP TABLE IF EXISTS pg_temp._b12_0008_baseline;
CREATE TEMP TABLE _b12_0008_baseline (tbl text PRIMARY KEY, cnt bigint NOT NULL);
INSERT INTO _b12_0008_baseline (tbl, cnt)
VALUES
  ('private.subscriptions', (SELECT pg_catalog.count(*) FROM private.subscriptions)),
  ('private.stripe_webhook_events', (SELECT pg_catalog.count(*) FROM private.stripe_webhook_events)),
  ('private.stripe_webhook_event_identities', (SELECT pg_catalog.count(*) FROM private.stripe_webhook_event_identities)),
  ('private.subscription_ownership_links', (SELECT pg_catalog.count(*) FROM private.subscription_ownership_links)),
  ('private.subscription_lifecycle_state', (SELECT pg_catalog.count(*) FROM private.subscription_lifecycle_state)),
  ('private.checkout_customer_links', (SELECT pg_catalog.count(*) FROM private.checkout_customer_links)),
  ('private.checkout_attempts', (SELECT pg_catalog.count(*) FROM private.checkout_attempts)),
  ('private.checkout_attempt_request_keys', (SELECT pg_catalog.count(*) FROM private.checkout_attempt_request_keys));

BEGIN;

-- T01: Catalog signatures, SECURITY DEFINER, search_path="", unique lifecycle index, and privileges.
DO $$
DECLARE
  v_args text;
  v_ret text;
  v_secdef boolean;
  v_config text[];
  v_role text;
  v_sig text;
  v_roles text[] := ARRAY['service_role', 'authenticated', 'anon'];
  v_helper_sigs text[] := ARRAY[
    'private.guard_subscription_lifecycle_immutability()',
    'private.apply_ordered_subscription_write(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz, text, text, boolean, boolean, boolean, text, jsonb)'
  ];
  v_public_sigs text[] := ARRAY[
    'public.service_get_subscription(uuid)',
    'public.service_resolve_user_by_stripe(text, text)',
    'public.service_upsert_subscription(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz)',
    'public.service_apply_stripe_webhook(text, text, bigint, uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text)',
    'public.service_reconcile_subscription(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, bigint, boolean, text, timestamptz)'
  ];
  v_overload_cnt integer;
BEGIN
  SELECT pg_catalog.count(*) INTO v_overload_cnt
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'service_reconcile_subscription';
  IF v_overload_cnt IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'T01a failed: expected exactly 1 service_reconcile_subscription overload, got %', v_overload_cnt;
  END IF;

  SELECT pg_catalog.pg_get_function_result(p.oid), p.prosecdef, p.proconfig
  INTO v_ret, v_secdef, v_config
  FROM pg_catalog.pg_proc p
  WHERE p.oid = 'public.service_reconcile_subscription(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, bigint, boolean, text, timestamptz)'::regprocedure;
  IF v_ret IS DISTINCT FROM 'jsonb'
     OR v_secdef IS DISTINCT FROM TRUE
     OR NOT (COALESCE(v_config, ARRAY[]::text[]) @> ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'T01b failed: service_reconcile_subscription config mismatch: ret=% secdef=% cfg=%', v_ret, v_secdef, v_config;
  END IF;

  SELECT pg_catalog.pg_get_function_arguments(p.oid), pg_catalog.pg_get_function_result(p.oid), p.prosecdef, p.proconfig
  INTO v_args, v_ret, v_secdef, v_config
  FROM pg_catalog.pg_proc p
  WHERE p.oid = 'public.service_apply_stripe_webhook(text, text, bigint, uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text)'::regprocedure;
  IF v_ret IS DISTINCT FROM 'jsonb' OR v_secdef IS DISTINCT FROM TRUE OR NOT (COALESCE(v_config, ARRAY[]::text[]) @> ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'T01c failed: service_apply_stripe_webhook signature/config mismatch';
  END IF;

  SELECT pg_catalog.pg_get_function_result(p.oid), p.prosecdef, p.proconfig
  INTO v_ret, v_secdef, v_config
  FROM pg_catalog.pg_proc p
  WHERE p.oid = 'public.service_upsert_subscription(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz)'::regprocedure;
  IF v_ret IS DISTINCT FROM 'void' OR v_secdef IS DISTINCT FROM TRUE OR NOT (COALESCE(v_config, ARRAY[]::text[]) @> ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'T01d failed: service_upsert_subscription signature/config mismatch';
  END IF;

  IF pg_catalog.to_regclass('private.uq_subscription_lifecycle_one_current_per_account') IS NULL THEN
    RAISE EXCEPTION 'T01i failed: partial unique index uq_subscription_lifecycle_one_current_per_account missing';
  END IF;

  FOREACH v_role IN ARRAY v_roles LOOP
    FOREACH v_sig IN ARRAY v_helper_sigs LOOP
      IF pg_catalog.has_function_privilege(v_role, v_sig, 'EXECUTE') IS DISTINCT FROM FALSE THEN
        RAISE EXCEPTION 'T01e failed: role % unexpectedly has EXECUTE on %', v_role, v_sig;
      END IF;
    END LOOP;
  END LOOP;

  FOREACH v_sig IN ARRAY v_public_sigs LOOP
    IF pg_catalog.has_function_privilege('service_role', v_sig, 'EXECUTE') IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'T01f failed: service_role lacks EXECUTE on %', v_sig;
    END IF;
    IF pg_catalog.has_function_privilege('authenticated', v_sig, 'EXECUTE') IS DISTINCT FROM FALSE THEN
      RAISE EXCEPTION 'T01g failed: authenticated unexpectedly has EXECUTE on %', v_sig;
    END IF;
    IF pg_catalog.has_function_privilege('anon', v_sig, 'EXECUTE') IS DISTINCT FROM FALSE THEN
      RAISE EXCEPTION 'T01h failed: anon unexpectedly has EXECUTE on %', v_sig;
    END IF;
  END LOOP;
END;
$$;

-- T02-T06: Packages A, B, C, D (R2).
DO $$
DECLARE
  v_uid_hist uuid := '00000000-0000-4000-8000-000000000001';
  v_uid_auth uuid := '00000000-0000-4000-8000-000000000002';
  v_uid_s1   uuid := '00000000-0000-4000-8000-000000000003';
  v_uid_s2   uuid := '00000000-0000-4000-8000-000000000004';
  v_uid_s3   uuid := '00000000-0000-4000-8000-000000000009';
  v_uid_aa1  uuid := '00000000-0000-4000-8000-000000000011';
  v_uid_aa2  uuid := '00000000-0000-4000-8000-000000000012';
  v_uid_ag1  uuid := '00000000-0000-4000-8000-000000000013';
  v_uid_ag2  uuid := '00000000-0000-4000-8000-000000000014';
  v_uid_cf1  uuid := '00000000-0000-4000-8000-000000000015';
  v_uid_cf2  uuid := '00000000-0000-4000-8000-000000000016';
  v_uid_comp uuid := '00000000-0000-4000-8000-000000000017';
  v_uid_cas  uuid := '00000000-0000-4000-8000-000000000005';
  v_uid_leg  uuid := '00000000-0000-4000-8000-000000000006';
  v_uid_leg0 uuid := '00000000-0000-4000-8000-000000000010';
  v_uid_del  uuid := '00000000-0000-4000-8000-000000000007';
  v_uid_cus  uuid := '00000000-0000-4000-8000-000000000008';
  v_uid_sh1  uuid := '00000000-0000-4000-8000-000000000018';
  v_uid_sh2  uuid := '00000000-0000-4000-8000-000000000019';
  v_uid_sd1  uuid := '00000000-0000-4000-8000-000000000020';
  v_uid_sd2  uuid := '00000000-0000-4000-8000-000000000021';
  v_uid_hj1  uuid := '00000000-0000-4000-8000-000000000022';
  v_uid_hj2  uuid := '00000000-0000-4000-8000-000000000023';
  v_uid_co1  uuid := '00000000-0000-4000-8000-000000000024';
  v_uid_co2  uuid := '00000000-0000-4000-8000-000000000025';
  v_uid_cr   uuid := '00000000-0000-4000-8000-000000000026';
  v_uid_ex_h1 uuid := '00000000-0000-4000-8000-000000000031';
  v_uid_ex_h2 uuid := '00000000-0000-4000-8000-000000000032';
  v_uid_ex_hn uuid := '00000000-0000-4000-8000-000000000033';
  v_uid_ex_ps1 uuid := '00000000-0000-4000-8000-000000000034';
  v_uid_ex_ps2 uuid := '00000000-0000-4000-8000-000000000035';
  v_uid_ex_psn uuid := '00000000-0000-4000-8000-000000000036';
  v_uid_ex_pe1 uuid := '00000000-0000-4000-8000-000000000037';
  v_uid_ex_pe2 uuid := '00000000-0000-4000-8000-000000000038';
  v_uid_ex_pen uuid := '00000000-0000-4000-8000-000000000039';
  v_uid_ex_ee1 uuid := '00000000-0000-4000-8000-000000000040';
  v_uid_ex_ee2 uuid := '00000000-0000-4000-8000-000000000041';
  v_uid_ex_een uuid := '00000000-0000-4000-8000-000000000042';
  v_uid_ex_hh  uuid := '00000000-0000-4000-8000-000000000043';
  v_uid_ex_np  uuid := '00000000-0000-4000-8000-000000000044';

  v_now timestamptz := pg_catalog.now();
  v_pstart timestamptz := v_now - interval '1 hour';
  v_pend timestamptz := v_now + interval '14 days';
  v_past_start timestamptz := v_now - interval '15 days';
  v_past timestamptz := v_now - interval '1 day';
  v_res jsonb;
  v_get1 jsonb;
  v_get2 jsonb;
  v_sub_before private.subscriptions%ROWTYPE;
  v_sub_after private.subscriptions%ROWTYPE;
  v_sub_a private.subscriptions%ROWTYPE;
  v_sub_b private.subscriptions%ROWTYPE;
  v_life private.subscription_lifecycle_state%ROWTYPE;
  v_snap_before jsonb;
  v_snap_after jsonb;
  v_err_state text;
  v_err_msg text;
  v_caught boolean;
  v_rev bigint;
  v_check_uid uuid;
BEGIN
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  VALUES
    (v_uid_hist, 'ord-08-hist@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_auth, 'ord-08-auth@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_s1,   'ord-08-s1@example.invalid',   v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_s2,   'ord-08-s2@example.invalid',   v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_s3,   'ord-08-s3@example.invalid',   v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_aa1,  'ord-08-aa1@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_aa2,  'ord-08-aa2@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ag1,  'ord-08-ag1@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ag2,  'ord-08-ag2@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_cf1,  'ord-08-cf1@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_cf2,  'ord-08-cf2@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_comp, 'ord-08-comp@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_cas,  'ord-08-cas@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_leg,  'ord-08-leg@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_leg0, 'ord-08-leg0@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_del,  'ord-08-del@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_cus,  'ord-08-cus@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_sh1,  'ord-08-sh1@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_sh2,  'ord-08-sh2@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_sd1,  'ord-08-sd1@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_sd2,  'ord-08-sd2@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_hj1,  'ord-08-hj1@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_hj2,  'ord-08-hj2@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_co1,  'ord-08-co1@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_co2,  'ord-08-co2@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_cr,   'ord-08-cr@example.invalid',   v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_h1,  'ord-08-exh1@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_h2,  'ord-08-exh2@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_hn,  'ord-08-exhn@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_ps1, 'ord-08-exps1@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_ps2, 'ord-08-exps2@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_psn, 'ord-08-expsn@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_pe1, 'ord-08-expe1@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_pe2, 'ord-08-expe2@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_pen, 'ord-08-expen@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_ee1, 'ord-08-exee1@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_ee2, 'ord-08-exee2@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_een, 'ord-08-exeen@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_hh,  'ord-08-exhh@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_ex_np,  'ord-08-exnp@example.invalid',  v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');

  INSERT INTO private.comped_emails (email) VALUES ('ord-08-comp@example.invalid') ON CONFLICT DO NOTHING;

  -- --------------------------------------------------------------------------
  -- T02: Historical Subscription Protection (older, equal, later)
  -- --------------------------------------------------------------------------
  v_res := public.service_apply_stripe_webhook(
    'evt_08_hist_init', 'customer.subscription.created', 10, v_uid_hist, 'cus_08_hist', 'sub_08_old',
    'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_old'
  );
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T02a failed: %', v_res; END IF;

  v_rev := (public.service_get_subscription(v_uid_hist)->>'state_revision')::bigint;
  v_res := public.service_reconcile_subscription(
    v_uid_hist, 'cus_08_hist', 'sub_08_new', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_new',
    v_rev, 12, TRUE, 'reconcile', v_now
  );
  IF v_res->>'applied' IS DISTINCT FROM 'true' OR (v_res->>'state_revision')::bigint IS DISTINCT FROM (v_rev + 1) THEN
    RAISE EXCEPTION 'T02b failed: authorized replacement failed: %', v_res;
  END IF;

  SELECT * INTO v_life FROM private.subscription_lifecycle_state WHERE stripe_subscription_id = 'sub_08_old';
  IF NOT FOUND OR v_life.lifecycle_status IS DISTINCT FROM 'superseded' OR v_life.superseded_by_subscription_id IS DISTINCT FROM 'sub_08_new' THEN
    RAISE EXCEPTION 'T02c failed: %', pg_catalog.to_jsonb(v_life);
  END IF;
  SELECT * INTO v_sub_before FROM private.subscriptions WHERE user_id = v_uid_hist;

  v_res := public.service_apply_stripe_webhook('evt_08_old_11_del', 'customer.subscription.deleted', 11, v_uid_hist, 'cus_08_hist', 'sub_08_old', 'expired', FALSE, v_pstart, v_pend, v_pend, 'hash_08_old');
  IF v_res->>'applied' IS DISTINCT FROM 'false' OR v_res->>'reason' IS DISTINCT FROM 'historical_subscription_ignored' THEN RAISE EXCEPTION 'T02e1 failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_old_12_upd', 'customer.subscription.updated', 12, v_uid_hist, 'cus_08_hist', 'sub_08_old', 'expired', FALSE, v_pstart, v_pend, v_pend, 'hash_08_old');
  IF v_res->>'reason' IS DISTINCT FROM 'historical_subscription_ignored' THEN RAISE EXCEPTION 'T02e2 failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_old_13_del', 'customer.subscription.deleted', 13, v_uid_hist, 'cus_08_hist', 'sub_08_old', 'expired', FALSE, v_pstart, v_pend, v_pend, 'hash_08_old');
  IF v_res->>'reason' IS DISTINCT FROM 'historical_subscription_ignored' THEN RAISE EXCEPTION 'T02e3 failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_old_20_paid', 'invoice.paid', 20, v_uid_hist, 'cus_08_hist', 'sub_08_old', 'active', FALSE, v_pstart, v_pend + interval '30 days', v_pend + interval '30 days', 'hash_08_old');
  IF v_res->>'reason' IS DISTINCT FROM 'historical_subscription_ignored' THEN RAISE EXCEPTION 'T02e4 failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_old_20_fail', 'invoice.payment_failed', 20, v_uid_hist, 'cus_08_hist', 'sub_08_old', 'in_grace_period', FALSE, v_pstart, v_pend, v_pend + interval '3 days', 'hash_08_old');
  IF v_res->>'reason' IS DISTINCT FROM 'historical_subscription_ignored' THEN RAISE EXCEPTION 'T02e5 failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_old_13_del', 'customer.subscription.deleted', 13, v_uid_hist, 'cus_08_hist', 'sub_08_old', 'expired', FALSE, v_pstart, v_pend, v_pend, 'hash_08_old');
  IF v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN RAISE EXCEPTION 'T02e6 failed: %', v_res; END IF;
  SELECT * INTO v_sub_after FROM private.subscriptions WHERE user_id = v_uid_hist;
  IF pg_catalog.to_jsonb(v_sub_after) IS DISTINCT FROM pg_catalog.to_jsonb(v_sub_before) THEN RAISE EXCEPTION 'T02f failed'; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_upsert_subscription(v_uid_hist, 'cus_08_hist', 'sub_08_old', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_old', 25, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_historical_subscription%' THEN RAISE EXCEPTION 'T02g1 failed: % %', v_err_state, v_err_msg; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_hist, 'cus_08_hist', 'sub_08_old', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_old', v_sub_before.state_revision, 25, TRUE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_historical_subscription%' THEN RAISE EXCEPTION 'T02g2 failed: % %', v_err_state, v_err_msg; END IF;

  -- --------------------------------------------------------------------------
  -- T03: Replacement authority, complete snapshot, and retry of BOTH rejected events
  -- --------------------------------------------------------------------------
  v_res := public.service_apply_stripe_webhook('evt_08_auth_init', 'customer.subscription.created', 100, v_uid_auth, 'cus_08_auth', 'sub_08_a1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_a1');
  v_res := public.service_apply_stripe_webhook('evt_08_auth_exp', 'customer.subscription.deleted', 110, v_uid_auth, 'cus_08_auth', 'sub_08_a1', 'expired', FALSE, v_pstart, v_now, v_now, 'hash_08_a1');
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T03c failed: %', v_res; END IF;

  SELECT pg_catalog.jsonb_build_object(
    'subs', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(s) ORDER BY s.user_id) FROM private.subscriptions s), '[]'::jsonb),
    'evts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(e) ORDER BY e.event_id) FROM private.stripe_webhook_events e), '[]'::jsonb),
    'eids', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(i) ORDER BY i.event_id) FROM private.stripe_webhook_event_identities i), '[]'::jsonb),
    'slinks', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(l) ORDER BY l.stripe_subscription_id) FROM private.subscription_ownership_links l), '[]'::jsonb),
    'life', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(x) ORDER BY x.stripe_subscription_id) FROM private.subscription_lifecycle_state x), '[]'::jsonb),
    'clinks', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id) FROM private.checkout_customer_links c), '[]'::jsonb),
    'atts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id) FROM private.checkout_attempts a), '[]'::jsonb),
    'keys', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id) FROM private.checkout_attempt_request_keys k), '[]'::jsonb)
  ) INTO v_snap_before;

  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_08_unseen_upd', 'customer.subscription.updated', 105, v_uid_auth, 'cus_08_auth', 'sub_08_a2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_a2');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_replacement_requires_authority%' THEN RAISE EXCEPTION 'T03b1 failed: % %', v_err_state, v_err_msg; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_08_auth_resub_unauth', 'checkout.session.completed', 115, v_uid_auth, 'cus_08_auth', 'sub_08_a2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_a2');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_replacement_requires_authority%' THEN RAISE EXCEPTION 'T03b2 failed: % %', v_err_state, v_err_msg; END IF;

  v_rev := (public.service_get_subscription(v_uid_auth)->>'state_revision')::bigint;
  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_auth, 'cus_08_auth', 'sub_08_a2', 'active', FALSE, v_pstart, v_pend, v_pend, NULL, v_rev, 115, TRUE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_replacement%' THEN RAISE EXCEPTION 'T03b4 failed: % %', v_err_state, v_err_msg; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_auth, 'cus_08_auth', 'sub_08_a2', 'active', FALSE, NULL, v_pend, v_pend, 'hash_08_a2', v_rev, 115, TRUE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_replacement%' THEN RAISE EXCEPTION 'T03b5 failed: % %', v_err_state, v_err_msg; END IF;

  SELECT pg_catalog.jsonb_build_object(
    'subs', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(s) ORDER BY s.user_id) FROM private.subscriptions s), '[]'::jsonb),
    'evts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(e) ORDER BY e.event_id) FROM private.stripe_webhook_events e), '[]'::jsonb),
    'eids', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(i) ORDER BY i.event_id) FROM private.stripe_webhook_event_identities i), '[]'::jsonb),
    'slinks', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(l) ORDER BY l.stripe_subscription_id) FROM private.subscription_ownership_links l), '[]'::jsonb),
    'life', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(x) ORDER BY x.stripe_subscription_id) FROM private.subscription_lifecycle_state x), '[]'::jsonb),
    'clinks', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id) FROM private.checkout_customer_links c), '[]'::jsonb),
    'atts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id) FROM private.checkout_attempts a), '[]'::jsonb),
    'keys', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id) FROM private.checkout_attempt_request_keys k), '[]'::jsonb)
  ) INTO v_snap_after;
  IF v_snap_after IS DISTINCT FROM v_snap_before THEN RAISE EXCEPTION 'T03b3 failed: rejected writes mutated evidence'; END IF;

  -- Authorized replacement with expired NULL dates: zero predecessor bleed.
  v_res := public.service_reconcile_subscription(v_uid_auth, 'cus_08_auth', 'sub_08_a2', 'expired', FALSE, NULL, NULL, NULL, 'hash_08_a2', v_rev, 115, TRUE, 'reconcile', v_now);
  IF v_res->>'applied' IS DISTINCT FROM 'true' OR (v_res->>'state_revision')::bigint IS DISTINCT FROM (v_rev + 1) THEN RAISE EXCEPTION 'T03d failed: %', v_res; END IF;
  SELECT * INTO v_sub_after FROM private.subscriptions WHERE user_id = v_uid_auth;
  IF v_sub_after.period_start IS NOT NULL OR v_sub_after.period_end IS NOT NULL OR v_sub_after.effective_expires_at IS NOT NULL OR v_sub_after.billing_root_hash IS DISTINCT FROM 'hash_08_a2' THEN
    RAISE EXCEPTION 'T03d2 failed: predecessor field bleed: %', pg_catalog.to_jsonb(v_sub_after);
  END IF;

  -- R2: Retry BOTH originally rejected events (105 -> stale_event, 115 -> same_second_reconciliation_required + duplicate_event).
  v_res := public.service_apply_stripe_webhook('evt_08_unseen_upd', 'customer.subscription.updated', 105, v_uid_auth, 'cus_08_auth', 'sub_08_a2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_a2');
  IF v_res->>'reason' IS DISTINCT FROM 'stale_event' THEN RAISE EXCEPTION 'T03f1 failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_auth_resub_unauth', 'checkout.session.completed', 115, v_uid_auth, 'cus_08_auth', 'sub_08_a2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_a2');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T03f2 failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_auth_resub_unauth', 'checkout.session.completed', 115, v_uid_auth, 'cus_08_auth', 'sub_08_a2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_a2');
  IF v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN RAISE EXCEPTION 'T03f3 failed: %', v_res; END IF;

  -- --------------------------------------------------------------------------
  -- T04 (R2 Package A): ALL material same-second conflicts -> expired + NULL synced_at + has_active_pro=FALSE
  -- --------------------------------------------------------------------------
  -- Reject invalid p_event_created = 0 on webhook.
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_08_zero', 'customer.subscription.updated', 0, v_uid_s1, 'cus_08_s1', 'sub_08_s1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_s1');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '22023' OR v_err_msg NOT LIKE 'subscription_webhook_invalid_event%' THEN RAISE EXCEPTION 'T04z failed: % %', v_err_state, v_err_msg; END IF;

  -- Pair 1: active/expired both orders (s1, s2).
  v_res := public.service_apply_stripe_webhook('evt_08_s1_act', 'customer.subscription.updated', 1000, v_uid_s1, 'cus_08_s1', 'sub_08_s1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_s1');
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T04a failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_s1_noop', 'customer.subscription.updated', 1000, v_uid_s1, 'cus_08_s1', 'sub_08_s1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_s1');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_noop' THEN RAISE EXCEPTION 'T04b failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_s1_del', 'customer.subscription.deleted', 1000, v_uid_s1, 'cus_08_s1', 'sub_08_s1', 'expired', FALSE, v_pstart, v_pend, v_pend, 'hash_08_s1');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04c failed: %', v_res; END IF;

  v_res := public.service_apply_stripe_webhook('evt_08_s2_del', 'customer.subscription.deleted', 1000, v_uid_s2, 'cus_08_s2', 'sub_08_s2', 'expired', FALSE, v_pstart, v_pend, v_pend, 'hash_08_s2');
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T04e0 failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_s2_act', 'customer.subscription.updated', 1000, v_uid_s2, 'cus_08_s2', 'sub_08_s2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_s2');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04e1 failed: %', v_res; END IF;

  -- Pair 2: active (future expiry) vs active (past expiry, valid interval v_past_start < v_past) in BOTH orders (aa1, aa2).
  PERFORM public.service_apply_stripe_webhook('evt_aa1_f', 'customer.subscription.updated', 1000, v_uid_aa1, 'cus_aa1', 'sub_aa1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_aa1');
  PERFORM public.service_apply_stripe_webhook('evt_aa1_p', 'customer.subscription.updated', 1000, v_uid_aa1, 'cus_aa1', 'sub_aa1', 'active', FALSE, v_past_start, v_past, v_past, 'hash_aa1');
  PERFORM public.service_apply_stripe_webhook('evt_aa2_p', 'customer.subscription.updated', 1000, v_uid_aa2, 'cus_aa2', 'sub_aa2', 'active', FALSE, v_past_start, v_past, v_past, 'hash_aa2');
  PERFORM public.service_apply_stripe_webhook('evt_aa2_f', 'customer.subscription.updated', 1000, v_uid_aa2, 'cus_aa2', 'sub_aa2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_aa2');

  -- Pair 3: active vs in_grace_period in BOTH orders (ag1, ag2).
  PERFORM public.service_apply_stripe_webhook('evt_ag1_a', 'customer.subscription.updated', 1000, v_uid_ag1, 'cus_ag1', 'sub_ag1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ag1');
  PERFORM public.service_apply_stripe_webhook('evt_ag1_g', 'invoice.payment_failed', 1000, v_uid_ag1, 'cus_ag1', 'sub_ag1', 'in_grace_period', FALSE, v_pstart, v_pend, v_pend + interval '3 days', 'hash_ag1');
  PERFORM public.service_apply_stripe_webhook('evt_ag2_g', 'invoice.payment_failed', 1000, v_uid_ag2, 'cus_ag2', 'sub_ag2', 'in_grace_period', FALSE, v_pstart, v_pend, v_pend + interval '3 days', 'hash_ag2');
  PERFORM public.service_apply_stripe_webhook('evt_ag2_a', 'customer.subscription.updated', 1000, v_uid_ag2, 'cus_ag2', 'sub_ag2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ag2');

  -- Pair 4: hash-only conflict (s3).
  PERFORM public.service_apply_stripe_webhook('evt_08_s3_a', 'customer.subscription.updated', 1000, v_uid_s3, 'cus_08_s3', 'sub_08_s3', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_s3_a');
  PERFORM public.service_apply_stripe_webhook('evt_08_s3_b', 'customer.subscription.updated', 1000, v_uid_s3, 'cus_08_s3', 'sub_08_s3', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_s3_b');

  -- Pair 5: cancel_at_period_end-only conflict in BOTH orders (cf1, cf2).
  PERFORM public.service_apply_stripe_webhook('evt_cf1_f', 'customer.subscription.updated', 1000, v_uid_cf1, 'cus_cf1', 'sub_cf1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_cf1');
  PERFORM public.service_apply_stripe_webhook('evt_cf1_t', 'customer.subscription.updated', 1000, v_uid_cf1, 'cus_cf1', 'sub_cf1', 'active', TRUE,  v_pstart, v_pend, v_pend, 'hash_cf1');
  PERFORM public.service_apply_stripe_webhook('evt_cf2_t', 'customer.subscription.updated', 1000, v_uid_cf2, 'cus_cf2', 'sub_cf2', 'active', TRUE,  v_pstart, v_pend, v_pend, 'hash_cf2');
  PERFORM public.service_apply_stripe_webhook('evt_cf2_f', 'customer.subscription.updated', 1000, v_uid_cf2, 'cus_cf2', 'sub_cf2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_cf2');

  -- R3 Package A — Pair 6: hash=H vs hash=NULL in BOTH orders (sh1, sh2).
  v_res := public.service_apply_stripe_webhook('evt_sh1_h', 'customer.subscription.updated', 1000, v_uid_sh1, 'cus_sh1', 'sub_sh1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_sh_H');
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T04sh1a failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_sh1_n', 'customer.subscription.updated', 1000, v_uid_sh1, 'cus_sh1', 'sub_sh1', 'active', FALSE, v_pstart, v_pend, v_pend, NULL);
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04sh1b failed (hash=H then NULL treated as noop): %', v_res; END IF;

  v_res := public.service_apply_stripe_webhook('evt_sh2_n', 'customer.subscription.updated', 1000, v_uid_sh2, 'cus_sh2', 'sub_sh2', 'active', FALSE, v_pstart, v_pend, v_pend, NULL);
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T04sh2a failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_sh2_h', 'customer.subscription.updated', 1000, v_uid_sh2, 'cus_sh2', 'sub_sh2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_sh_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04sh2b failed: %', v_res; END IF;

  -- R3 Package A — Pair 7: dates present vs dates NULL in BOTH orders (sd1, sd2).
  v_res := public.service_apply_stripe_webhook('evt_sd1_d', 'customer.subscription.updated', 1000, v_uid_sd1, 'cus_sd1', 'sub_sd1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_sd');
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T04sd1a failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_sd1_n', 'customer.subscription.updated', 1000, v_uid_sd1, 'cus_sd1', 'sub_sd1', 'active', FALSE, NULL, NULL, NULL, 'hash_sd');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04sd1b failed (dates then NULL treated as noop): %', v_res; END IF;

  v_res := public.service_apply_stripe_webhook('evt_sd2_n', 'customer.subscription.updated', 1000, v_uid_sd2, 'cus_sd2', 'sub_sd2', 'active', FALSE, NULL, NULL, NULL, 'hash_sd');
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T04sd2a failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_sd2_d', 'customer.subscription.updated', 1000, v_uid_sd2, 'cus_sd2', 'sub_sd2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_sd');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04sd2b failed: %', v_res; END IF;

  -- R3 Package A — Pair 8: hash=H vs hash=J in BOTH orders (hj1, hj2).
  v_res := public.service_apply_stripe_webhook('evt_hj1_h', 'customer.subscription.updated', 1000, v_uid_hj1, 'cus_hj1', 'sub_hj1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_hj_H');
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T04hj1a failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_hj1_j', 'customer.subscription.updated', 1000, v_uid_hj1, 'cus_hj1', 'sub_hj1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_hj_J');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04hj1b failed: %', v_res; END IF;

  v_res := public.service_apply_stripe_webhook('evt_hj2_j', 'customer.subscription.updated', 1000, v_uid_hj2, 'cus_hj2', 'sub_hj2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_hj_J');
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T04hj2a failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_hj2_h', 'customer.subscription.updated', 1000, v_uid_hj2, 'cus_hj2', 'sub_hj2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_hj_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04hj2b failed: %', v_res; END IF;

  -- Verify EVERY disputed account returns expired + NULL synced_at + needs_reconciliation=TRUE + has_active_pro=FALSE.
  FOREACH v_check_uid IN ARRAY ARRAY[v_uid_s1, v_uid_s2, v_uid_aa1, v_uid_aa2, v_uid_ag1, v_uid_ag2, v_uid_s3, v_uid_cf1, v_uid_cf2, v_uid_sh1, v_uid_sh2, v_uid_sd1, v_uid_sd2, v_uid_hj1, v_uid_hj2] LOOP
    SELECT * INTO v_sub_a FROM private.subscriptions WHERE user_id = v_check_uid;
    v_get1 := public.service_get_subscription(v_check_uid);
    IF v_sub_a.status IS DISTINCT FROM 'expired'
       OR v_sub_a.synced_at IS NOT NULL
       OR v_sub_a.needs_reconciliation IS DISTINCT FROM TRUE
       OR (v_get1->>'status') IS DISTINCT FROM 'expired'
       OR (v_get1->>'synced_at') IS NOT NULL
       OR private.has_active_pro(v_check_uid) IS DISTINCT FROM FALSE THEN
      RAISE EXCEPTION 'T04_READER failed for %: row=% get=%', v_check_uid, pg_catalog.to_jsonb(v_sub_a), v_get1;
    END IF;
  END LOOP;

  -- Independent comped user retains active Pro access even when subscription row is ambiguous.
  PERFORM public.service_apply_stripe_webhook('evt_comp_1', 'customer.subscription.updated', 1000, v_uid_comp, 'cus_comp', 'sub_comp', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_comp');
  PERFORM public.service_apply_stripe_webhook('evt_comp_2', 'customer.subscription.deleted', 1000, v_uid_comp, 'cus_comp', 'sub_comp', 'expired', FALSE, v_pstart, v_pend, v_pend, 'hash_comp');
  IF private.has_active_pro(v_uid_comp) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'T04_COMPED failed: comped user lost access during ambiguous subscription state';
  END IF;

  -- --------------------------------------------------------------------------
  -- T04r (R2 Package B): Incomplete recovery MUST NOT clear needs_reconciliation
  -- --------------------------------------------------------------------------
  SELECT * INTO v_sub_before FROM private.subscriptions WHERE user_id = v_uid_s1;
  -- Missing billing_root_hash on newer webhook -> 23514 unconsumed.
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_rec_nohash', 'customer.subscription.updated', 1001, v_uid_s1, 'cus_08_s1', 'sub_08_s1', 'active', FALSE, v_pstart, v_pend, v_pend, NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_recovery%' THEN RAISE EXCEPTION 'T04r1 failed: % %', v_err_state, v_err_msg; END IF;
  IF EXISTS (SELECT 1 FROM private.stripe_webhook_events WHERE event_id = 'evt_rec_nohash') THEN RAISE EXCEPTION 'T04r1b failed: event consumed'; END IF;

  -- Missing period_end/expiry on newer active webhook -> 23514 unconsumed.
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_rec_nodate', 'customer.subscription.updated', 1001, v_uid_s1, 'cus_08_s1', 'sub_08_s1', 'active', FALSE, v_pstart, NULL, NULL, 'hash_08_s1');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_recovery%' THEN RAISE EXCEPTION 'T04r2 failed: % %', v_err_state, v_err_msg; END IF;

  -- Missing subscription ID (customer-only) cannot clear ambiguity on subscription-bearing row.
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_rec_nosub', 'charge.refunded', 1001, v_uid_s1, 'cus_08_s1', NULL, 'expired', FALSE, NULL, NULL, v_now, NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_recovery%' THEN RAISE EXCEPTION 'T04r3 failed: % %', v_err_state, v_err_msg; END IF;

  -- Matching-revision reconcile missing billing_root_hash or dates -> 23514.
  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_s1, 'cus_08_s1', 'sub_08_s1', 'active', FALSE, v_pstart, v_pend, v_pend, NULL, v_sub_before.state_revision, NULL, FALSE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_recovery%' THEN RAISE EXCEPTION 'T04r4 failed: % %', v_err_state, v_err_msg; END IF;

  IF (SELECT pg_catalog.to_jsonb(s) FROM private.subscriptions s WHERE user_id = v_uid_s1) IS DISTINCT FROM pg_catalog.to_jsonb(v_sub_before) THEN
    RAISE EXCEPTION 'T04r5 failed: rejected incomplete recovery mutated row';
  END IF;

  -- R3 restored R1 T04d0/T04d1: Stale-revision recovery (40001) while disputed MUST NOT clear needs_reconciliation.
  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_s1, 'cus_08_s1', 'sub_08_s1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_s1', v_sub_before.state_revision - 1, 1002, FALSE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '40001' OR v_err_msg NOT LIKE 'subscription_ordering_stale_revision%' THEN RAISE EXCEPTION 'T04d0 failed: % %', v_err_state, v_err_msg; END IF;
  IF (SELECT needs_reconciliation FROM private.subscriptions WHERE user_id = v_uid_s1) IS DISTINCT FROM TRUE THEN RAISE EXCEPTION 'T04d1 failed: stale recovery cleared marker'; END IF;

  -- Complete fresh reconcile clears needs_reconciliation & restores synced_at.
  v_res := public.service_reconcile_subscription(v_uid_s1, 'cus_08_s1', 'sub_08_s1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_s1_fresh', v_sub_before.state_revision, 1002, FALSE, 'reconcile', v_now);
  IF v_res->>'applied' IS DISTINCT FROM 'true' OR (v_res->>'state_revision')::bigint IS DISTINCT FROM (v_sub_before.state_revision + 1) THEN RAISE EXCEPTION 'T04r6 failed: %', v_res; END IF;
  SELECT * INTO v_sub_after FROM private.subscriptions WHERE user_id = v_uid_s1;
  IF v_sub_after.needs_reconciliation IS DISTINCT FROM FALSE OR v_sub_after.synced_at IS NULL OR v_sub_after.billing_root_hash IS DISTINCT FROM 'hash_08_s1_fresh' THEN
    RAISE EXCEPTION 'T04r6b failed: %', pg_catalog.to_jsonb(v_sub_after);
  END IF;

  -- R3 Package B: Customer-only unresolved row (stored stripe_subscription_id IS NULL) MUST reject incomplete recovery on BOTH writers.
  PERFORM public.service_apply_stripe_webhook('evt_co1_init', 'charge.refunded', 100, v_uid_co1, 'cus_co1', NULL, 'expired', FALSE, NULL, NULL, v_past, NULL);
  v_res := public.service_apply_stripe_webhook('evt_co1_tie', 'charge.refunded', 100, v_uid_co1, 'cus_co1', NULL, 'expired', TRUE, NULL, NULL, v_past, NULL);
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04co1_tie failed: %', v_res; END IF;
  SELECT * INTO v_sub_before FROM private.subscriptions WHERE user_id = v_uid_co1;

  -- Webhook missing sub_id (NULL) -> 23514 unconsumed.
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_co1_nosub', 'customer.subscription.updated', 101, v_uid_co1, 'cus_co1', NULL, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_co1');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_recovery%' THEN RAISE EXCEPTION 'T04co1_wh_nosub failed: % %', v_err_state, v_err_msg; END IF;
  IF EXISTS (SELECT 1 FROM private.stripe_webhook_events WHERE event_id = 'evt_co1_nosub') THEN RAISE EXCEPTION 'T04co1_wh_nosub consumed event'; END IF;

  -- Webhook missing/blank billing_root_hash -> 23514 unconsumed.
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_co1_nohash', 'customer.subscription.updated', 101, v_uid_co1, 'cus_co1', 'sub_co1', 'active', FALSE, v_pstart, v_pend, v_pend, '   ');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_recovery%' THEN RAISE EXCEPTION 'T04co1_wh_nohash failed: % %', v_err_state, v_err_msg; END IF;

  -- Reconcile missing sub_id or blank hash -> 23514.
  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_co1, 'cus_co1', NULL, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_co1', v_sub_before.state_revision, 101, FALSE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_recovery%' THEN RAISE EXCEPTION 'T04co1_rc_nosub failed: % %', v_err_state, v_err_msg; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_co1, 'cus_co1', 'sub_co1', 'active', FALSE, v_pstart, v_pend, v_pend, '', v_sub_before.state_revision, 101, FALSE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_recovery%' THEN RAISE EXCEPTION 'T04co1_rc_nohash failed: % %', v_err_state, v_err_msg; END IF;

  -- Full row unchanged after all rejections.
  IF (SELECT pg_catalog.to_jsonb(s) FROM private.subscriptions s WHERE user_id = v_uid_co1) IS DISTINCT FROM pg_catalog.to_jsonb(v_sub_before) THEN
    RAISE EXCEPTION 'T04co1_snap failed: rejected customer-only recovery mutated row';
  END IF;

  -- Valid first binding & complete recovery via reconcile (co1) and newer webhook retry (co2) + duplicate replay.
  v_res := public.service_reconcile_subscription(v_uid_co1, 'cus_co1', 'sub_co1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_co1', v_sub_before.state_revision, 101, FALSE, 'reconcile', v_now);
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T04co1_ok failed: %', v_res; END IF;
  IF private.has_active_pro(v_uid_co1) IS DISTINCT FROM TRUE THEN RAISE EXCEPTION 'T04co1_pro failed'; END IF;

  PERFORM public.service_apply_stripe_webhook('evt_co2_init', 'charge.refunded', 100, v_uid_co2, 'cus_co2', NULL, 'expired', FALSE, NULL, NULL, v_past, NULL);
  PERFORM public.service_apply_stripe_webhook('evt_co2_tie', 'charge.refunded', 100, v_uid_co2, 'cus_co2', NULL, 'expired', TRUE, NULL, NULL, v_past, NULL);
  SELECT * INTO v_sub_before FROM private.subscriptions WHERE user_id = v_uid_co2;
  -- R4: Actual rejected-event retry — submit incomplete evt_co2_retry first, assert unconsumed, retry same ID complete, replay once.
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_co2_retry', 'customer.subscription.created', 101, v_uid_co2, 'cus_co2', 'sub_co2', 'active', FALSE, v_pstart, v_pend, v_pend, NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_recovery%' THEN
    RAISE EXCEPTION 'T04co2_rej failed: % %', v_err_state, v_err_msg;
  END IF;
  IF EXISTS (SELECT 1 FROM private.stripe_webhook_events WHERE event_id = 'evt_co2_retry')
     OR EXISTS (SELECT 1 FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_co2_retry') THEN
    RAISE EXCEPTION 'T04co2_uncons failed: rejected event persisted receipt';
  END IF;
  v_res := public.service_apply_stripe_webhook('evt_co2_retry', 'customer.subscription.created', 101, v_uid_co2, 'cus_co2', 'sub_co2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_co2');
  IF v_res->>'applied' IS DISTINCT FROM 'true' OR (v_res->>'state_revision')::bigint IS DISTINCT FROM (v_sub_before.state_revision + 1) THEN
    RAISE EXCEPTION 'T04co2_ok failed: %', v_res;
  END IF;
  IF private.has_active_pro(v_uid_co2) IS DISTINCT FROM TRUE THEN RAISE EXCEPTION 'T04co2_pro failed'; END IF;
  v_res := public.service_apply_stripe_webhook('evt_co2_retry', 'customer.subscription.created', 101, v_uid_co2, 'cus_co2', 'sub_co2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_co2');
  IF v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN RAISE EXCEPTION 'T04co2_dup failed: %', v_res; END IF;
  IF (SELECT state_revision FROM private.subscriptions WHERE user_id = v_uid_co2) IS DISTINCT FROM (v_sub_before.state_revision + 1) THEN
    RAISE EXCEPTION 'T04co2_rev failed: duplicate replay bumped state_revision';
  END IF;

  -- --------------------------------------------------------------------------
  -- T04_EX (R4): Existing complete subscription (t=900) same-second matrix
  -- --------------------------------------------------------------------------
  FOREACH v_check_uid IN ARRAY ARRAY[v_uid_ex_h1,v_uid_ex_h2,v_uid_ex_hn,v_uid_ex_ps1,v_uid_ex_ps2,v_uid_ex_psn,v_uid_ex_pe1,v_uid_ex_pe2,v_uid_ex_pen,v_uid_ex_ee1,v_uid_ex_ee2,v_uid_ex_een,v_uid_ex_hh,v_uid_ex_np] LOOP
    v_res := public.service_apply_stripe_webhook(
      'evt_ex_seed_' || v_check_uid::text, 'customer.subscription.created', 900, v_check_uid,
      'cus_ex_' || v_check_uid::text, 'sub_ex_' || v_check_uid::text,
      'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ex_H'
    );
    IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T04_EX seed failed for %: %', v_check_uid, v_res; END IF;
  END LOOP;

  -- 1. billing_root_hash: H then NULL, NULL then H, NULL then NULL
  PERFORM public.service_apply_stripe_webhook('evt_ex_h1a', 'customer.subscription.updated', 1000, v_uid_ex_h1, 'cus_ex_' || v_uid_ex_h1::text, 'sub_ex_' || v_uid_ex_h1::text, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ex_H');
  v_res := public.service_apply_stripe_webhook('evt_ex_h1b', 'customer.subscription.updated', 1000, v_uid_ex_h1, 'cus_ex_' || v_uid_ex_h1::text, 'sub_ex_' || v_uid_ex_h1::text, 'active', FALSE, v_pstart, v_pend, v_pend, NULL);
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04_EX_H1 failed: %', v_res; END IF;

  PERFORM public.service_apply_stripe_webhook('evt_ex_h2a', 'customer.subscription.updated', 1000, v_uid_ex_h2, 'cus_ex_' || v_uid_ex_h2::text, 'sub_ex_' || v_uid_ex_h2::text, 'active', FALSE, v_pstart, v_pend, v_pend, NULL);
  v_res := public.service_apply_stripe_webhook('evt_ex_h2b', 'customer.subscription.updated', 1000, v_uid_ex_h2, 'cus_ex_' || v_uid_ex_h2::text, 'sub_ex_' || v_uid_ex_h2::text, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ex_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04_EX_H2 failed: %', v_res; END IF;

  PERFORM public.service_apply_stripe_webhook('evt_ex_hna', 'customer.subscription.updated', 1000, v_uid_ex_hn, 'cus_ex_' || v_uid_ex_hn::text, 'sub_ex_' || v_uid_ex_hn::text, 'active', FALSE, v_pstart, v_pend, v_pend, NULL);
  v_res := public.service_apply_stripe_webhook('evt_ex_hnb', 'customer.subscription.updated', 1000, v_uid_ex_hn, 'cus_ex_' || v_uid_ex_hn::text, 'sub_ex_' || v_uid_ex_hn::text, 'active', FALSE, v_pstart, v_pend, v_pend, NULL);
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_noop' THEN RAISE EXCEPTION 'T04_EX_HN failed: %', v_res; END IF;

  -- 2. period_start: present then NULL, NULL then present, NULL then NULL
  PERFORM public.service_apply_stripe_webhook('evt_ex_ps1a', 'customer.subscription.updated', 1000, v_uid_ex_ps1, 'cus_ex_' || v_uid_ex_ps1::text, 'sub_ex_' || v_uid_ex_ps1::text, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ex_H');
  v_res := public.service_apply_stripe_webhook('evt_ex_ps1b', 'customer.subscription.updated', 1000, v_uid_ex_ps1, 'cus_ex_' || v_uid_ex_ps1::text, 'sub_ex_' || v_uid_ex_ps1::text, 'active', FALSE, NULL, v_pend, v_pend, 'hash_ex_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04_EX_PS1 failed: %', v_res; END IF;

  PERFORM public.service_apply_stripe_webhook('evt_ex_ps2a', 'customer.subscription.updated', 1000, v_uid_ex_ps2, 'cus_ex_' || v_uid_ex_ps2::text, 'sub_ex_' || v_uid_ex_ps2::text, 'active', FALSE, NULL, v_pend, v_pend, 'hash_ex_H');
  v_res := public.service_apply_stripe_webhook('evt_ex_ps2b', 'customer.subscription.updated', 1000, v_uid_ex_ps2, 'cus_ex_' || v_uid_ex_ps2::text, 'sub_ex_' || v_uid_ex_ps2::text, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ex_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04_EX_PS2 failed: %', v_res; END IF;

  PERFORM public.service_apply_stripe_webhook('evt_ex_psna', 'customer.subscription.updated', 1000, v_uid_ex_psn, 'cus_ex_' || v_uid_ex_psn::text, 'sub_ex_' || v_uid_ex_psn::text, 'active', FALSE, NULL, v_pend, v_pend, 'hash_ex_H');
  v_res := public.service_apply_stripe_webhook('evt_ex_psnb', 'customer.subscription.updated', 1000, v_uid_ex_psn, 'cus_ex_' || v_uid_ex_psn::text, 'sub_ex_' || v_uid_ex_psn::text, 'active', FALSE, NULL, v_pend, v_pend, 'hash_ex_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_noop' THEN RAISE EXCEPTION 'T04_EX_PSN failed: %', v_res; END IF;

  -- 3. period_end: present then NULL, NULL then present, NULL then NULL
  PERFORM public.service_apply_stripe_webhook('evt_ex_pe1a', 'customer.subscription.updated', 1000, v_uid_ex_pe1, 'cus_ex_' || v_uid_ex_pe1::text, 'sub_ex_' || v_uid_ex_pe1::text, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ex_H');
  v_res := public.service_apply_stripe_webhook('evt_ex_pe1b', 'customer.subscription.updated', 1000, v_uid_ex_pe1, 'cus_ex_' || v_uid_ex_pe1::text, 'sub_ex_' || v_uid_ex_pe1::text, 'active', FALSE, v_pstart, NULL, v_pend, 'hash_ex_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04_EX_PE1 failed: %', v_res; END IF;

  PERFORM public.service_apply_stripe_webhook('evt_ex_pe2a', 'customer.subscription.updated', 1000, v_uid_ex_pe2, 'cus_ex_' || v_uid_ex_pe2::text, 'sub_ex_' || v_uid_ex_pe2::text, 'active', FALSE, v_pstart, NULL, v_pend, 'hash_ex_H');
  v_res := public.service_apply_stripe_webhook('evt_ex_pe2b', 'customer.subscription.updated', 1000, v_uid_ex_pe2, 'cus_ex_' || v_uid_ex_pe2::text, 'sub_ex_' || v_uid_ex_pe2::text, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ex_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04_EX_PE2 failed: %', v_res; END IF;

  PERFORM public.service_apply_stripe_webhook('evt_ex_pena', 'customer.subscription.updated', 1000, v_uid_ex_pen, 'cus_ex_' || v_uid_ex_pen::text, 'sub_ex_' || v_uid_ex_pen::text, 'active', FALSE, v_pstart, NULL, v_pend, 'hash_ex_H');
  v_res := public.service_apply_stripe_webhook('evt_ex_penb', 'customer.subscription.updated', 1000, v_uid_ex_pen, 'cus_ex_' || v_uid_ex_pen::text, 'sub_ex_' || v_uid_ex_pen::text, 'active', FALSE, v_pstart, NULL, v_pend, 'hash_ex_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_noop' THEN RAISE EXCEPTION 'T04_EX_PEN failed: %', v_res; END IF;

  -- 4. effective_expires_at: present then NULL, NULL then present, NULL then NULL
  PERFORM public.service_apply_stripe_webhook('evt_ex_ee1a', 'customer.subscription.updated', 1000, v_uid_ex_ee1, 'cus_ex_' || v_uid_ex_ee1::text, 'sub_ex_' || v_uid_ex_ee1::text, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ex_H');
  v_res := public.service_apply_stripe_webhook('evt_ex_ee1b', 'customer.subscription.updated', 1000, v_uid_ex_ee1, 'cus_ex_' || v_uid_ex_ee1::text, 'sub_ex_' || v_uid_ex_ee1::text, 'active', FALSE, v_pstart, v_pend, NULL, 'hash_ex_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04_EX_EE1 failed: %', v_res; END IF;

  PERFORM public.service_apply_stripe_webhook('evt_ex_ee2a', 'customer.subscription.updated', 1000, v_uid_ex_ee2, 'cus_ex_' || v_uid_ex_ee2::text, 'sub_ex_' || v_uid_ex_ee2::text, 'active', FALSE, v_pstart, v_pend, NULL, 'hash_ex_H');
  v_res := public.service_apply_stripe_webhook('evt_ex_ee2b', 'customer.subscription.updated', 1000, v_uid_ex_ee2, 'cus_ex_' || v_uid_ex_ee2::text, 'sub_ex_' || v_uid_ex_ee2::text, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ex_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04_EX_EE2 failed: %', v_res; END IF;

  PERFORM public.service_apply_stripe_webhook('evt_ex_eena', 'customer.subscription.updated', 1000, v_uid_ex_een, 'cus_ex_' || v_uid_ex_een::text, 'sub_ex_' || v_uid_ex_een::text, 'active', FALSE, v_pstart, v_pend, NULL, 'hash_ex_H');
  v_res := public.service_apply_stripe_webhook('evt_ex_eenb', 'customer.subscription.updated', 1000, v_uid_ex_een, 'cus_ex_' || v_uid_ex_een::text, 'sub_ex_' || v_uid_ex_een::text, 'active', FALSE, v_pstart, v_pend, NULL, 'hash_ex_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_noop' THEN RAISE EXCEPTION 'T04_EX_EEN failed: %', v_res; END IF;

  -- Assert ALL 8 mixed existing-sub orders are expired, NULL synced_at, needs_reconciliation=TRUE, rev=3, has_active_pro=FALSE.
  FOREACH v_check_uid IN ARRAY ARRAY[v_uid_ex_h1,v_uid_ex_h2,v_uid_ex_ps1,v_uid_ex_ps2,v_uid_ex_pe1,v_uid_ex_pe2,v_uid_ex_ee1,v_uid_ex_ee2] LOOP
    SELECT * INTO v_sub_a FROM private.subscriptions WHERE user_id = v_check_uid;
    IF v_sub_a.status IS DISTINCT FROM 'expired'
       OR v_sub_a.synced_at IS NOT NULL
       OR v_sub_a.needs_reconciliation IS DISTINCT FROM TRUE
       OR v_sub_a.state_revision IS DISTINCT FROM 3
       OR private.has_active_pro(v_check_uid) IS DISTINCT FROM FALSE THEN
      RAISE EXCEPTION 'T04_EX_MIXED failed for %: %', v_check_uid, pg_catalog.to_jsonb(v_sub_a);
    END IF;
  END LOOP;

  -- Assert ALL 4 equal-partial accounts stay active, needs_reconciliation=FALSE, rev=2, has_active_pro=TRUE, inherited values retained.
  FOREACH v_check_uid IN ARRAY ARRAY[v_uid_ex_hn,v_uid_ex_psn,v_uid_ex_pen,v_uid_ex_een] LOOP
    SELECT * INTO v_sub_a FROM private.subscriptions WHERE user_id = v_check_uid;
    IF v_sub_a.status IS DISTINCT FROM 'active'
       OR v_sub_a.needs_reconciliation IS DISTINCT FROM FALSE
       OR v_sub_a.state_revision IS DISTINCT FROM 2
       OR v_sub_a.billing_root_hash IS DISTINCT FROM 'hash_ex_H'
       OR v_sub_a.period_start IS DISTINCT FROM v_pstart
       OR v_sub_a.period_end IS DISTINCT FROM v_pend
       OR v_sub_a.effective_expires_at IS DISTINCT FROM v_pend
       OR private.has_active_pro(v_check_uid) IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'T04_EX_PARTIAL failed for %: %', v_check_uid, pg_catalog.to_jsonb(v_sub_a);
    END IF;
  END LOOP;

  -- 5. Identical complete payloads (H then H) + duplicate event-ID replay
  PERFORM public.service_apply_stripe_webhook('evt_ex_hha', 'customer.subscription.updated', 1000, v_uid_ex_hh, 'cus_ex_' || v_uid_ex_hh::text, 'sub_ex_' || v_uid_ex_hh::text, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ex_H');
  v_res := public.service_apply_stripe_webhook('evt_ex_hhb', 'customer.subscription.updated', 1000, v_uid_ex_hh, 'cus_ex_' || v_uid_ex_hh::text, 'sub_ex_' || v_uid_ex_hh::text, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ex_H');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_noop' THEN RAISE EXCEPTION 'T04_EX_HH failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_ex_hha', 'customer.subscription.updated', 1000, v_uid_ex_hh, 'cus_ex_' || v_uid_ex_hh::text, 'sub_ex_' || v_uid_ex_hh::text, 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_ex_H');
  IF v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN RAISE EXCEPTION 'T04_EX_DUP failed: %', v_res; END IF;

  -- 6. Genuinely newer partial update (t=1001) retains legitimate t=900 fields.
  v_res := public.service_apply_stripe_webhook('evt_ex_np_new', 'customer.subscription.updated', 1001, v_uid_ex_np, 'cus_ex_' || v_uid_ex_np::text, 'sub_ex_' || v_uid_ex_np::text, 'active', TRUE, NULL, NULL, NULL, NULL);
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T04_EX_NP failed: %', v_res; END IF;
  SELECT * INTO v_sub_a FROM private.subscriptions WHERE user_id = v_uid_ex_np;
  IF v_sub_a.billing_root_hash IS DISTINCT FROM 'hash_ex_H' OR v_sub_a.period_start IS DISTINCT FROM v_pstart OR v_sub_a.cancel_at_period_end IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'T04_EX_NP2 failed: legitimate partial update lost prior fields: %', pg_catalog.to_jsonb(v_sub_a);
  END IF;

  -- --------------------------------------------------------------------------
  -- T05: Stale provider evidence + legacy upsert bypass prevention
  -- --------------------------------------------------------------------------
  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_cas, 'cus_08_cas', 'sub_08_cas', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_cas', 1, 50, FALSE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '40001' OR v_err_msg NOT LIKE 'subscription_ordering_stale_revision%' THEN RAISE EXCEPTION 'T05a failed: % %', v_err_state, v_err_msg; END IF;

  v_res := public.service_reconcile_subscription(v_uid_cas, 'cus_08_cas', 'sub_08_cas', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_cas', 0, 50, FALSE, 'reconcile', v_now);
  IF v_res->>'applied' IS DISTINCT FROM 'true' OR (v_res->>'state_revision')::bigint IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'T05b failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_cas_2', 'customer.subscription.deleted', 60, v_uid_cas, 'cus_08_cas', 'sub_08_cas', 'expired', FALSE, v_pstart, v_now, v_now, 'hash_08_cas');
  IF v_res->>'applied' IS DISTINCT FROM 'true' OR (v_res->>'state_revision')::bigint IS DISTINCT FROM 2 THEN RAISE EXCEPTION 'T05c failed: %', v_res; END IF;

  -- R3 restored R1 T05d: stale expected_revision = 1 after concurrent webhook -> 40001 stale_revision.
  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_cas, 'cus_08_cas', 'sub_08_cas', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_cas', 1, 55, FALSE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '40001' OR v_err_msg NOT LIKE 'subscription_ordering_stale_revision%' THEN RAISE EXCEPTION 'T05d failed: % %', v_err_state, v_err_msg; END IF;

  SELECT * INTO v_sub_before FROM private.subscriptions WHERE user_id = v_uid_cas;
  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_cas, 'cus_08_cas', 'sub_08_cas', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_cas', v_sub_before.state_revision, 55, FALSE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '40001' OR v_err_msg NOT LIKE 'subscription_ordering_stale_evidence%' THEN RAISE EXCEPTION 'T05d2 failed: % %', v_err_state, v_err_msg; END IF;

  -- R3 restored R1 T05d4: zero evidence watermark 0 against stored 60 -> 40001 stale_evidence + unchanged row.
  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_cas, 'cus_08_cas', 'sub_08_cas', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_cas', v_sub_before.state_revision, 0, FALSE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '40001' OR v_err_msg NOT LIKE 'subscription_ordering_stale_evidence%' THEN RAISE EXCEPTION 'T05d4 failed: % %', v_err_state, v_err_msg; END IF;
  IF (SELECT pg_catalog.to_jsonb(s) FROM private.subscriptions s WHERE user_id = v_uid_cas) IS DISTINCT FROM pg_catalog.to_jsonb(v_sub_before) THEN RAISE EXCEPTION 'T05d4b failed'; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_cas, 'cus_08_cas', 'sub_08_cas', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_cas', v_sub_before.state_revision, -1, FALSE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '22023' OR v_err_msg NOT LIKE 'subscription_ordering_invalid_watermark%' THEN RAISE EXCEPTION 'T05d3 failed: % %', v_err_state, v_err_msg; END IF;

  v_res := public.service_reconcile_subscription(v_uid_cas, 'cus_08_cas', 'sub_08_cas', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_cas', v_sub_before.state_revision, NULL, FALSE, 'reconcile', v_now);
  IF v_res->>'applied' IS DISTINCT FROM 'true' OR (v_res->>'state_revision')::bigint IS DISTINCT FROM 3 THEN RAISE EXCEPTION 'T05d5 failed: %', v_res; END IF;

  PERFORM public.service_upsert_subscription(v_uid_leg, 'cus_08_leg', NULL, 'expired', FALSE, NULL, NULL, NULL, NULL, NULL, NULL);
  IF (SELECT synced_at FROM private.subscriptions WHERE user_id = v_uid_leg) IS NOT NULL THEN RAISE EXCEPTION 'T05f0 failed'; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_leg_1', 'customer.subscription.created', 50, v_uid_leg, 'cus_08_leg', 'sub_08_leg1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_leg1');
  SELECT * INTO v_sub_before FROM private.subscriptions WHERE user_id = v_uid_leg;
  PERFORM public.service_upsert_subscription(v_uid_leg, 'cus_08_leg', 'sub_08_leg1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_leg1', 50, v_sub_before.synced_at);
  IF (SELECT state_revision FROM private.subscriptions WHERE user_id = v_uid_leg) IS DISTINCT FROM v_sub_before.state_revision THEN RAISE EXCEPTION 'T05f1 failed'; END IF;

  -- R3 restored R1 T05g, T05h1, T05h4: unversioned, equal-time, and ambiguous-state legacy overwrites -> 40001.
  v_caught := FALSE;
  BEGIN PERFORM public.service_upsert_subscription(v_uid_leg, 'cus_08_leg', 'sub_08_leg1', 'expired', FALSE, v_pstart, v_now, v_now, 'hash_08_leg1', NULL, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '40001' OR v_err_msg NOT LIKE 'subscription_ordering_revision_required%' THEN RAISE EXCEPTION 'T05g failed: % %', v_err_state, v_err_msg; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_upsert_subscription(v_uid_leg, 'cus_08_leg', 'sub_08_leg1', 'expired', FALSE, v_pstart, v_now, v_now, 'hash_08_leg1', 50, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '40001' OR v_err_msg NOT LIKE 'subscription_ordering_revision_required%' THEN RAISE EXCEPTION 'T05h1 failed: % %', v_err_state, v_err_msg; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_upsert_subscription(v_uid_s3, 'cus_08_s3', 'sub_08_s3', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_s3_a', 1000, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '40001' OR v_err_msg NOT LIKE 'subscription_ordering_revision_required%' THEN RAISE EXCEPTION 'T05h4 failed: % %', v_err_state, v_err_msg; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_upsert_subscription(v_uid_leg, 'cus_08_leg', 'sub_08_leg1', 'expired', FALSE, v_pstart, v_now, v_now, 'hash_08_leg1', 999, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '40001' OR v_err_msg NOT LIKE 'subscription_ordering_revision_required%' THEN RAISE EXCEPTION 'T05h2 failed: % %', v_err_state, v_err_msg; END IF;

  PERFORM public.service_reconcile_subscription(v_uid_leg0, 'cus_08_leg0', 'sub_08_leg0', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_leg0', 0, NULL, FALSE, 'reconcile', v_now);
  v_caught := FALSE;
  BEGIN PERFORM public.service_upsert_subscription(v_uid_leg0, 'cus_08_leg0', 'sub_08_leg0', 'expired', FALSE, v_pstart, v_now, v_now, 'hash_08_leg0', NULL, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '40001' OR v_err_msg NOT LIKE 'subscription_ordering_revision_required%' THEN RAISE EXCEPTION 'T05h3 failed: % %', v_err_state, v_err_msg; END IF;

  DELETE FROM auth.users WHERE id = v_uid_del;
  v_caught := FALSE;
  BEGIN PERFORM public.service_reconcile_subscription(v_uid_del, 'cus_08_del', 'sub_08_del', 'active', FALSE, v_pstart, v_pend, v_pend, 'h', 0, 10, FALSE, 'reconcile', v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23503' OR v_err_msg NOT LIKE 'subscription_ownership_deleted_account%' THEN RAISE EXCEPTION 'T05i failed: % %', v_err_state, v_err_msg; END IF;

  -- --------------------------------------------------------------------------
  -- T06: Customer-only control + immutability + unique index
  -- --------------------------------------------------------------------------
  -- R3 restored R1 T06b/T06c: customer-only refund controls on ordinary row (live refund attribution remains deferred).
  v_res := public.service_apply_stripe_webhook('evt_08_cus_1', 'customer.subscription.created', 200, v_uid_cus, 'cus_08_cus', 'sub_08_cus', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_cus');
  v_res := public.service_apply_stripe_webhook('evt_08_cus_stale', 'charge.refunded', 150, v_uid_cus, 'cus_08_cus', NULL, 'expired', FALSE, NULL, NULL, v_now, NULL);
  IF v_res->>'reason' IS DISTINCT FROM 'stale_event' THEN RAISE EXCEPTION 'T06a failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_cus_ss', 'charge.refunded', 200, v_uid_cus, 'cus_08_cus', NULL, 'expired', FALSE, NULL, NULL, v_now, NULL);
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T06b failed: %', v_res; END IF;
  -- Newer unattributed refund on a DISPUTED subscription-bearing row MUST remain blocked (23514).
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_08_cus_new_disp', 'charge.refunded', 210, v_uid_cus, 'cus_08_cus', NULL, 'expired', FALSE, NULL, NULL, v_now, NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_recovery%' THEN RAISE EXCEPTION 'T06b2 failed: % %', v_err_state, v_err_msg; END IF;
  -- Ordinary non-disputed row control (v_uid_cr) documents deferred refund attribution.
  PERFORM public.service_apply_stripe_webhook('evt_08_cr_1', 'customer.subscription.created', 200, v_uid_cr, 'cus_08_cr', 'sub_08_cr', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_08_cr');
  v_res := public.service_apply_stripe_webhook('evt_08_cr_new', 'charge.refunded', 210, v_uid_cr, 'cus_08_cr', NULL, 'expired', FALSE, NULL, NULL, v_now, NULL);
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T06c failed: %', v_res; END IF;

  v_caught := FALSE;
  BEGIN UPDATE private.subscription_lifecycle_state SET lifecycle_status = 'current' WHERE stripe_subscription_id = 'sub_08_old';
  EXCEPTION WHEN check_violation THEN v_caught := TRUE; END;
  IF NOT v_caught THEN RAISE EXCEPTION 'T06e failed'; END IF;

  v_caught := FALSE;
  BEGIN INSERT INTO private.subscription_lifecycle_state (stripe_subscription_id, user_id, account_id_snapshot, lifecycle_status) VALUES ('sub_08_dup_curr', v_uid_cus, v_uid_cus, 'current');
  EXCEPTION WHEN unique_violation THEN v_caught := TRUE; END;
  IF NOT v_caught THEN RAISE EXCEPTION 'T06f failed'; END IF;
END;
$$;

-- R5 Package A (T04_R5_SNAP_NULL_*): Strict typed fallback when last_event_payload_snapshot IS NULL
-- (post-rollback/reapplied or reconciled rows where original unmerged event evidence is unavailable).
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES
  ('00000000-0000-4000-8000-000000000051', 'ord-08-sn1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000052', 'ord-08-sn2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000053', 'ord-08-sn3@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000054', 'ord-08-sn4@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');

DO $$
DECLARE
  v_sn1 uuid := '00000000-0000-4000-8000-000000000051'::uuid;
  v_sn2 uuid := '00000000-0000-4000-8000-000000000052'::uuid;
  v_sn3 uuid := '00000000-0000-4000-8000-000000000053'::uuid;
  v_sn4 uuid := '00000000-0000-4000-8000-000000000054'::uuid;
  v_pstart timestamptz := '2035-01-15T10:00:00+00:00'::timestamptz;
  v_pend timestamptz := '2035-02-15T10:00:00+00:00'::timestamptz;
  v_res jsonb;
  v_sub private.subscriptions%ROWTYPE;
  v_caught boolean := FALSE;
  v_err_state text := '';
  v_err_msg text := '';
BEGIN
  -- T04_R5_SNAP_NULL_1: NULL snapshot + conflicting expired @ same t=20 -> fail-closed conflict + dup replay.
  PERFORM public.service_reconcile_subscription(v_sn1, 'cus_08_sn1', 'sub_08_sn1', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_sn_act', 0, 20, FALSE, 'reconcile', pg_catalog.now());
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_sn1;
  IF v_sub.last_event_payload_snapshot IS NOT NULL THEN
    RAISE EXCEPTION 'T04_R5_SNAP_NULL_1 setup failed: expected NULL snapshot after reconcile';
  END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_sn1_exp', 'customer.subscription.deleted', 20, v_sn1, 'cus_08_sn1', 'sub_08_sn1', 'expired', FALSE, v_pstart, v_pend, v_pend, 'hash_sn_act');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04_R5_SNAP_NULL_1 failed: %', v_res; END IF;
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_sn1;
  IF v_sub.status IS DISTINCT FROM 'expired' OR v_sub.synced_at IS NOT NULL OR v_sub.needs_reconciliation IS DISTINCT FROM TRUE OR v_sub.state_revision IS DISTINCT FROM 2 OR private.has_active_pro(v_sn1) THEN
    RAISE EXCEPTION 'T04_R5_SNAP_NULL_1 state failed: %', pg_catalog.to_jsonb(v_sub);
  END IF;
  IF (SELECT count(*) FROM private.stripe_webhook_events WHERE event_id = 'evt_08_sn1_exp') <> 1
     OR (SELECT count(*) FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_08_sn1_exp') <> 1 THEN
    RAISE EXCEPTION 'T04_R5_SNAP_NULL_1 receipt missing';
  END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_sn1_exp', 'customer.subscription.deleted', 20, v_sn1, 'cus_08_sn1', 'sub_08_sn1', 'expired', FALSE, v_pstart, v_pend, v_pend, 'hash_sn_act');
  IF v_res->>'reason' IS DISTINCT FROM 'duplicate_event' OR (SELECT state_revision FROM private.subscriptions WHERE user_id = v_sn1) IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'T04_R5_SNAP_NULL_1 dup failed: %', v_res;
  END IF;

  -- T04_R5_SNAP_NULL_2: NULL snapshot + exact matching active @ same t=20 -> safe noop + dup replay.
  PERFORM public.service_reconcile_subscription(v_sn2, 'cus_08_sn2', 'sub_08_sn2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_sn_act', 0, 20, FALSE, 'reconcile', pg_catalog.now());
  v_res := public.service_apply_stripe_webhook('evt_08_sn2_act', 'customer.subscription.updated', 20, v_sn2, 'cus_08_sn2', 'sub_08_sn2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_sn_act');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_noop' THEN RAISE EXCEPTION 'T04_R5_SNAP_NULL_2 failed: %', v_res; END IF;
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_sn2;
  IF v_sub.status IS DISTINCT FROM 'active' OR v_sub.synced_at IS NULL OR v_sub.needs_reconciliation IS DISTINCT FROM FALSE OR v_sub.state_revision IS DISTINCT FROM 1 OR NOT private.has_active_pro(v_sn2) THEN
    RAISE EXCEPTION 'T04_R5_SNAP_NULL_2 state failed: %', pg_catalog.to_jsonb(v_sub);
  END IF;
  IF (SELECT count(*) FROM private.stripe_webhook_events WHERE event_id = 'evt_08_sn2_act') <> 1
     OR (SELECT count(*) FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_08_sn2_act') <> 1 THEN
    RAISE EXCEPTION 'T04_R5_SNAP_NULL_2 receipt missing';
  END IF;
  v_res := public.service_apply_stripe_webhook('evt_08_sn2_act', 'customer.subscription.updated', 20, v_sn2, 'cus_08_sn2', 'sub_08_sn2', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_sn_act');
  IF v_res->>'reason' IS DISTINCT FROM 'duplicate_event' OR (SELECT state_revision FROM private.subscriptions WHERE user_id = v_sn2) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'T04_R5_SNAP_NULL_2 dup failed: %', v_res;
  END IF;

  -- T04_R5_SNAP_NULL_3: NULL snapshot + partial same-second payload (billing_root_hash=NULL) -> fail-closed conflict.
  PERFORM public.service_reconcile_subscription(v_sn3, 'cus_08_sn3', 'sub_08_sn3', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_sn_act', 0, 20, FALSE, 'reconcile', pg_catalog.now());
  v_res := public.service_apply_stripe_webhook('evt_08_sn3_part', 'customer.subscription.updated', 20, v_sn3, 'cus_08_sn3', 'sub_08_sn3', 'active', FALSE, v_pstart, v_pend, v_pend, NULL);
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' THEN RAISE EXCEPTION 'T04_R5_SNAP_NULL_3 failed: %', v_res; END IF;
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_sn3;
  IF v_sub.status IS DISTINCT FROM 'expired' OR v_sub.needs_reconciliation IS DISTINCT FROM TRUE OR v_sub.state_revision IS DISTINCT FROM 2 OR private.has_active_pro(v_sn3) THEN
    RAISE EXCEPTION 'T04_R5_SNAP_NULL_3 state failed: %', pg_catalog.to_jsonb(v_sub);
  END IF;

  -- T04_R5_SNAP_NULL_4: Existing unresolved reconciliation with NULL snapshot stays fail-closed on incomplete recovery, recovers cleanly on complete reconcile.
  PERFORM public.service_apply_stripe_webhook('evt_08_sn4_a', 'customer.subscription.updated', 20, v_sn4, 'cus_08_sn4', 'sub_08_sn4', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_sn4');
  PERFORM public.service_apply_stripe_webhook('evt_08_sn4_b', 'customer.subscription.deleted', 20, v_sn4, 'cus_08_sn4', 'sub_08_sn4', 'expired', FALSE, v_pstart, v_pend, v_pend, 'hash_sn4');
  -- Simulate post-rollback cleared snapshot while needs_reconciliation remains TRUE.
  UPDATE private.subscriptions SET last_event_payload_snapshot = NULL WHERE user_id = v_sn4;
  v_caught := FALSE; v_err_state := ''; v_err_msg := '';
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_08_sn4_inc', 'customer.subscription.updated', 25, v_sn4, 'cus_08_sn4', 'sub_08_sn4', 'active', FALSE, v_pstart, v_pend, v_pend, NULL);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
    v_caught := TRUE;
  END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ordering_incomplete_recovery%' THEN
    RAISE EXCEPTION 'T04_R5_SNAP_NULL_4 incomplete recovery failed: % %', v_err_state, v_err_msg;
  END IF;
  IF private.has_active_pro(v_sn4) THEN RAISE EXCEPTION 'T04_R5_SNAP_NULL_4 leaked Pro'; END IF;
  v_res := public.service_reconcile_subscription(v_sn4, 'cus_08_sn4', 'sub_08_sn4', 'active', FALSE, v_pstart, v_pend, v_pend, 'hash_sn4', 2, 30, FALSE, 'reconcile', pg_catalog.now());
  IF v_res->>'applied' IS DISTINCT FROM 'true' OR NOT private.has_active_pro(v_sn4) OR (SELECT state_revision FROM private.subscriptions WHERE user_id = v_sn4) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'T04_R5_SNAP_NULL_4 recovery failed: %', v_res;
  END IF;
END;
$$;

-- R5 Package B (T04_TZ_*): Session-TimeZone-independent UTC microsecond snapshot equivalence.
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES
  ('00000000-0000-4000-8000-000000000061', 'ord-08-tz01@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000062', 'ord-08-tz02@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000063', 'ord-08-tz03@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000064', 'ord-08-tz04@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000065', 'ord-08-tz05a@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000066', 'ord-08-tz05b@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000067', 'ord-08-tz05c@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000068', 'ord-08-tz06a@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000069', 'ord-08-tz06b@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000070', 'ord-08-tz07@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-000000000071', 'ord-08-tz08@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');

DO $$
DECLARE
  v_tz01 uuid := '00000000-0000-4000-8000-000000000061'::uuid;
  v_tz02 uuid := '00000000-0000-4000-8000-000000000062'::uuid;
  v_tz03 uuid := '00000000-0000-4000-8000-000000000063'::uuid;
  v_tz04 uuid := '00000000-0000-4000-8000-000000000064'::uuid;
  v_tz05a uuid := '00000000-0000-4000-8000-000000000065'::uuid;
  v_tz05b uuid := '00000000-0000-4000-8000-000000000066'::uuid;
  v_tz05c uuid := '00000000-0000-4000-8000-000000000067'::uuid;
  v_tz06a uuid := '00000000-0000-4000-8000-000000000068'::uuid;
  v_tz06b uuid := '00000000-0000-4000-8000-000000000069'::uuid;
  v_tz07 uuid := '00000000-0000-4000-8000-000000000070'::uuid;
  v_tz08 uuid := '00000000-0000-4000-8000-000000000071'::uuid;
  v_res jsonb;
  v_sub private.subscriptions%ROWTYPE;
BEGIN
  -- T04_TZ_01: UTC followed by America/New_York -> same_second_noop, rev=1, active, receipts + dup replay.
  SET LOCAL TIME ZONE 'UTC';
  PERFORM public.service_apply_stripe_webhook('evt_tz_01_a', 'customer.subscription.updated', 500, v_tz01, 'cus_tz_01', 'sub_tz_01', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_tz_01');
  SET LOCAL TIME ZONE 'America/New_York';
  v_res := public.service_apply_stripe_webhook('evt_tz_01_b', 'customer.subscription.updated', 500, v_tz01, 'cus_tz_01', 'sub_tz_01', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_tz_01');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_noop' THEN RAISE EXCEPTION 'T04_TZ_01 failed: %', v_res; END IF;
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_tz01;
  IF v_sub.status IS DISTINCT FROM 'active' OR v_sub.state_revision IS DISTINCT FROM 1 OR v_sub.needs_reconciliation IS DISTINCT FROM FALSE OR NOT private.has_active_pro(v_tz01) THEN
    RAISE EXCEPTION 'T04_TZ_01 state failed: %', pg_catalog.to_jsonb(v_sub);
  END IF;
  IF (SELECT count(*) FROM private.stripe_webhook_events WHERE event_id IN ('evt_tz_01_a','evt_tz_01_b')) <> 2
     OR (SELECT count(*) FROM private.stripe_webhook_event_identities WHERE event_id IN ('evt_tz_01_a','evt_tz_01_b')) <> 2 THEN
    RAISE EXCEPTION 'T04_TZ_01 receipt count mismatch';
  END IF;
  v_res := public.service_apply_stripe_webhook('evt_tz_01_b', 'customer.subscription.updated', 500, v_tz01, 'cus_tz_01', 'sub_tz_01', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_tz_01');
  IF v_res->>'reason' IS DISTINCT FROM 'duplicate_event' OR (SELECT state_revision FROM private.subscriptions WHERE user_id = v_tz01) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'T04_TZ_01 dup failed: %', v_res;
  END IF;

  -- T04_TZ_02: America/New_York followed by UTC -> same_second_noop, rev=1, active.
  SET LOCAL TIME ZONE 'America/New_York';
  PERFORM public.service_apply_stripe_webhook('evt_tz_02_a', 'customer.subscription.updated', 500, v_tz02, 'cus_tz_02', 'sub_tz_02', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_tz_02');
  SET LOCAL TIME ZONE 'UTC';
  v_res := public.service_apply_stripe_webhook('evt_tz_02_b', 'customer.subscription.updated', 500, v_tz02, 'cus_tz_02', 'sub_tz_02', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_tz_02');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_noop' OR (SELECT state_revision FROM private.subscriptions WHERE user_id = v_tz02) IS DISTINCT FROM 1 OR NOT private.has_active_pro(v_tz02) THEN
    RAISE EXCEPTION 'T04_TZ_02 failed: %', v_res;
  END IF;

  -- T04_TZ_03: Different seasonal UTC offsets (winter -05:00 & summer -04:00 vs Asia/Kolkata +05:30).
  SET LOCAL TIME ZONE 'America/New_York';
  PERFORM public.service_apply_stripe_webhook('evt_tz_03_a', 'customer.subscription.updated', 500, v_tz03, 'cus_tz_03', 'sub_tz_03', 'active', FALSE, '2035-01-15T05:00:00-05:00'::timestamptz, '2035-07-15T06:00:00-04:00'::timestamptz, '2035-07-15T06:00:00-04:00'::timestamptz, 'hash_tz_03');
  SET LOCAL TIME ZONE 'Asia/Kolkata';
  v_res := public.service_apply_stripe_webhook('evt_tz_03_b', 'customer.subscription.updated', 500, v_tz03, 'cus_tz_03', 'sub_tz_03', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-07-15T10:00:00+00:00'::timestamptz, '2035-07-15T10:00:00+00:00'::timestamptz, 'hash_tz_03');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_noop' OR (SELECT state_revision FROM private.subscriptions WHERE user_id = v_tz03) IS DISTINCT FROM 1 OR NOT private.has_active_pro(v_tz03) THEN
    RAISE EXCEPTION 'T04_TZ_03 failed: %', v_res;
  END IF;

  -- T04_TZ_04: Equivalent fractional-second timestamps across TimeZones.
  SET LOCAL TIME ZONE 'UTC';
  PERFORM public.service_apply_stripe_webhook('evt_tz_04_a', 'customer.subscription.updated', 500, v_tz04, 'cus_tz_04', 'sub_tz_04', 'active', FALSE, '2035-01-15T10:00:00.5+00:00'::timestamptz, '2035-02-15T10:00:00.250+00:00'::timestamptz, '2035-02-15T10:00:00.125+00:00'::timestamptz, 'hash_tz_04');
  SET LOCAL TIME ZONE 'America/New_York';
  v_res := public.service_apply_stripe_webhook('evt_tz_04_b', 'customer.subscription.updated', 500, v_tz04, 'cus_tz_04', 'sub_tz_04', 'active', FALSE, '2035-01-15T05:00:00.500000-05:00'::timestamptz, '2035-02-15T05:00:00.250000-05:00'::timestamptz, '2035-02-15T05:00:00.125000-05:00'::timestamptz, 'hash_tz_04');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_noop' OR (SELECT state_revision FROM private.subscriptions WHERE user_id = v_tz04) IS DISTINCT FROM 1 OR NOT private.has_active_pro(v_tz04) THEN
    RAISE EXCEPTION 'T04_TZ_04 failed: %', v_res;
  END IF;

  -- T04_TZ_05a/b/c: Genuine 1-microsecond difference on EACH timestamp field must conflict.
  SET LOCAL TIME ZONE 'UTC';
  PERFORM public.service_apply_stripe_webhook('evt_tz_05a_1', 'customer.subscription.updated', 500, v_tz05a, 'cus_tz_05a', 'sub_tz_05a', 'active', FALSE, '2035-01-15T10:00:00.000000+00:00'::timestamptz, '2035-02-15T10:00:00.000000+00:00'::timestamptz, '2035-02-15T10:00:00.000000+00:00'::timestamptz, 'hash_tz_05');
  SET LOCAL TIME ZONE 'America/New_York';
  v_res := public.service_apply_stripe_webhook('evt_tz_05a_2', 'customer.subscription.updated', 500, v_tz05a, 'cus_tz_05a', 'sub_tz_05a', 'active', FALSE, '2035-01-15T10:00:00.000001+00:00'::timestamptz, '2035-02-15T10:00:00.000000+00:00'::timestamptz, '2035-02-15T10:00:00.000000+00:00'::timestamptz, 'hash_tz_05');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' OR private.has_active_pro(v_tz05a) THEN RAISE EXCEPTION 'T04_TZ_05a failed: %', v_res; END IF;

  SET LOCAL TIME ZONE 'UTC';
  PERFORM public.service_apply_stripe_webhook('evt_tz_05b_1', 'customer.subscription.updated', 500, v_tz05b, 'cus_tz_05b', 'sub_tz_05b', 'active', FALSE, '2035-01-15T10:00:00.000000+00:00'::timestamptz, '2035-02-15T10:00:00.000000+00:00'::timestamptz, '2035-02-15T10:00:00.000000+00:00'::timestamptz, 'hash_tz_05');
  SET LOCAL TIME ZONE 'America/New_York';
  v_res := public.service_apply_stripe_webhook('evt_tz_05b_2', 'customer.subscription.updated', 500, v_tz05b, 'cus_tz_05b', 'sub_tz_05b', 'active', FALSE, '2035-01-15T10:00:00.000000+00:00'::timestamptz, '2035-02-15T10:00:00.000001+00:00'::timestamptz, '2035-02-15T10:00:00.000000+00:00'::timestamptz, 'hash_tz_05');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' OR private.has_active_pro(v_tz05b) THEN RAISE EXCEPTION 'T04_TZ_05b failed: %', v_res; END IF;

  SET LOCAL TIME ZONE 'UTC';
  PERFORM public.service_apply_stripe_webhook('evt_tz_05c_1', 'customer.subscription.updated', 500, v_tz05c, 'cus_tz_05c', 'sub_tz_05c', 'active', FALSE, '2035-01-15T10:00:00.000000+00:00'::timestamptz, '2035-02-15T10:00:00.000000+00:00'::timestamptz, '2035-02-15T10:00:00.000000+00:00'::timestamptz, 'hash_tz_05');
  SET LOCAL TIME ZONE 'America/New_York';
  v_res := public.service_apply_stripe_webhook('evt_tz_05c_2', 'customer.subscription.updated', 500, v_tz05c, 'cus_tz_05c', 'sub_tz_05c', 'active', FALSE, '2035-01-15T10:00:00.000000+00:00'::timestamptz, '2035-02-15T10:00:00.000000+00:00'::timestamptz, '2035-02-15T10:00:00.000001+00:00'::timestamptz, 'hash_tz_05');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' OR private.has_active_pro(v_tz05c) THEN RAISE EXCEPTION 'T04_TZ_05c failed: %', v_res; END IF;

  -- T04_TZ_06a/b: NULL vs populated timestamps across TimeZones in BOTH orders -> conflict.
  SET LOCAL TIME ZONE 'UTC';
  PERFORM public.service_apply_stripe_webhook('evt_tz_06a_1', 'customer.subscription.updated', 500, v_tz06a, 'cus_tz_06a', 'sub_tz_06a', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_tz_06');
  SET LOCAL TIME ZONE 'America/New_York';
  v_res := public.service_apply_stripe_webhook('evt_tz_06a_2', 'customer.subscription.updated', 500, v_tz06a, 'cus_tz_06a', 'sub_tz_06a', 'active', FALSE, NULL, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_tz_06');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' OR private.has_active_pro(v_tz06a) THEN RAISE EXCEPTION 'T04_TZ_06a failed: %', v_res; END IF;

  SET LOCAL TIME ZONE 'America/New_York';
  PERFORM public.service_apply_stripe_webhook('evt_tz_06b_1', 'customer.subscription.updated', 500, v_tz06b, 'cus_tz_06b', 'sub_tz_06b', 'active', FALSE, NULL, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_tz_06');
  SET LOCAL TIME ZONE 'UTC';
  v_res := public.service_apply_stripe_webhook('evt_tz_06b_2', 'customer.subscription.updated', 500, v_tz06b, 'cus_tz_06b', 'sub_tz_06b', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_tz_06');
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_reconciliation_required' OR private.has_active_pro(v_tz06b) THEN RAISE EXCEPTION 'T04_TZ_06b failed: %', v_res; END IF;

  -- T04_TZ_07: Identical partial payloads (NULL timestamps) across UTC and America/New_York preserve t=900 inherited dates.
  SET LOCAL TIME ZONE 'UTC';
  PERFORM public.service_apply_stripe_webhook('evt_tz_07_900', 'customer.subscription.updated', 900, v_tz07, 'cus_tz_07', 'sub_tz_07', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_tz_07');
  PERFORM public.service_apply_stripe_webhook('evt_tz_07_a', 'customer.subscription.updated', 1000, v_tz07, 'cus_tz_07', 'sub_tz_07', 'active', FALSE, NULL, NULL, NULL, 'hash_tz_07_p');
  SET LOCAL TIME ZONE 'America/New_York';
  v_res := public.service_apply_stripe_webhook('evt_tz_07_b', 'customer.subscription.updated', 1000, v_tz07, 'cus_tz_07', 'sub_tz_07', 'active', FALSE, NULL, NULL, NULL, 'hash_tz_07_p');
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_tz07;
  IF v_res->>'reason' IS DISTINCT FROM 'same_second_noop' OR v_sub.state_revision IS DISTINCT FROM 2 OR v_sub.period_start IS DISTINCT FROM '2035-01-15T10:00:00+00:00'::timestamptz OR NOT private.has_active_pro(v_tz07) THEN
    RAISE EXCEPTION 'T04_TZ_07 failed: % %', v_res, pg_catalog.to_jsonb(v_sub);
  END IF;

  -- T04_TZ_08: Caller TimeZone setting is preserved verbatim across webhook calls.
  SET LOCAL TIME ZONE 'America/New_York';
  PERFORM public.service_apply_stripe_webhook('evt_tz_08_a', 'customer.subscription.updated', 500, v_tz08, 'cus_tz_08', 'sub_tz_08', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_tz_08');
  IF pg_catalog.current_setting('TimeZone') IS DISTINCT FROM 'America/New_York' THEN
    RAISE EXCEPTION 'T04_TZ_08a failed: TimeZone mutated to %', pg_catalog.current_setting('TimeZone');
  END IF;
  SET LOCAL TIME ZONE 'Asia/Tokyo';
  PERFORM public.service_apply_stripe_webhook('evt_tz_08_b', 'customer.subscription.updated', 500, v_tz08, 'cus_tz_08', 'sub_tz_08', 'active', FALSE, '2035-01-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, '2035-02-15T10:00:00+00:00'::timestamptz, 'hash_tz_08');
  IF pg_catalog.current_setting('TimeZone') IS DISTINCT FROM 'Asia/Tokyo' THEN
    RAISE EXCEPTION 'T04_TZ_08b failed: TimeZone mutated to %', pg_catalog.current_setting('TimeZone');
  END IF;
  RESET TIME ZONE;
END;
$$;

-- T06q: Scoped authenticated get_pro_quota_status() check across BOTH arrival orders of disputed pairs.
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_uid uuid;
  v_q jsonb;
  v_disputed_uids uuid[] := ARRAY[
    '00000000-0000-4000-8000-000000000011'::uuid,
    '00000000-0000-4000-8000-000000000012'::uuid,
    '00000000-0000-4000-8000-000000000018'::uuid,
    '00000000-0000-4000-8000-000000000019'::uuid,
    '00000000-0000-4000-8000-000000000020'::uuid,
    '00000000-0000-4000-8000-000000000021'::uuid,
    '00000000-0000-4000-8000-000000000022'::uuid,
    '00000000-0000-4000-8000-000000000023'::uuid,
    '00000000-0000-4000-8000-000000000031'::uuid,
    '00000000-0000-4000-8000-000000000032'::uuid,
    '00000000-0000-4000-8000-000000000034'::uuid,
    '00000000-0000-4000-8000-000000000035'::uuid,
    '00000000-0000-4000-8000-000000000037'::uuid,
    '00000000-0000-4000-8000-000000000038'::uuid,
    '00000000-0000-4000-8000-000000000040'::uuid,
    '00000000-0000-4000-8000-000000000041'::uuid,
    '00000000-0000-4000-8000-000000000051'::uuid,
    '00000000-0000-4000-8000-000000000053'::uuid,
    '00000000-0000-4000-8000-000000000065'::uuid,
    '00000000-0000-4000-8000-000000000066'::uuid,
    '00000000-0000-4000-8000-000000000067'::uuid,
    '00000000-0000-4000-8000-000000000068'::uuid,
    '00000000-0000-4000-8000-000000000069'::uuid
  ];
  v_active_uids uuid[] := ARRAY[
    '00000000-0000-4000-8000-000000000033'::uuid,
    '00000000-0000-4000-8000-000000000052'::uuid,
    '00000000-0000-4000-8000-000000000061'::uuid,
    '00000000-0000-4000-8000-000000000062'::uuid,
    '00000000-0000-4000-8000-000000000063'::uuid,
    '00000000-0000-4000-8000-000000000064'::uuid,
    '00000000-0000-4000-8000-000000000070'::uuid
  ];
BEGIN
  FOREACH v_uid IN ARRAY v_disputed_uids LOOP
    PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_uid::text, TRUE);
    v_q := public.get_pro_quota_status();
    IF v_q->>'status' IS DISTINCT FROM 'expired' THEN
      RAISE EXCEPTION 'T06q failed for %: get_pro_quota_status granted non-expired access: %', v_uid, v_q;
    END IF;
  END LOOP;
  FOREACH v_uid IN ARRAY v_active_uids LOOP
    PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_uid::text, TRUE);
    v_q := public.get_pro_quota_status();
    IF v_q->>'status' IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'T06q_active failed for %: expected active quota status, got: %', v_uid, v_q;
    END IF;
  END LOOP;
END;
$$;
RESET ROLE;

-- T07: Top-level SAVEPOINT rollback + role privilege checks.
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES ('00000000-0000-4000-8000-000000000091', 'ord-08-sp@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated');

SELECT public.service_reconcile_subscription(
  '00000000-0000-4000-8000-000000000091'::uuid, 'cus_08_sp', 'sub_08_sp_1', 'active', FALSE,
  pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days',
  'hash_sp_1', 0, 10, FALSE, 'reconcile', pg_catalog.now()
);

CREATE TEMP TABLE _snap_08_sp (kind text PRIMARY KEY, doc jsonb NOT NULL);
INSERT INTO _snap_08_sp VALUES
  ('sub', (SELECT pg_catalog.to_jsonb(s) FROM private.subscriptions s WHERE s.user_id = '00000000-0000-4000-8000-000000000091')),
  ('life', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(x) ORDER BY x.stripe_subscription_id) FROM private.subscription_lifecycle_state x WHERE x.account_id_snapshot = '00000000-0000-4000-8000-000000000091'), '[]'::jsonb)),
  ('slinks', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(l) ORDER BY l.stripe_subscription_id) FROM private.subscription_ownership_links l WHERE l.account_id_snapshot = '00000000-0000-4000-8000-000000000091'), '[]'::jsonb));

SAVEPOINT sp_0008_rb;
DO $$
DECLARE v_res jsonb;
BEGIN
  v_res := public.service_reconcile_subscription(
    '00000000-0000-4000-8000-000000000091'::uuid, 'cus_08_sp', 'sub_08_sp_2', 'active', FALSE,
    pg_catalog.now() - interval '1 hour', pg_catalog.now() + interval '28 days', pg_catalog.now() + interval '28 days',
    'hash_sp_2', 1, 20, TRUE, 'reconcile', pg_catalog.now()
  );
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T07a failed: %', v_res; END IF;
END;
$$;
ROLLBACK TO SAVEPOINT sp_0008_rb;
RELEASE SAVEPOINT sp_0008_rb;
DO $$
BEGIN
  IF (SELECT pg_catalog.to_jsonb(s) FROM private.subscriptions s WHERE s.user_id = '00000000-0000-4000-8000-000000000091') IS DISTINCT FROM (SELECT doc FROM _snap_08_sp WHERE kind = 'sub') THEN
    RAISE EXCEPTION 'T07b1 failed: subscriptions row not restored';
  END IF;
  IF COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(x) ORDER BY x.stripe_subscription_id) FROM private.subscription_lifecycle_state x WHERE x.account_id_snapshot = '00000000-0000-4000-8000-000000000091'), '[]'::jsonb) IS DISTINCT FROM (SELECT doc FROM _snap_08_sp WHERE kind = 'life') THEN
    RAISE EXCEPTION 'T07b2 failed: lifecycle rows not restored';
  END IF;
  IF COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(l) ORDER BY l.stripe_subscription_id) FROM private.subscription_ownership_links l WHERE l.account_id_snapshot = '00000000-0000-4000-8000-000000000091'), '[]'::jsonb) IS DISTINCT FROM (SELECT doc FROM _snap_08_sp WHERE kind = 'slinks') THEN
    RAISE EXCEPTION 'T07b3 failed: ownership links not restored';
  END IF;
END;
$$;

-- R3 restored R1 T07c1-c3: Direct role privilege checks on private.subscription_lifecycle_state.
SET LOCAL ROLE service_role;
DO $$
DECLARE v_denied boolean := FALSE;
BEGIN
  BEGIN INSERT INTO private.subscription_lifecycle_state (stripe_subscription_id, account_id_snapshot, lifecycle_status) VALUES ('sub_x', '00000000-0000-4000-8000-000000000001', 'current');
  EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T07c1 failed: service_role inserted lifecycle row'; END IF;
END;
$$;
RESET ROLE;

SET LOCAL ROLE authenticated;
DO $$
DECLARE v_denied boolean := FALSE;
BEGIN
  BEGIN PERFORM * FROM private.subscription_lifecycle_state LIMIT 1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T07c2 failed: authenticated read lifecycle rows'; END IF;
END;
$$;
RESET ROLE;

SET LOCAL ROLE anon;
DO $$
DECLARE v_denied boolean := FALSE;
BEGIN
  BEGIN PERFORM * FROM private.subscription_lifecycle_state LIMIT 1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T07c3 failed: anon read lifecycle rows'; END IF;
END;
$$;
RESET ROLE;

-- T08: Runtime baseline count verification after ROLLBACK (zero planner-time 1/0).
ROLLBACK;

DO $$
DECLARE
  v_rec record;
  v_actual bigint;
BEGIN
  FOR v_rec IN SELECT tbl, cnt FROM pg_temp._b12_0008_baseline ORDER BY tbl LOOP
    EXECUTE 'SELECT pg_catalog.count(*) FROM ' || v_rec.tbl INTO v_actual;
    IF v_actual IS DISTINCT FROM v_rec.cnt THEN
      RAISE EXCEPTION 'T08 failed: table % expected count % after ROLLBACK, got %', v_rec.tbl, v_rec.cnt, v_actual;
    END IF;
  END LOOP;
END;
$$;

DROP TABLE IF EXISTS pg_temp._b12_0008_baseline;
