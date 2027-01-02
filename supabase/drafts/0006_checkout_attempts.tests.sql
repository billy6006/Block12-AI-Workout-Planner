-- ============================================================================
-- DRAFT TEST SCRIPT — DO NOT EXECUTE AGAINST PRODUCTION OR SHARED DATABASES.
-- Block12 B12-TRIAL-02C-1-R5A: Rollback-only SQL regression tests for
-- supabase/drafts/0006_checkout_attempts.sql (UNEXECUTED — STATIC DRAFT ONLY)
--
-- Prerequisites (later, in an approved disposable PostgreSQL 15+ DB only):
--   - Migrations 0001-0005 applied.
--   - supabase/drafts/0006_checkout_attempts.sql applied in that disposable DB.
--
-- Defaults to ROLLBACK so zero synthetic rows persist.
-- Every assertion uses null-safe IS DISTINCT FROM, explicit FOUND checks,
-- non-null identity assertions, and full to_jsonb() snapshots of all three
-- evidence tables where side-effect freedom is verified.
--
-- NOTE: Sequential single-session SQL tests do NOT prove concurrent locking,
-- cross-account customer-claim serialization, lock-wait deadline checks,
-- reversed identifier races, completion-order races, or writer-versus-rollback
-- safety. See supabase/drafts/0006_checkout_attempts.md for Procedures A-G.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_uid_a uuid := '00000000-0000-4000-8000-00000000c201';
  v_uid_b uuid := '00000000-0000-4000-8000-00000000c202';
  v_uid_c uuid := '00000000-0000-4000-8000-00000000c203';
  v_uid_d uuid := '00000000-0000-4000-8000-00000000c204';
  v_uid_e uuid := '00000000-0000-4000-8000-00000000c207';
  v_uid_f uuid := '00000000-0000-4000-8000-00000000c208';
  v_uid_g uuid := '00000000-0000-4000-8000-00000000c209';
  v_uid_h uuid := '00000000-0000-4000-8000-00000000c210';
  v_uid_i uuid := '00000000-0000-4000-8000-00000000c211';
  v_uid_j uuid := '00000000-0000-4000-8000-00000000c212';
  v_uid_del uuid := '00000000-0000-4000-8000-00000000c205';
  v_plan_id uuid := '00000000-0000-4000-8000-00000000c301';

  v_sub_before jsonb;
  v_sub_after jsonb;
  v_prof_before jsonb;
  v_prof_after jsonb;
  v_plan_before jsonb;
  v_plan_after jsonb;
  v_att_before jsonb;
  v_att_after jsonb;
  v_key_before jsonb;
  v_key_after jsonb;
  v_cus_before jsonb;
  v_cus_after jsonb;

  v_res jsonb;
  v_res2 jsonb;
  v_attempt_a1 uuid;
  v_attempt_b1 uuid;
  v_attempt_b2 uuid;
  v_attempt_c1 uuid;
  v_attempt_d1 uuid;
  v_attempt_d_exp uuid := '00000000-0000-4000-8000-00000000c401';
  v_attempt_e1 uuid;
  v_attempt_f1 uuid;
  v_attempt_f2 uuid;
  v_attempt_g1 uuid;
  v_attempt_g2 uuid;
  v_attempt_h1 uuid;
  v_attempt_i1 uuid;
  v_attempt_i2 uuid;
  v_attempt_j1 uuid;
  v_attempt_j2 uuid;
  v_attempt_k1 uuid;
  v_attempt_k2 uuid;
  v_attempt_k3 uuid;
  v_attempt_l1 uuid;
  v_attempt_l2 uuid;
  v_attempt_m1 uuid;
  v_attempt_m2a uuid;
  v_attempt_m2b uuid;
  v_attempt_m2c uuid;
  v_attempt_n1 uuid;
  v_attempt_n3 uuid;
  v_attempt_del uuid;
  v_uid_k uuid := '00000000-0000-4000-8000-00000000c213';
  v_uid_l uuid := '00000000-0000-4000-8000-00000000c214';
  v_uid_m uuid := '00000000-0000-4000-8000-00000000c215';
  v_uid_n uuid := '00000000-0000-4000-8000-00000000c216';
  v_uid_p uuid := '00000000-0000-4000-8000-00000000c217';
  v_uid_q uuid := '00000000-0000-4000-8000-00000000c218';
  v_uid_r5_a uuid := '00000000-0000-4000-8000-00000000c219';
  v_uid_r5_b uuid := '00000000-0000-4000-8000-00000000c220';
  v_uid_r5_c uuid := '00000000-0000-4000-8000-00000000c221';
  v_uid_r5_d uuid := '00000000-0000-4000-8000-00000000c222';
  v_attempt_p1 uuid;
  v_attempt_q1 uuid;
  v_attempt_r5_a1 uuid;
  v_attempt_r5_a2 uuid;
  v_attempt_r5_a3 uuid;
  v_attempt_r5_b1 uuid;
  v_attempt_r5_b2 uuid;
  v_attempt_r5_b3 uuid;
  v_attempt_r5_c1 uuid;
  v_attempt_r5_c2 uuid;
  v_attempt_r5_d_exp uuid;
  v_attempt_r5_d_other uuid;
  v_uid_r5a_1 uuid := '00000000-0000-4000-8000-00000000c223';
  v_uid_r5a_2 uuid := '00000000-0000-4000-8000-00000000c224';
  v_uid_r5a_3 uuid := '00000000-0000-4000-8000-00000000c225';
  v_uid_r5a_4 uuid := '00000000-0000-4000-8000-00000000c226';
  v_attempt_r5_a_ind uuid;
  v_attempt_r5_b_ind uuid;
  v_attempt_r5a_r uuid;
  v_attempt_r5a_r_succ uuid;
  v_attempt_r5a_live uuid;
  v_attempt_r5a_3a uuid;
  v_attempt_r5a_3b uuid;
  v_attempt_r5a_3c uuid;
  v_attempt_r5a_4a uuid;
  v_attempt_r5a_4b uuid;
  v_attempt_r5a_4c uuid;
  v_ids text[];
  v_sessions text[];
  v_succ_count integer;
  v_provider_key_a1 text;
  v_provider_key_c1 text;
  v_provider_key_d_exp text;
  v_provider_key_e1 text;
  v_provider_key_f1 text;
  v_provider_key_f2 text;
  v_provider_key_b1 text;
  v_consented_at_a1 timestamptz;
  v_consented_at_b1 timestamptz;
  v_consented_at_d_exp timestamptz;
  v_consented_at_e1 timestamptz;
  v_consented_at_f1 timestamptz;
  v_consented_at_f2 timestamptz;
  v_completed_at_a1 timestamptz;
  v_fp_d_exp text;
  v_row private.checkout_attempts%ROWTYPE;
  v_key_row private.checkout_attempt_request_keys%ROWTYPE;
  v_cus_row private.checkout_customer_links%ROWTYPE;
  v_req_key_count integer;
  v_denied boolean;
  v_attempt_count integer;
BEGIN
  -- Fixture users (safe inside rolled-back transaction).
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  VALUES
    (v_uid_a, 'chk-r3-a@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_b, 'chk-r3-b@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_c, 'chk-r3-c@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_d, 'chk-r3-d@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_e, 'chk-r3-e@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_f, 'chk-r3-f@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_g, 'chk-r3-g@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_h, 'chk-r3-h@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_i, 'chk-r3-i@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_j, 'chk-r3-j@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_del, 'chk-r3-del@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')
  ON CONFLICT (id) DO NOTHING;

  -- Existing subscription, plan, and profile records for full before/after checks.
  INSERT INTO private.subscriptions (
    user_id, stripe_customer_id, stripe_subscription_id, status, cancel_at_period_end,
    period_start, period_end, effective_expires_at, billing_root_hash, last_event_created, synced_at
  )
  VALUES (
    v_uid_b, 'cus_existing_b', 'sub_existing_b', 'expired', true,
    pg_catalog.now() - interval '40 days', pg_catalog.now() - interval '10 days',
    pg_catalog.now() - interval '10 days', 'hash_existing_b', 100, pg_catalog.now() - interval '10 days'
  )
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.plans (id, user_id, origin, status, sync_version, schema_version, plan_data)
  VALUES (v_plan_id, v_uid_b, 'pro_ai', 'active', 2, 1, '{"weeks":4}'::jsonb)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.user_profiles (user_id, active_plan_id, sync_version, profile_data)
  VALUES (v_uid_b, v_plan_id, 3, '{"note":"existing"}'::jsonb)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT pg_catalog.to_jsonb(s) INTO v_sub_before FROM private.subscriptions s WHERE s.user_id = v_uid_b;
  SELECT pg_catalog.to_jsonb(p) INTO v_prof_before FROM public.user_profiles p WHERE p.user_id = v_uid_b;
  SELECT pg_catalog.to_jsonb(pl) INTO v_plan_before FROM public.plans pl WHERE pl.id = v_plan_id;
  IF v_sub_before IS NULL OR v_prof_before IS NULL OR v_plan_before IS NULL THEN
    RAISE EXCEPTION 'Fixture setup failed: missing before-snapshots';
  END IF;

  -- T01: Validation rejects FALSE/NULL consent, blank/NULL terms, invalid price/amount/currency/trial/TTL (<60s).
  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-consent-f', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, FALSE, 'terms-v1');
  IF v_res->>'outcome' IS DISTINCT FROM 'consent_required' THEN RAISE EXCEPTION 'T01a failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-consent-n', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, NULL, 'terms-v1');
  IF v_res->>'outcome' IS DISTINCT FROM 'consent_required' THEN RAISE EXCEPTION 'T01b failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-terms-blank', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, '   ');
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_terms_version' THEN RAISE EXCEPTION 'T01c failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-terms-null', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, NULL);
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_terms_version' THEN RAISE EXCEPTION 'T01d failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-price-blank', 'trial_14d_to_paid', '  ', 'usd', 1200, 'month', 14, TRUE, 'terms-v1');
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_price' THEN RAISE EXCEPTION 'T01e failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-amt-zero', 'trial_14d_to_paid', 'price_1', 'usd', 0, 'month', 14, TRUE, 'terms-v1');
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_amount' THEN RAISE EXCEPTION 'T01f failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-curr-upper', 'trial_14d_to_paid', 'price_1', 'USD', 1200, 'month', 14, TRUE, 'terms-v1');
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_currency' THEN RAISE EXCEPTION 'T01g failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-trial-bad', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 7, TRUE, 'terms-v1');
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_trial_duration' THEN RAISE EXCEPTION 'T01h failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-paid-trial', 'immediate_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1');
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_trial_duration' THEN RAISE EXCEPTION 'T01i failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-ttl-low-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', NULL, 1);
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_ttl' THEN RAISE EXCEPTION 'T01j failed: TTL=1 must return invalid_ttl, got %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-ttl-low-59', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', NULL, 59);
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_ttl' THEN RAISE EXCEPTION 'T01k failed: TTL=59 must return invalid_ttl, got %', v_res; END IF;

  -- T02: NULL offer_type and NULL billing_interval guards.
  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-offer-null', NULL, 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1');
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_offer_type' THEN RAISE EXCEPTION 'T02a failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-int-null', 'trial_14d_to_paid', 'price_1', 'usd', 1200, NULL, 14, TRUE, 'terms-v1');
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_billing_interval' THEN RAISE EXCEPTION 'T02b failed: %', v_res; END IF;

  -- T03 (R3-01): Customerless reservation H; rejected bind/stale/completion leave ALL 3 tables untouched.
  v_res := public.service_reserve_checkout_attempt(
    v_uid_h, 'idem-r3-h-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', NULL, 1800
  );
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T03a failed: %', v_res; END IF;
  v_attempt_h1 := (v_res->'attempt'->>'id')::uuid;

  SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id) INTO v_att_before FROM private.checkout_attempts a;
  SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id) INTO v_key_before FROM private.checkout_attempt_request_keys k;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(l) ORDER BY l.stripe_customer_id), '[]'::jsonb) INTO v_cus_before FROM private.checkout_customer_links l;

  -- Invalid reserved-state bind with previously unclaimed cus_rej_bind.
  v_res := public.service_bind_checkout_session(v_uid_h, v_attempt_h1, 'cs_rej_h1', 'cus_rej_bind');
  IF v_res->>'outcome' IS DISTINCT FROM 'attempt_not_bindable' THEN RAISE EXCEPTION 'T03b failed: %', v_res; END IF;

  -- Stale transition with previously unclaimed cus_rej_stale.
  v_res := public.service_transition_checkout_attempt(v_uid_h, v_attempt_h1, 'session_created', 'locally_abandoned', 'cs_rej_h1', 'cus_rej_stale');
  IF v_res->>'outcome' IS DISTINCT FROM 'stale_status' THEN RAISE EXCEPTION 'T03c failed: %', v_res; END IF;

  -- Invalid completion on reserved attempt with previously unclaimed cus_rej_comp.
  v_res := public.service_complete_checkout_attempt(v_uid_h, 'cs_rej_h1', 'cus_rej_comp', NULL, v_attempt_h1, NULL);
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_transition' THEN RAISE EXCEPTION 'T03d failed: %', v_res; END IF;

  -- Replays on customerless attempt with differing unclaimed customers must NOT claim links.
  v_res := public.service_reserve_checkout_attempt(v_uid_h, 'idem-r3-h-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_rej_rep1', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency' THEN RAISE EXCEPTION 'T03e failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_h, 'idem-r3-h-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_rej_rep2', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency' THEN RAISE EXCEPTION 'T03f failed: %', v_res; END IF;

  -- Verify ALL 3 evidence tables are completely unchanged after rejected calls & replays.
  SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id) INTO v_att_after FROM private.checkout_attempts a;
  SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id) INTO v_key_after FROM private.checkout_attempt_request_keys k;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(l) ORDER BY l.stripe_customer_id), '[]'::jsonb) INTO v_cus_after FROM private.checkout_customer_links l;
  IF v_att_after IS DISTINCT FROM v_att_before OR v_key_after IS DISTINCT FROM v_key_before OR v_cus_after IS DISTINCT FROM v_cus_before THEN
    RAISE EXCEPTION 'T03g failed: rejected calls or replays mutated evidence tables';
  END IF;

  -- Close H1 cleanly as provider_canceled (still customerless), then verify another account can claim cus_rej_bind.
  v_res := public.service_transition_checkout_attempt(v_uid_h, v_attempt_h1, 'reserved', 'provider_canceled', NULL, NULL);
  IF v_res->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T03h failed: %', v_res; END IF;

  -- T03i: Invalid dispatch on closed H1 with unclaimed cus_rej_disp leaves zero customer link.
  v_res := public.service_mark_checkout_dispatching(v_uid_h, v_attempt_h1, 'cus_rej_disp');
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_transition' THEN RAISE EXCEPTION 'T03i failed: %', v_res; END IF;
  IF EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_rej_disp') THEN
    RAISE EXCEPTION 'T03j failed: rejected dispatch inserted cus_rej_disp link';
  END IF;

  -- T03k: Terminal replay with supplied unclaimed customers leaves zero customer link.
  v_res := public.service_reserve_checkout_attempt(v_uid_h, 'idem-r3-h-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_rej_term1', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency' OR (v_res->>'terminal')::boolean IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'T03k failed: %', v_res;
  END IF;
  IF EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_rej_term1') THEN
    RAISE EXCEPTION 'T03l failed: terminal replay inserted cus_rej_term1 link';
  END IF;

  -- T03m: Legitimate Account A claims cus_rej_bind after Account H's rejected bind!
  v_res := public.service_reserve_checkout_attempt(
    v_uid_a, 'idem-r3-a-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_rej_bind', 1800
  );
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved'
     OR (v_res->'attempt'->>'id') IS NULL
     OR (v_res->'attempt'->>'provider_idempotency_key') IS NULL THEN
    RAISE EXCEPTION 'T03m failed: Account A must claim cus_rej_bind after H rejection, got %', v_res;
  END IF;
  v_attempt_a1 := (v_res->'attempt'->>'id')::uuid;
  v_provider_key_a1 := v_res->'attempt'->>'provider_idempotency_key';
  v_consented_at_a1 := (v_res->'attempt'->>'consented_at')::timestamptz;

  IF private.has_active_pro(v_uid_a) IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'T03n failed: reserved must not grant entitlement';
  END IF;

  SELECT * INTO v_cus_row FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_rej_bind';
  IF NOT FOUND OR v_cus_row.account_id_snapshot IS DISTINCT FROM v_uid_a THEN
    RAISE EXCEPTION 'T03o failed: customer link missing or wrong owner';
  END IF;

  -- T04 (R1-01): Equivalent K2 converges to A1 AND persists durable mapping K2 -> A1.
  v_res2 := public.service_reserve_checkout_attempt(
    v_uid_a, 'idem-r3-a-k2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_rej_bind', 1800
  );
  IF v_res2->>'outcome' IS DISTINCT FROM 'reused_open_attempt'
     OR (v_res2->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_a1
     OR (v_res2->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_a1 THEN
    RAISE EXCEPTION 'T04a failed: %', v_res2;
  END IF;

  SELECT pg_catalog.count(*) INTO v_req_key_count
  FROM private.checkout_attempt_request_keys
  WHERE attempt_id = v_attempt_a1
    AND idempotency_key IN ('idem-r3-a-k1', 'idem-r3-a-k2');
  IF v_req_key_count IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'T04b failed: expected 2 durable keys, got %', v_req_key_count;
  END IF;

  -- T05: Changed terms rejected under BOTH K1 and K2.
  v_res2 := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-a-k1', 'trial_14d_to_paid', 'price_2', 'usd', 1200, 'month', 14, TRUE, 'terms-v1');
  IF v_res2->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T05a failed: %', v_res2; END IF;

  v_res2 := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-a-k2', 'immediate_paid', 'price_1', 'usd', 1200, 'month', 0, TRUE, 'terms-v1');
  IF v_res2->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T05b failed: %', v_res2; END IF;

  v_res2 := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-a-k2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'year', 14, TRUE, 'terms-v1');
  IF v_res2->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T05c failed: %', v_res2; END IF;

  -- T06: Customer mismatch on replay rejected without modifying attempt.
  v_res2 := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-a-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_wrong_x', 1800);
  IF v_res2->>'outcome' IS DISTINCT FROM 'customer_mismatch' THEN RAISE EXCEPTION 'T06 failed: %', v_res2; END IF;

  -- T07: NULL status guards and dispatch intent.
  v_res := public.service_transition_checkout_attempt(v_uid_a, v_attempt_a1, NULL, 'provider_canceled');
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_expected_status' THEN RAISE EXCEPTION 'T07a failed: %', v_res; END IF;

  v_res := public.service_transition_checkout_attempt(v_uid_a, v_attempt_a1, 'reserved', NULL);
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_target_status' THEN RAISE EXCEPTION 'T07b failed: %', v_res; END IF;

  v_res := public.service_mark_checkout_dispatching(v_uid_a, v_attempt_a1, 'cus_wrong_x');
  IF v_res->>'outcome' IS DISTINCT FROM 'customer_mismatch' THEN RAISE EXCEPTION 'T07c failed: %', v_res; END IF;

  v_res := public.service_mark_checkout_dispatching(v_uid_a, v_attempt_a1, 'cus_rej_bind');
  IF v_res->>'outcome' IS DISTINCT FROM 'dispatching' OR v_res->>'status' IS DISTINCT FROM 'provider_dispatching' THEN
    RAISE EXCEPTION 'T07d failed: %', v_res;
  END IF;

  -- T08: Provider timeout marks provider_uncertain; blocks replacement.
  v_res := public.service_transition_checkout_attempt(v_uid_a, v_attempt_a1, 'provider_dispatching', 'provider_uncertain', NULL, 'cus_rej_bind');
  IF v_res->>'outcome' IS DISTINCT FROM 'transitioned' OR v_res->>'status' IS DISTINCT FROM 'provider_uncertain' THEN
    RAISE EXCEPTION 'T08a failed: %', v_res;
  END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-a-k3', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_rej_bind', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'open_attempt_terms_conflict' THEN RAISE EXCEPTION 'T08b failed: %', v_res; END IF;

  -- T09: Bind checks customer mismatch, valid bind, zero entitlement after session_created, duplicate/conflict.
  v_res := public.service_bind_checkout_session(v_uid_a, v_attempt_a1, 'cs_r3_a1', 'cus_wrong_x', pg_catalog.now() + interval '1 hour');
  IF v_res->>'outcome' IS DISTINCT FROM 'customer_mismatch' THEN RAISE EXCEPTION 'T09a failed: %', v_res; END IF;

  v_res := public.service_bind_checkout_session(v_uid_a, v_attempt_a1, 'cs_r3_a1', 'cus_rej_bind', pg_catalog.now() + interval '1 hour');
  IF v_res->>'outcome' IS DISTINCT FROM 'bound' OR v_res->>'status' IS DISTINCT FROM 'session_created' THEN
    RAISE EXCEPTION 'T09b failed: %', v_res;
  END IF;

  IF private.has_active_pro(v_uid_a) IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'T09c failed: session_created must not grant entitlement';
  END IF;

  v_res := public.service_bind_checkout_session(v_uid_a, v_attempt_a1, 'cs_r3_a1', 'cus_rej_bind');
  IF v_res->>'outcome' IS DISTINCT FROM 'already_bound' THEN RAISE EXCEPTION 'T09d failed: %', v_res; END IF;

  v_res := public.service_bind_checkout_session(v_uid_a, v_attempt_a1, 'cs_r3_other', 'cus_rej_bind');
  IF v_res->>'outcome' IS DISTINCT FROM 'attempt_already_bound' THEN RAISE EXCEPTION 'T09e failed: %', v_res; END IF;

  -- T10: Closing a bound session requires exact expected_session_id; locally_abandoned blocks replacement.
  v_res := public.service_transition_checkout_attempt(v_uid_a, v_attempt_a1, 'reserved', 'locally_abandoned', 'cs_r3_a1', 'cus_rej_bind');
  IF v_res->>'outcome' IS DISTINCT FROM 'stale_status' THEN RAISE EXCEPTION 'T10a failed: %', v_res; END IF;

  v_res := public.service_transition_checkout_attempt(v_uid_a, v_attempt_a1, 'session_created', 'locally_abandoned', NULL, 'cus_rej_bind');
  IF v_res->>'outcome' IS DISTINCT FROM 'session_mismatch' THEN RAISE EXCEPTION 'T10b failed: %', v_res; END IF;

  v_res := public.service_transition_checkout_attempt(v_uid_a, v_attempt_a1, 'session_created', 'locally_abandoned', 'cs_wrong', 'cus_rej_bind');
  IF v_res->>'outcome' IS DISTINCT FROM 'session_mismatch' THEN RAISE EXCEPTION 'T10c failed: %', v_res; END IF;

  v_res := public.service_transition_checkout_attempt(v_uid_a, v_attempt_a1, 'session_created', 'locally_abandoned', 'cs_r3_a1', 'cus_rej_bind');
  IF v_res->>'outcome' IS DISTINCT FROM 'transitioned' OR v_res->>'status' IS DISTINCT FROM 'locally_abandoned' THEN
    RAISE EXCEPTION 'T10d failed: %', v_res;
  END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-a-k4', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_rej_bind', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'open_attempt_terms_conflict' THEN RAISE EXCEPTION 'T10e failed: %', v_res; END IF;

  -- T11: Conflicting completion IDs rejected with zero mutation; valid completion & duplicate replay.
  SELECT pg_catalog.to_jsonb(a) INTO v_att_before FROM private.checkout_attempts a WHERE a.id = v_attempt_a1;
  SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id) INTO v_key_before FROM private.checkout_attempt_request_keys k WHERE k.attempt_id = v_attempt_a1;

  v_res := public.service_complete_checkout_attempt(v_uid_b, 'cs_r3_a1', 'cus_existing_b');
  IF v_res->>'outcome' IS DISTINCT FROM 'session_owner_mismatch' THEN RAISE EXCEPTION 'T11a failed: %', v_res; END IF;

  v_res := public.service_complete_checkout_attempt(v_uid_a, 'cs_r3_a1', 'cus_wrong_x');
  IF v_res->>'outcome' IS DISTINCT FROM 'customer_mismatch' THEN RAISE EXCEPTION 'T11b failed: %', v_res; END IF;

  v_res := public.service_complete_checkout_attempt(v_uid_a, 'cs_r3_a1', 'cus_rej_bind', NULL, pg_catalog.gen_random_uuid(), NULL);
  IF v_res->>'outcome' IS DISTINCT FROM 'attempt_not_found' THEN RAISE EXCEPTION 'T11c failed: %', v_res; END IF;

  v_res := public.service_complete_checkout_attempt(v_uid_a, 'cs_r3_a1', 'cus_rej_bind', NULL, v_attempt_a1, 'chk_wrong_provider_key_000000000');
  IF v_res->>'outcome' IS DISTINCT FROM 'provider_key_not_found' THEN RAISE EXCEPTION 'T11d failed: %', v_res; END IF;

  SELECT pg_catalog.to_jsonb(a) INTO v_att_after FROM private.checkout_attempts a WHERE a.id = v_attempt_a1;
  SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id) INTO v_key_after FROM private.checkout_attempt_request_keys k WHERE k.attempt_id = v_attempt_a1;
  IF v_att_after IS DISTINCT FROM v_att_before OR v_key_after IS DISTINCT FROM v_key_before THEN
    RAISE EXCEPTION 'T11e failed: rejected completions mutated evidence tables';
  END IF;

  v_completed_at_a1 := pg_catalog.now();
  v_res := public.service_complete_checkout_attempt(v_uid_a, 'cs_r3_a1', 'cus_rej_bind', v_completed_at_a1, v_attempt_a1, v_provider_key_a1);
  IF v_res->>'outcome' IS DISTINCT FROM 'completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM FALSE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'none' THEN
    RAISE EXCEPTION 'T11f failed: %', v_res;
  END IF;

  v_res := public.service_complete_checkout_attempt(v_uid_a, 'cs_r3_a1', 'cus_wrong_x');
  IF v_res->>'outcome' IS DISTINCT FROM 'customer_mismatch' THEN RAISE EXCEPTION 'T11g failed: %', v_res; END IF;

  v_res := public.service_complete_checkout_attempt(v_uid_a, 'cs_r3_a1', 'cus_rej_bind', NULL, pg_catalog.gen_random_uuid(), NULL);
  IF v_res->>'outcome' IS DISTINCT FROM 'attempt_not_found' THEN RAISE EXCEPTION 'T11h failed: %', v_res; END IF;

  v_res := public.service_complete_checkout_attempt(v_uid_a, 'cs_r3_a1', 'cus_rej_bind');
  IF v_res->>'outcome' IS DISTINCT FROM 'already_completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM FALSE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'none' THEN
    RAISE EXCEPTION 'T11i failed: %', v_res;
  END IF;

  v_res := public.service_transition_checkout_attempt(v_uid_a, v_attempt_a1, 'completed', 'provider_expired', 'cs_r3_a1', 'cus_rej_bind');
  IF v_res->>'outcome' IS DISTINCT FROM 'already_completed' THEN RAISE EXCEPTION 'T11j failed: %', v_res; END IF;

  IF private.has_active_pro(v_uid_a) IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'T11k failed: completed must not grant entitlement';
  END IF;

  -- T12: Terminal replay of BOTH K1 and K2 after completed (checking ID, provider key, consent, terms mismatch).
  v_res2 := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-a-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_rej_bind', 1800);
  IF v_res2->>'outcome' IS DISTINCT FROM 'reused_by_idempotency'
     OR (v_res2->>'terminal')::boolean IS DISTINCT FROM TRUE
     OR (v_res2->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_a1
     OR (v_res2->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_a1
     OR (v_res2->'attempt'->>'consent_terms_version') IS DISTINCT FROM 'terms-v1'
     OR (v_res2->'attempt'->>'consented_at')::timestamptz IS DISTINCT FROM v_consented_at_a1 THEN
    RAISE EXCEPTION 'T12a failed: %', v_res2;
  END IF;

  v_res2 := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-a-k2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_rej_bind', 1800);
  IF v_res2->>'outcome' IS DISTINCT FROM 'reused_by_idempotency'
     OR (v_res2->>'terminal')::boolean IS DISTINCT FROM TRUE
     OR (v_res2->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_a1
     OR (v_res2->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_a1
     OR (v_res2->'attempt'->>'consent_terms_version') IS DISTINCT FROM 'terms-v1'
     OR (v_res2->'attempt'->>'consented_at')::timestamptz IS DISTINCT FROM v_consented_at_a1 THEN
    RAISE EXCEPTION 'T12b failed: %', v_res2;
  END IF;

  v_res2 := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-a-k1', 'trial_14d_to_paid', 'price_2', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_rej_bind', 1800);
  IF v_res2->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T12c failed: %', v_res2; END IF;
  v_res2 := public.service_reserve_checkout_attempt(v_uid_a, 'idem-r3-a-k2', 'trial_14d_to_paid', 'price_2', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_rej_bind', 1800);
  IF v_res2->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T12d failed: %', v_res2; END IF;

  SELECT pg_catalog.count(*) INTO v_attempt_count FROM private.checkout_attempts WHERE user_id = v_uid_a;
  IF v_attempt_count IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'T12e failed: expected 1 attempt for A, got %', v_attempt_count; END IF;

  -- T13: Negative reserved bind control + dispatched cross-account session_conflict.
  v_res := public.service_reserve_checkout_attempt(v_uid_b, 'idem-r3-b-badcus', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_other_b', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'customer_mismatch' THEN RAISE EXCEPTION 'T13a failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_b, 'idem-r3-b-k1', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_existing_b', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T13b failed: %', v_res; END IF;
  v_attempt_b1 := (v_res->'attempt'->>'id')::uuid;
  v_provider_key_b1 := v_res->'attempt'->>'provider_idempotency_key';
  v_consented_at_b1 := (v_res->'attempt'->>'consented_at')::timestamptz;

  v_res := public.service_bind_checkout_session(v_uid_b, v_attempt_b1, 'cs_r3_a1', 'cus_existing_b');
  IF v_res->>'outcome' IS DISTINCT FROM 'attempt_not_bindable' THEN RAISE EXCEPTION 'T13c failed: %', v_res; END IF;

  v_res := public.service_mark_checkout_dispatching(v_uid_b, v_attempt_b1, 'cus_existing_b');
  IF v_res->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T13d failed: %', v_res; END IF;

  v_res := public.service_bind_checkout_session(v_uid_b, v_attempt_b1, 'cs_r3_a1', 'cus_existing_b');
  IF v_res->>'outcome' IS DISTINCT FROM 'session_conflict' THEN RAISE EXCEPTION 'T13e failed: %', v_res; END IF;

  -- T14: Completion before binding with conflicting identifier check + first customer claim.
  v_res := public.service_reserve_checkout_attempt(v_uid_c, 'idem-r3-c-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', NULL, 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T14a failed: %', v_res; END IF;
  v_attempt_c1 := (v_res->'attempt'->>'id')::uuid;
  v_provider_key_c1 := v_res->'attempt'->>'provider_idempotency_key';

  v_res := public.service_mark_checkout_dispatching(v_uid_c, v_attempt_c1, NULL);
  IF v_res->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T14b failed: %', v_res; END IF;
  v_res := public.service_transition_checkout_attempt(v_uid_c, v_attempt_c1, 'provider_dispatching', 'provider_uncertain', NULL, NULL);
  IF v_res->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T14c failed: %', v_res; END IF;

  v_res := public.service_complete_checkout_attempt(v_uid_c, 'cs_r3_c1', 'cus_new_c', NULL, v_attempt_c1, v_provider_key_a1);
  IF v_res->>'outcome' IS DISTINCT FROM 'identifier_conflict' THEN RAISE EXCEPTION 'T14d failed: %', v_res; END IF;
  IF EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_new_c') THEN
    RAISE EXCEPTION 'T14e failed: rejected completion inserted cus_new_c link';
  END IF;

  v_res := public.service_complete_checkout_attempt(v_uid_c, 'cs_r3_c1', 'cus_new_c', pg_catalog.now(), v_attempt_c1, v_provider_key_c1);
  IF v_res->>'outcome' IS DISTINCT FROM 'completed' THEN RAISE EXCEPTION 'T14f failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_d, 'idem-r3-d-steal', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_new_c', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'customer_ownership_conflict' THEN RAISE EXCEPTION 'T14g failed: %', v_res; END IF;

  -- T15 (R3-02): Premature expiry rejection + deterministic elapsed reserved fixture (no TTL hack).
  v_res := public.service_reserve_checkout_attempt(v_uid_d, 'idem-r3-d-prem', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_test_d', 60);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T15a failed: %', v_res; END IF;
  v_attempt_d1 := (v_res->'attempt'->>'id')::uuid;

  v_res := public.service_transition_checkout_attempt(v_uid_d, v_attempt_d1, 'reserved', 'reservation_expired', NULL, 'cus_test_d');
  IF v_res->>'outcome' IS DISTINCT FROM 'not_yet_expired' THEN RAISE EXCEPTION 'T15b failed: %', v_res; END IF;

  v_res := public.service_transition_checkout_attempt(v_uid_d, v_attempt_d1, 'reserved', 'provider_canceled', NULL, 'cus_test_d');
  IF v_res->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T15c failed: %', v_res; END IF;

  -- Seed deterministic elapsed reserved fixture (simulates elapsed 5-min-old attempt with 4-min TTL).
  v_fp_d_exp := private.checkout_terms_fingerprint(v_uid_d, 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, 'terms-v1');
  v_provider_key_d_exp := 'chk_' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_uid_d::text || ':idem-r3-d-exp1', 'UTF8')), 'hex');
  v_consented_at_d_exp := pg_catalog.now() - interval '5 minutes';

  INSERT INTO private.checkout_attempts (
    id, user_id, account_id_snapshot, idempotency_key, provider_idempotency_key,
    offer_type, stripe_customer_id, stripe_price_id, currency, recurring_amount_minor,
    billing_interval, trial_days, consent_accepted, consent_terms_version, consented_at,
    terms_fingerprint, status, created_at, expires_at, updated_at
  ) VALUES (
    v_attempt_d_exp, v_uid_d, v_uid_d, 'idem-r3-d-exp1', v_provider_key_d_exp,
    'immediate_paid', NULL, 'price_2', 'usd', 1500,
    'month', 0, TRUE, 'terms-v1', v_consented_at_d_exp,
    v_fp_d_exp, 'reserved', v_consented_at_d_exp, pg_catalog.now() - interval '1 minute', v_consented_at_d_exp
  );
  INSERT INTO private.checkout_attempt_request_keys (attempt_id, user_id, account_id_snapshot, idempotency_key, terms_fingerprint, created_at)
  VALUES
    (v_attempt_d_exp, v_uid_d, v_uid_d, 'idem-r3-d-exp1', v_fp_d_exp, v_consented_at_d_exp),
    (v_attempt_d_exp, v_uid_d, v_uid_d, 'idem-r3-d-exp2', v_fp_d_exp, v_consented_at_d_exp);

  v_res := public.service_get_open_checkout_attempt(v_uid_d);
  IF (v_res->>'found')::boolean IS DISTINCT FROM FALSE THEN RAISE EXCEPTION 'T15d failed: %', v_res; END IF;

  -- Attempting dispatch on expired fixture must return reservation_expired AND NOT claim cus_exp_noclaim.
  v_res := public.service_mark_checkout_dispatching(v_uid_d, v_attempt_d_exp, 'cus_exp_noclaim');
  IF v_res->>'outcome' IS DISTINCT FROM 'reservation_expired' THEN RAISE EXCEPTION 'T15e failed: %', v_res; END IF;
  IF EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_exp_noclaim') THEN
    RAISE EXCEPTION 'T15f failed: expired dispatch inserted cus_exp_noclaim link';
  END IF;

  -- Both K1 and K2 replay as reservation_expired with original ID/provider key/consent; changed terms rejected.
  v_res := public.service_reserve_checkout_attempt(v_uid_d, 'idem-r3-d-exp1', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_test_d', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency'
     OR (v_res->>'terminal')::boolean IS DISTINCT FROM TRUE
     OR (v_res->'attempt'->>'status') IS DISTINCT FROM 'reservation_expired'
     OR (v_res->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_d_exp
     OR (v_res->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_d_exp
     OR (v_res->'attempt'->>'consent_terms_version') IS DISTINCT FROM 'terms-v1'
     OR (v_res->'attempt'->>'consented_at')::timestamptz IS DISTINCT FROM v_consented_at_d_exp THEN
    RAISE EXCEPTION 'T15g failed: %', v_res;
  END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_d, 'idem-r3-d-exp2', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_test_d', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency'
     OR (v_res->>'terminal')::boolean IS DISTINCT FROM TRUE
     OR (v_res->'attempt'->>'status') IS DISTINCT FROM 'reservation_expired'
     OR (v_res->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_d_exp
     OR (v_res->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_d_exp
     OR (v_res->'attempt'->>'consent_terms_version') IS DISTINCT FROM 'terms-v1'
     OR (v_res->'attempt'->>'consented_at')::timestamptz IS DISTINCT FROM v_consented_at_d_exp THEN
    RAISE EXCEPTION 'T15h failed: %', v_res;
  END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_d, 'idem-r3-d-exp1', 'immediate_paid', 'price_3', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_test_d', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T15i failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_d, 'idem-r3-d-exp2', 'immediate_paid', 'price_3', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_test_d', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T15j failed: %', v_res; END IF;

  -- Fresh key reserves cleanly after genuine expiry.
  v_res := public.service_reserve_checkout_attempt(v_uid_d, 'idem-r3-d-exp3', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_test_d', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T15k failed: %', v_res; END IF;

  -- T16: Complete terminal replays (both K1 & K2 + changed terms) and R3-03 durable reconciliation recovery.
  -- 16a: provider_canceled (B1)
  v_res := public.service_reserve_checkout_attempt(v_uid_b, 'idem-r3-b-k2', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_existing_b', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_open_attempt' THEN RAISE EXCEPTION 'T16a1 failed: %', v_res; END IF;
  v_res := public.service_transition_checkout_attempt(v_uid_b, v_attempt_b1, 'provider_dispatching', 'provider_canceled', NULL, 'cus_existing_b');
  IF v_res->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16a2 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_b, 'idem-r3-b-k1', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_existing_b', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency' OR (v_res->>'terminal')::boolean IS DISTINCT FROM TRUE OR (v_res->'attempt'->>'status') IS DISTINCT FROM 'provider_canceled' OR (v_res->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_b1 OR (v_res->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_b1 OR (v_res->'attempt'->>'consent_terms_version') IS DISTINCT FROM 'terms-v1' OR (v_res->'attempt'->>'consented_at')::timestamptz IS DISTINCT FROM v_consented_at_b1 THEN RAISE EXCEPTION 'T16a3 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_b, 'idem-r3-b-k2', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_existing_b', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency' OR (v_res->>'terminal')::boolean IS DISTINCT FROM TRUE OR (v_res->'attempt'->>'status') IS DISTINCT FROM 'provider_canceled' OR (v_res->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_b1 OR (v_res->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_b1 OR (v_res->'attempt'->>'consent_terms_version') IS DISTINCT FROM 'terms-v1' OR (v_res->'attempt'->>'consented_at')::timestamptz IS DISTINCT FROM v_consented_at_b1 THEN RAISE EXCEPTION 'T16a4 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_b, 'idem-r3-b-k1', 'immediate_paid', 'price_9', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_existing_b', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T16a5 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_b, 'idem-r3-b-k2', 'immediate_paid', 'price_9', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_existing_b', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T16a6 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_b, 'idem-r3-b-k3', 'immediate_paid', 'price_2', 'usd', 1500, 'month', 0, TRUE, 'terms-v1', 'cus_existing_b', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16a7 failed: %', v_res; END IF;
  v_attempt_b2 := (v_res->'attempt'->>'id')::uuid;
  v_res := public.service_transition_checkout_attempt(v_uid_b, v_attempt_b1, 'provider_canceled', 'provider_expired', NULL, 'cus_existing_b');
  IF v_res->>'outcome' IS DISTINCT FROM 'already_closed' THEN RAISE EXCEPTION 'T16a8 failed: %', v_res; END IF;
  IF (public.service_get_open_checkout_attempt(v_uid_b)->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_b2 THEN RAISE EXCEPTION 'T16a9 failed'; END IF;

  -- 16b: creation_failed (E1) with both K1 & K2 + changed terms.
  v_res := public.service_reserve_checkout_attempt(v_uid_e, 'idem-r3-e-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_e', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16b1 failed: %', v_res; END IF;
  v_attempt_e1 := (v_res->'attempt'->>'id')::uuid;
  v_provider_key_e1 := v_res->'attempt'->>'provider_idempotency_key';
  v_consented_at_e1 := (v_res->'attempt'->>'consented_at')::timestamptz;
  v_res := public.service_reserve_checkout_attempt(v_uid_e, 'idem-r3-e-k2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_e', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_open_attempt' THEN RAISE EXCEPTION 'T16b2 failed: %', v_res; END IF;
  v_res := public.service_mark_checkout_dispatching(v_uid_e, v_attempt_e1, 'cus_test_e');
  IF v_res->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16b3 failed: %', v_res; END IF;
  v_res := public.service_transition_checkout_attempt(v_uid_e, v_attempt_e1, 'provider_dispatching', 'creation_failed', NULL, 'cus_test_e');
  IF v_res->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16b4 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_e, 'idem-r3-e-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_e', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency' OR (v_res->>'terminal')::boolean IS DISTINCT FROM TRUE OR (v_res->'attempt'->>'status') IS DISTINCT FROM 'creation_failed' OR (v_res->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_e1 OR (v_res->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_e1 OR (v_res->'attempt'->>'consent_terms_version') IS DISTINCT FROM 'terms-v1' OR (v_res->'attempt'->>'consented_at')::timestamptz IS DISTINCT FROM v_consented_at_e1 THEN RAISE EXCEPTION 'T16b5 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_e, 'idem-r3-e-k2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_e', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency' OR (v_res->>'terminal')::boolean IS DISTINCT FROM TRUE OR (v_res->'attempt'->>'status') IS DISTINCT FROM 'creation_failed' OR (v_res->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_e1 OR (v_res->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_e1 OR (v_res->'attempt'->>'consent_terms_version') IS DISTINCT FROM 'terms-v1' OR (v_res->'attempt'->>'consented_at')::timestamptz IS DISTINCT FROM v_consented_at_e1 THEN RAISE EXCEPTION 'T16b6 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_e, 'idem-r3-e-k1', 'trial_14d_to_paid', 'price_2', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_e', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T16b7 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_e, 'idem-r3-e-k2', 'trial_14d_to_paid', 'price_2', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_e', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T16b8 failed: %', v_res; END IF;

  -- 16c: provider_expired (F1) + superseded_by_completion (F2) with BOTH K1 & K2 replays.
  v_res := public.service_reserve_checkout_attempt(v_uid_f, 'idem-r3-f-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_f', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16c1 failed: %', v_res; END IF;
  v_attempt_f1 := (v_res->'attempt'->>'id')::uuid;
  v_provider_key_f1 := v_res->'attempt'->>'provider_idempotency_key';
  v_consented_at_f1 := (v_res->'attempt'->>'consented_at')::timestamptz;
  v_res := public.service_reserve_checkout_attempt(v_uid_f, 'idem-r3-f-k1b', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_f', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_open_attempt' THEN RAISE EXCEPTION 'T16c2 failed: %', v_res; END IF;
  v_res := public.service_mark_checkout_dispatching(v_uid_f, v_attempt_f1, 'cus_test_f');
  IF v_res->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16c3 failed: %', v_res; END IF;
  v_res := public.service_bind_checkout_session(v_uid_f, v_attempt_f1, 'cs_r3_f1', 'cus_test_f');
  IF v_res->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16c4 failed: %', v_res; END IF;
  v_res := public.service_transition_checkout_attempt(v_uid_f, v_attempt_f1, 'session_created', 'provider_expired', 'cs_r3_f1', 'cus_test_f');
  IF v_res->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16c5 failed: %', v_res; END IF;
  -- Verify BOTH keys on provider_expired before late completion.
  v_res := public.service_reserve_checkout_attempt(v_uid_f, 'idem-r3-f-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_f', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency' OR (v_res->>'terminal')::boolean IS DISTINCT FROM TRUE OR (v_res->'attempt'->>'status') IS DISTINCT FROM 'provider_expired' OR (v_res->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_f1 OR (v_res->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_f1 OR (v_res->'attempt'->>'consent_terms_version') IS DISTINCT FROM 'terms-v1' OR (v_res->'attempt'->>'consented_at')::timestamptz IS DISTINCT FROM v_consented_at_f1 THEN RAISE EXCEPTION 'T16c6 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_f, 'idem-r3-f-k1b', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_f', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency' OR (v_res->>'terminal')::boolean IS DISTINCT FROM TRUE OR (v_res->'attempt'->>'status') IS DISTINCT FROM 'provider_expired' OR (v_res->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_f1 OR (v_res->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_f1 OR (v_res->'attempt'->>'consent_terms_version') IS DISTINCT FROM 'terms-v1' OR (v_res->'attempt'->>'consented_at')::timestamptz IS DISTINCT FROM v_consented_at_f1 THEN RAISE EXCEPTION 'T16c7 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_f, 'idem-r3-f-k1', 'trial_14d_to_paid', 'price_9', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_f', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T16c8a failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_f, 'idem-r3-f-k1b', 'trial_14d_to_paid', 'price_9', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_f', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T16c8b failed: %', v_res; END IF;

  -- Create undispatched replacement F2 with two keys (k2a, k2b), then late-complete F1.
  v_res := public.service_reserve_checkout_attempt(v_uid_f, 'idem-r3-f-k2a', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_f', 1800, v_attempt_f1);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16c9 failed: %', v_res; END IF;
  v_attempt_f2 := (v_res->'attempt'->>'id')::uuid;
  v_provider_key_f2 := v_res->'attempt'->>'provider_idempotency_key';
  v_consented_at_f2 := (v_res->'attempt'->>'consented_at')::timestamptz;
  v_res := public.service_reserve_checkout_attempt(v_uid_f, 'idem-r3-f-k2b', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_f', 1800, v_attempt_f1);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_open_attempt' THEN RAISE EXCEPTION 'T16c10 failed: %', v_res; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_f, 'cs_r3_f1', 'cus_test_f');
  IF v_res->>'outcome' IS DISTINCT FROM 'completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM FALSE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'none'
     OR (v_res->>'superseded_attempt_id')::uuid IS DISTINCT FROM v_attempt_f2 THEN
    RAISE EXCEPTION 'T16c11 failed: %', v_res;
  END IF;
  v_res := public.service_mark_checkout_dispatching(v_uid_f, v_attempt_f2, 'cus_test_f');
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_transition' THEN RAISE EXCEPTION 'T16c12 failed: %', v_res; END IF;
  -- Verify BOTH keys on superseded_by_completion + changed terms.
  v_res := public.service_reserve_checkout_attempt(v_uid_f, 'idem-r3-f-k2a', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_f', 1800, v_attempt_f1);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency' OR (v_res->>'terminal')::boolean IS DISTINCT FROM TRUE OR (v_res->'attempt'->>'status') IS DISTINCT FROM 'superseded_by_completion' OR (v_res->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_f2 OR (v_res->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_f2 OR (v_res->'attempt'->>'consent_terms_version') IS DISTINCT FROM 'terms-v1' OR (v_res->'attempt'->>'consented_at')::timestamptz IS DISTINCT FROM v_consented_at_f2 THEN RAISE EXCEPTION 'T16c13 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_f, 'idem-r3-f-k2b', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_f', 1800, v_attempt_f1);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency' OR (v_res->>'terminal')::boolean IS DISTINCT FROM TRUE OR (v_res->'attempt'->>'status') IS DISTINCT FROM 'superseded_by_completion' OR (v_res->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_f2 OR (v_res->'attempt'->>'provider_idempotency_key') IS DISTINCT FROM v_provider_key_f2 OR (v_res->'attempt'->>'consent_terms_version') IS DISTINCT FROM 'terms-v1' OR (v_res->'attempt'->>'consented_at')::timestamptz IS DISTINCT FROM v_consented_at_f2 THEN RAISE EXCEPTION 'T16c14 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_f, 'idem-r3-f-k2a', 'trial_14d_to_paid', 'price_9', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_f', 1800, v_attempt_f1);
  IF v_res->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T16c15 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_f, 'idem-r3-f-k2b', 'trial_14d_to_paid', 'price_9', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_f', 1800, v_attempt_f1);
  IF v_res->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T16c16 failed: %', v_res; END IF;

  -- 16d (R3-03): Durable reconciliation recovery across lost response, delayed bind, resolution, and future activity (G).
  v_res := public.service_reserve_checkout_attempt(v_uid_g, 'idem-r3-g-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_g', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16d1 failed: %', v_res; END IF;
  v_attempt_g1 := (v_res->'attempt'->>'id')::uuid;
  v_res := public.service_mark_checkout_dispatching(v_uid_g, v_attempt_g1, 'cus_test_g');
  IF v_res->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16d2 failed: %', v_res; END IF;
  v_res := public.service_bind_checkout_session(v_uid_g, v_attempt_g1, 'cs_r3_g1', 'cus_test_g');
  IF v_res->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16d3 failed: %', v_res; END IF;
  v_res := public.service_transition_checkout_attempt(v_uid_g, v_attempt_g1, 'session_created', 'provider_expired', 'cs_r3_g1', 'cus_test_g');
  IF v_res->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16d4 failed: %', v_res; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_g, 'idem-r3-g-k2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_g', 1800, v_attempt_g1);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16d5 failed: %', v_res; END IF;
  v_attempt_g2 := (v_res->'attempt'->>'id')::uuid;
  v_res := public.service_mark_checkout_dispatching(v_uid_g, v_attempt_g2, 'cus_test_g');
  IF v_res->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16d6 failed: %', v_res; END IF;

  -- First completion reports unresolved conflict with G2 (response assumed lost).
  v_res := public.service_complete_checkout_attempt(v_uid_g, 'cs_r3_g1', 'cus_test_g');
  IF v_res->>'outcome' IS DISTINCT FROM 'completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'unresolved'
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_g2
     OR v_res->>'conflicting_session_id' IS NOT NULL THEN
    RAISE EXCEPTION 'T16d7 failed: %', v_res;
  END IF;

  -- Duplicate delivery #1 recovers exact unresolved warning & G2 identity.
  v_res := public.service_complete_checkout_attempt(v_uid_g, 'cs_r3_g1', 'cus_test_g');
  IF v_res->>'outcome' IS DISTINCT FROM 'already_completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'unresolved'
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_g2 THEN
    RAISE EXCEPTION 'T16d8 failed: %', v_res;
  END IF;

  -- Delayed G2 session bind shows up on duplicate delivery #2.
  v_res := public.service_bind_checkout_session(v_uid_g, v_attempt_g2, 'cs_r3_g2', 'cus_test_g');
  IF v_res->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16d9 failed: %', v_res; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_g, 'cs_r3_g1', 'cus_test_g');
  IF v_res->>'outcome' IS DISTINCT FROM 'already_completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'unresolved'
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_g2
     OR v_res->>'conflicting_session_id' IS DISTINCT FROM 'cs_r3_g2' THEN
    RAISE EXCEPTION 'T16d10 failed: %', v_res;
  END IF;

  -- G2 resolves via provider_canceled; duplicate delivery #3 reports resolved; future G3 never linked.
  v_res := public.service_transition_checkout_attempt(v_uid_g, v_attempt_g2, 'session_created', 'provider_canceled', 'cs_r3_g2', 'cus_test_g');
  IF v_res->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16d11 failed: %', v_res; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_g, 'cs_r3_g1', 'cus_test_g');
  IF v_res->>'outcome' IS DISTINCT FROM 'already_completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM FALSE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'resolved'
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_g2
     OR v_res->>'conflicting_attempt_status' IS DISTINCT FROM 'provider_canceled' THEN
    RAISE EXCEPTION 'T16d12 failed: %', v_res;
  END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_g, 'idem-r3-g-k3', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_g', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16d13 failed: %', v_res; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_g, 'cs_r3_g1', 'cus_test_g');
  IF (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_g2
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'resolved' THEN
    RAISE EXCEPTION 'T16d14 failed: unrelated G3 leaked into G1 reconciliation: %', v_res;
  END IF;

  -- 16e: Separate fixture verifying provider_expired resolution (I) and duplicate_completed (J).
  v_res := public.service_reserve_checkout_attempt(v_uid_i, 'idem-r3-i-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_i', 1800);
  v_attempt_i1 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_i, v_attempt_i1, 'cus_test_i'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16e1 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_i, v_attempt_i1, 'cs_r3_i1', 'cus_test_i'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16e2 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_i, v_attempt_i1, 'session_created', 'provider_expired', 'cs_r3_i1', 'cus_test_i'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16e3 failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_i, 'idem-r3-i-k2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_i', 1800, v_attempt_i1);
  v_attempt_i2 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_i, v_attempt_i2, 'cus_test_i'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16e4 failed'; END IF;
  IF (public.service_complete_checkout_attempt(v_uid_i, 'cs_r3_i1', 'cus_test_i'))->>'reconciliation_status' IS DISTINCT FROM 'unresolved' THEN RAISE EXCEPTION 'T16e5 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_i, v_attempt_i2, 'provider_dispatching', 'provider_expired', NULL, 'cus_test_i'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16e6 failed'; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_i, 'cs_r3_i1', 'cus_test_i');
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'resolved' OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM FALSE THEN RAISE EXCEPTION 'T16e7 failed: %', v_res; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_j, 'idem-r3-j-k1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_j', 1800);
  v_attempt_j1 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_j, v_attempt_j1, 'cus_test_j'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16e8 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_j, v_attempt_j1, 'cs_r3_j1', 'cus_test_j'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16e9 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_j, v_attempt_j1, 'session_created', 'provider_expired', 'cs_r3_j1', 'cus_test_j'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16e10 failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_j, 'idem-r3-j-k2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_j', 1800, v_attempt_j1);
  v_attempt_j2 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_j, v_attempt_j2, 'cus_test_j'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16e11 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_j, v_attempt_j2, 'cs_r3_j2', 'cus_test_j'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16e12 failed'; END IF;
  IF (public.service_complete_checkout_attempt(v_uid_j, 'cs_r3_j1', 'cus_test_j'))->>'reconciliation_status' IS DISTINCT FROM 'unresolved' THEN RAISE EXCEPTION 'T16e13 failed'; END IF;
  IF (public.service_complete_checkout_attempt(v_uid_j, 'cs_r3_j2', 'cus_test_j'))->>'outcome' IS DISTINCT FROM 'completed' THEN RAISE EXCEPTION 'T16e14 failed'; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_j, 'cs_r3_j1', 'cus_test_j');
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed' OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE THEN RAISE EXCEPTION 'T16e15 failed: %', v_res; END IF;

  -- T16f (R4 — UNEXECUTED): Reverse completion order (G2 completes BEFORE G1), lost response, redelivery, and unrelated G3 isolation.
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  VALUES
    (v_uid_k, 'chk-r4-k@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_l, 'chk-r4-l@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_m, 'chk-r4-m@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_n, 'chk-r4-n@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')
  ON CONFLICT (id) DO NOTHING;

  v_res := public.service_reserve_checkout_attempt(v_uid_k, 'idem-r4-k-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_k', 1800);
  v_attempt_k1 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_k, v_attempt_k1, 'cus_r4_k'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16f1 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_k, v_attempt_k1, 'cs_r4_rev_g1', 'cus_r4_k'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16f2 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_k, v_attempt_k1, 'session_created', 'provider_expired', 'cs_r4_rev_g1', 'cus_r4_k'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16f3 failed'; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_k, 'idem-r4-k-2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_k', 1800, v_attempt_k1);
  v_attempt_k2 := (v_res->'attempt'->>'id')::uuid;
  IF (v_res->'attempt'->>'replaces_attempt_id')::uuid IS DISTINCT FROM v_attempt_k1 THEN RAISE EXCEPTION 'T16f4 failed: %', v_res; END IF;
  IF (public.service_mark_checkout_dispatching(v_uid_k, v_attempt_k2, 'cus_r4_k'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16f5 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_k, v_attempt_k2, 'cs_r4_rev_g2', 'cus_r4_k'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16f6 failed'; END IF;

  v_res := public.service_complete_checkout_attempt(v_uid_k, 'cs_r4_rev_g2', 'cus_r4_k');
  IF v_res->>'outcome' IS DISTINCT FROM 'completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM FALSE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'none' THEN
    RAISE EXCEPTION 'T16f7 failed: %', v_res;
  END IF;

  -- Delayed verified completion arrives for G1 AFTER G2 completed.
  v_res := public.service_complete_checkout_attempt(v_uid_k, 'cs_r4_rev_g1', 'cus_r4_k');
  IF v_res->>'outcome' IS DISTINCT FROM 'completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_k2
     OR v_res->>'conflicting_attempt_status' IS DISTINCT FROM 'completed'
     OR v_res->>'conflicting_session_id' IS DISTINCT FROM 'cs_r4_rev_g2' THEN
    RAISE EXCEPTION 'T16f8 failed: reverse completion must immediately return duplicate_completed with G2: %', v_res;
  END IF;

  -- Verify durable symmetric link on BOTH rows.
  SELECT * INTO v_row FROM private.checkout_attempts WHERE id = v_attempt_k1;
  IF v_row.reconciliation_conflicting_attempt_id IS DISTINCT FROM v_attempt_k2 THEN RAISE EXCEPTION 'T16f9 failed'; END IF;
  SELECT * INTO v_row FROM private.checkout_attempts WHERE id = v_attempt_k2;
  IF v_row.reconciliation_conflicting_attempt_id IS DISTINCT FROM v_attempt_k1 OR v_row.replaces_attempt_id IS DISTINCT FROM v_attempt_k1 THEN RAISE EXCEPTION 'T16f10 failed'; END IF;

  -- Redeliveries of BOTH G1 and G2 preserve symmetric duplicate_completed.
  v_res := public.service_complete_checkout_attempt(v_uid_k, 'cs_r4_rev_g1', 'cus_r4_k');
  IF v_res->>'outcome' IS DISTINCT FROM 'already_completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_k2
     OR v_res->>'conflicting_session_id' IS DISTINCT FROM 'cs_r4_rev_g2' THEN
    RAISE EXCEPTION 'T16f11 failed: %', v_res;
  END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_k, 'cs_r4_rev_g2', 'cus_r4_k');
  IF v_res->>'outcome' IS DISTINCT FROM 'already_completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_k1
     OR v_res->>'conflicting_session_id' IS DISTINCT FROM 'cs_r4_rev_g1' THEN
    RAISE EXCEPTION 'T16f12 failed: %', v_res;
  END IF;

  -- Unrelated future G3 (replaces_attempt_id = NULL) never leaks into G1/G2 reconciliation.
  v_res := public.service_reserve_checkout_attempt(v_uid_k, 'idem-r4-k-3', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_k', 1800);
  v_attempt_k3 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_k, v_attempt_k3, 'cus_r4_k'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16f13 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_k, v_attempt_k3, 'cs_r4_rev_g3', 'cus_r4_k'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16f14 failed'; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_k, 'cs_r4_rev_g1', 'cus_r4_k');
  IF (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_k2 OR v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed' THEN
    RAISE EXCEPTION 'T16f15 failed: unrelated G3 leaked: %', v_res;
  END IF;
  SELECT * INTO v_row FROM private.checkout_attempts WHERE id = v_attempt_k3;
  IF v_row.status IS DISTINCT FROM 'session_created' OR v_row.replaces_attempt_id IS NOT NULL OR v_row.reconciliation_conflicting_attempt_id IS NOT NULL THEN
    RAISE EXCEPTION 'T16f16 failed: G3 was unexpectedly altered';
  END IF;

  -- T16g (R4 — UNEXECUTED): Forward order (G1 completes BEFORE G2), delayed session bind, then G2 completes.
  v_res := public.service_reserve_checkout_attempt(v_uid_l, 'idem-r4-l-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_l', 1800);
  v_attempt_l1 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_l, v_attempt_l1, 'cus_r4_l'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16g1 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_l, v_attempt_l1, 'cs_r4_fwd_g1', 'cus_r4_l'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16g2 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_l, v_attempt_l1, 'session_created', 'provider_expired', 'cs_r4_fwd_g1', 'cus_r4_l'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16g3 failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_l, 'idem-r4-l-2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_l', 1800, v_attempt_l1);
  v_attempt_l2 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_l, v_attempt_l2, 'cus_r4_l'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16g4 failed'; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_l, 'cs_r4_fwd_g1', 'cus_r4_l');
  IF v_res->>'outcome' IS DISTINCT FROM 'completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'unresolved'
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_l2
     OR v_res->>'conflicting_session_id' IS NOT NULL THEN
    RAISE EXCEPTION 'T16g5 failed: %', v_res;
  END IF;
  IF (public.service_bind_checkout_session(v_uid_l, v_attempt_l2, 'cs_r4_fwd_g2', 'cus_r4_l'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16g6 failed'; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_l, 'cs_r4_fwd_g1', 'cus_r4_l');
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'unresolved' OR v_res->>'conflicting_session_id' IS DISTINCT FROM 'cs_r4_fwd_g2' THEN RAISE EXCEPTION 'T16g7 failed: %', v_res; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_l, 'cs_r4_fwd_g2', 'cus_r4_l');
  IF v_res->>'outcome' IS DISTINCT FROM 'completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_l1
     OR v_res->>'conflicting_session_id' IS DISTINCT FROM 'cs_r4_fwd_g1' THEN
    RAISE EXCEPTION 'T16g8 failed: %', v_res;
  END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_l, 'cs_r4_fwd_g1', 'cus_r4_l');
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed' OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_l2 THEN RAISE EXCEPTION 'T16g9 failed: %', v_res; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_l, 'cs_r4_fwd_g2', 'cus_r4_l');
  IF v_res->>'outcome' IS DISTINCT FROM 'already_completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_l1
     OR v_res->>'conflicting_session_id' IS DISTINCT FROM 'cs_r4_fwd_g1'
     OR jsonb_array_length(COALESCE(v_res->'duplicate_completed_attempts', '[]'::jsonb)) <> 1 THEN
    RAISE EXCEPTION 'T16g10 failed: missing G2 replay verification: %', v_res;
  END IF;

  -- T16h (R4 — UNEXECUTED): Intermediate failed and expired replacements (M1 <- M2a creation_failed <- M2b provider_expired <- M2c completed).
  v_res := public.service_reserve_checkout_attempt(v_uid_m, 'idem-r4-m-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_m', 1800);
  v_attempt_m1 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_m, v_attempt_m1, 'cus_r4_m'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16h1 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_m, v_attempt_m1, 'cs_r4_chain_m1', 'cus_r4_m'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16h2 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_m, v_attempt_m1, 'session_created', 'provider_expired', 'cs_r4_chain_m1', 'cus_r4_m'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16h3 failed'; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_m, 'idem-r4-m-2a', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_m', 1800, v_attempt_m1);
  v_attempt_m2a := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_m, v_attempt_m2a, 'cus_r4_m'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16h4 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_m, v_attempt_m2a, 'provider_dispatching', 'creation_failed', NULL, 'cus_r4_m'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16h5 failed'; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_m, 'idem-r4-m-2b', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_m', 1800, v_attempt_m2a);
  v_attempt_m2b := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_m, v_attempt_m2b, 'cus_r4_m'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16h6 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_m, v_attempt_m2b, 'cs_r4_chain_m2b', 'cus_r4_m'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16h7 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_m, v_attempt_m2b, 'session_created', 'provider_expired', 'cs_r4_chain_m2b', 'cus_r4_m'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16h8 failed'; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_m, 'idem-r4-m-2c', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_m', 1800, v_attempt_m2b);
  v_attempt_m2c := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_m, v_attempt_m2c, 'cus_r4_m'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16h9 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_m, v_attempt_m2c, 'cs_r4_chain_m2c', 'cus_r4_m'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16h10 failed'; END IF;
  IF (public.service_complete_checkout_attempt(v_uid_m, 'cs_r4_chain_m2c', 'cus_r4_m'))->>'outcome' IS DISTINCT FROM 'completed' THEN RAISE EXCEPTION 'T16h11 failed'; END IF;

  v_res := public.service_complete_checkout_attempt(v_uid_m, 'cs_r4_chain_m1', 'cus_r4_m');
  IF v_res->>'outcome' IS DISTINCT FROM 'completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_m2c
     OR v_res->>'conflicting_session_id' IS DISTINCT FROM 'cs_r4_chain_m2c' THEN
    RAISE EXCEPTION 'T16h12 failed: chain traversal missed M2c: %', v_res;
  END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_m, 'cs_r4_chain_m2c', 'cus_r4_m');
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_m1 THEN
    RAISE EXCEPTION 'T16h13 failed: %', v_res;
  END IF;

  -- T16i (R5 — UNEXECUTED): Replacement validation & immutability using clean dedicated fixtures (no blocking open attempt).
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  VALUES
    (v_uid_p, 'chk-r5-p@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_q, 'chk-r5-q@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_r5_a, 'chk-r5-a@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_r5_b, 'chk-r5-b@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_r5_c, 'chk-r5-c@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_r5_d, 'chk-r5-d@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')
  ON CONFLICT (id) DO NOTHING;

  -- Clean fixture P: completed parent (no open attempt) -> replaced_attempt_not_replaceable.
  v_res := public.service_reserve_checkout_attempt(v_uid_p, 'idem-r5-p-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_p', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16i_p1 failed: %', v_res; END IF;
  v_attempt_p1 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_p, v_attempt_p1, 'cus_r5_p'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16i_p2 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_p, v_attempt_p1, 'cs_r5_p1', 'cus_r5_p'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16i_p3 failed'; END IF;
  IF (public.service_complete_checkout_attempt(v_uid_p, 'cs_r5_p1', 'cus_r5_p'))->>'outcome' IS DISTINCT FROM 'completed' THEN RAISE EXCEPTION 'T16i_p4 failed'; END IF;

  -- Clean fixture Q: replaceable closed parent (provider_expired) with closed successor (creation_failed) -> replaced_attempt_already_replaced.
  v_res := public.service_reserve_checkout_attempt(v_uid_q, 'idem-r5-q-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_q', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16i_q1 failed: %', v_res; END IF;
  v_attempt_q1 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_q, v_attempt_q1, 'cus_r5_q'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16i_q2 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_q, v_attempt_q1, 'cs_r5_q1', 'cus_r5_q'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16i_q3 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_q, v_attempt_q1, 'session_created', 'provider_expired', 'cs_r5_q1', 'cus_r5_q'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16i_q4 failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_q, 'idem-r5-q-2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_q', 1800, v_attempt_q1);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16i_q5 failed: %', v_res; END IF;
  IF (public.service_mark_checkout_dispatching(v_uid_q, (v_res->'attempt'->>'id')::uuid, 'cus_r5_q'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16i_q6 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_q, (v_res->'attempt'->>'id')::uuid, 'provider_dispatching', 'creation_failed', NULL, 'cus_r5_q'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16i_q7 failed'; END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id), '[]'::jsonb) INTO v_att_before FROM private.checkout_attempts a;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id), '[]'::jsonb) INTO v_key_before FROM private.checkout_attempt_request_keys k;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id), '[]'::jsonb) INTO v_cus_before FROM private.checkout_customer_links c;

  IF (public.service_reserve_checkout_attempt(v_uid_n, 'idem-r4-rej-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_rej_1', 1800, '00000000-0000-4000-8000-00000000ffff'))->>'outcome' IS DISTINCT FROM 'replaced_attempt_not_found' THEN RAISE EXCEPTION 'T16i1 failed'; END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_n, 'idem-r4-rej-2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_rej_2', 1800, v_attempt_k1))->>'outcome' IS DISTINCT FROM 'replaced_attempt_owner_mismatch' THEN RAISE EXCEPTION 'T16i2 failed'; END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_p, 'idem-r4-rej-3', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_p', 1800, v_attempt_p1))->>'outcome' IS DISTINCT FROM 'replaced_attempt_not_replaceable' THEN RAISE EXCEPTION 'T16i3 failed'; END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_q, 'idem-r4-rej-4', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_q', 1800, v_attempt_q1))->>'outcome' IS DISTINCT FROM 'replaced_attempt_already_replaced' THEN RAISE EXCEPTION 'T16i4 failed'; END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_k, 'idem-r4-k-2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_k', 1800, NULL))->>'outcome' IS DISTINCT FROM 'idempotency_terms_mismatch' THEN RAISE EXCEPTION 'T16i5 failed'; END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id), '[]'::jsonb) INTO v_att_after FROM private.checkout_attempts a;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id), '[]'::jsonb) INTO v_key_after FROM private.checkout_attempt_request_keys k;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id), '[]'::jsonb) INTO v_cus_after FROM private.checkout_customer_links c;
  IF v_att_after IS DISTINCT FROM v_att_before OR v_key_after IS DISTINCT FROM v_key_before OR v_cus_after IS DISTINCT FROM v_cus_before THEN
    RAISE EXCEPTION 'T16i6 failed: rejected replacement mutated evidence tables';
  END IF;

  v_denied := FALSE;
  BEGIN UPDATE private.checkout_attempts SET replaces_attempt_id = NULL WHERE id = v_attempt_k2; EXCEPTION WHEN check_violation THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T16i7 failed: replaces_attempt_id was mutable'; END IF;

  -- T16k (R5A Package B — UNEXECUTED): 3-attempt chain A <- B <- C (both A & B complete while C is live, canceled, and expired; independent purchase excluded).
  v_res := public.service_reserve_checkout_attempt(v_uid_r5_a, 'idem-r5-a-ind', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_a', 1800, NULL);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16k0a failed: %', v_res; END IF;
  v_attempt_r5_a_ind := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5_a, v_attempt_r5_a_ind, 'cus_r5_a'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16k0b failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5_a, v_attempt_r5_a_ind, 'cs_r5_a_ind', 'cus_r5_a'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16k0c failed'; END IF;
  IF (public.service_complete_checkout_attempt(v_uid_r5_a, 'cs_r5_a_ind', 'cus_r5_a'))->>'outcome' IS DISTINCT FROM 'completed' THEN RAISE EXCEPTION 'T16k0d failed'; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_r5_a, 'idem-r5-a-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_a', 1800);
  v_attempt_r5_a1 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5_a, v_attempt_r5_a1, 'cus_r5_a'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16k1 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5_a, v_attempt_r5_a1, 'cs_r5_a1', 'cus_r5_a'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16k2 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_r5_a, v_attempt_r5_a1, 'session_created', 'provider_expired', 'cs_r5_a1', 'cus_r5_a'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16k3 failed'; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_r5_a, 'idem-r5-a-2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_a', 1800, v_attempt_r5_a1);
  v_attempt_r5_a2 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5_a, v_attempt_r5_a2, 'cus_r5_a'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16k4 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5_a, v_attempt_r5_a2, 'cs_r5_a2', 'cus_r5_a'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16k5 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_r5_a, v_attempt_r5_a2, 'session_created', 'provider_expired', 'cs_r5_a2', 'cus_r5_a'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16k6 failed'; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_r5_a, 'idem-r5-a-3', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_a', 1800, v_attempt_r5_a2);
  v_attempt_r5_a3 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5_a, v_attempt_r5_a3, 'cus_r5_a'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16k7 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5_a, v_attempt_r5_a3, 'cs_r5_a3', 'cus_r5_a'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16k8 failed'; END IF;

  -- Complete A late (links to live C as unresolved), then complete B late (surfaces A duplicate AND live C).
  v_res := public.service_complete_checkout_attempt(v_uid_r5_a, 'cs_r5_a1', 'cus_r5_a');
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'unresolved' OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_r5_a3 THEN RAISE EXCEPTION 'T16k9 failed: %', v_res; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_r5_a, 'cs_r5_a2', 'cus_r5_a');
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_r5_a1
     OR (v_res->>'conflicting_session_id') IS DISTINCT FROM 'cs_r5_a1'
     OR jsonb_array_length(COALESCE(v_res->'duplicate_completed_attempts', '[]'::jsonb)) <> 1
     OR jsonb_array_length(COALESCE(v_res->'unresolved_dispatched_attempts', '[]'::jsonb)) <> 1 THEN
    RAISE EXCEPTION 'T16k10 failed: %', v_res;
  END IF;
  SELECT pg_catalog.array_agg(e->>'attempt_id' ORDER BY e->>'attempt_id'),
         pg_catalog.array_agg(e->>'stripe_checkout_session_id' ORDER BY e->>'stripe_checkout_session_id')
  INTO v_ids, v_sessions
  FROM pg_catalog.jsonb_array_elements(v_res->'duplicate_completed_attempts') e;
  IF v_ids IS DISTINCT FROM ARRAY[v_attempt_r5_a1::text] OR v_sessions IS DISTINCT FROM ARRAY['cs_r5_a1'] THEN
    RAISE EXCEPTION 'T16k10b failed: exact duplicate set mismatch: ids=% sessions=%', v_ids, v_sessions;
  END IF;
  -- Replay A while C is still live: A MUST report duplicate_completed with exact B AND unresolved C (excluding self & independent purchase).
  v_res := public.service_complete_checkout_attempt(v_uid_r5_a, 'cs_r5_a1', 'cus_r5_a');
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_r5_a2
     OR (v_res->>'conflicting_session_id') IS DISTINCT FROM 'cs_r5_a2'
     OR jsonb_array_length(COALESCE(v_res->'duplicate_completed_attempts', '[]'::jsonb)) <> 1
     OR jsonb_array_length(COALESCE(v_res->'unresolved_dispatched_attempts', '[]'::jsonb)) <> 1 THEN
    RAISE EXCEPTION 'T16k11 failed: %', v_res;
  END IF;
  -- Cancel C with exact session; BOTH A and B replays MUST STILL report duplicate_completed (never resolved/false).
  IF (public.service_transition_checkout_attempt(v_uid_r5_a, v_attempt_r5_a3, 'session_created', 'provider_canceled', 'cs_r5_a3', 'cus_r5_a'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16k12 failed'; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_r5_a, 'cs_r5_a1', 'cus_r5_a');
  SELECT pg_catalog.array_agg(e->>'attempt_id' ORDER BY e->>'attempt_id'),
         pg_catalog.array_agg(e->>'stripe_checkout_session_id' ORDER BY e->>'stripe_checkout_session_id')
  INTO v_ids, v_sessions
  FROM pg_catalog.jsonb_array_elements(v_res->'duplicate_completed_attempts') e;
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR jsonb_array_length(COALESCE(v_res->'unresolved_dispatched_attempts', '[]'::jsonb)) <> 0
     OR v_ids IS DISTINCT FROM ARRAY[v_attempt_r5_a2::text]
     OR v_sessions IS DISTINCT FROM ARRAY['cs_r5_a2'] THEN
    RAISE EXCEPTION 'T16k13 failed: %', v_res;
  END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_r5_a, 'cs_r5_a2', 'cus_r5_a');
  SELECT pg_catalog.array_agg(e->>'attempt_id' ORDER BY e->>'attempt_id'),
         pg_catalog.array_agg(e->>'stripe_checkout_session_id' ORDER BY e->>'stripe_checkout_session_id')
  INTO v_ids, v_sessions
  FROM pg_catalog.jsonb_array_elements(v_res->'duplicate_completed_attempts') e;
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM TRUE
     OR jsonb_array_length(COALESCE(v_res->'unresolved_dispatched_attempts', '[]'::jsonb)) <> 0
     OR v_ids IS DISTINCT FROM ARRAY[v_attempt_r5_a1::text]
     OR v_sessions IS DISTINCT FROM ARRAY['cs_r5_a1'] THEN
    RAISE EXCEPTION 'T16k14 failed: %', v_res;
  END IF;

  -- Separate 3-way completion fixture (B1, B2, B3 all complete + independent purchase excluded): every replay returns EXACTLY the other 2 completed attempts and sessions.
  v_res := public.service_reserve_checkout_attempt(v_uid_r5_b, 'idem-r5-b-ind', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_b', 1800, NULL);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16k14a failed: %', v_res; END IF;
  v_attempt_r5_b_ind := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5_b, v_attempt_r5_b_ind, 'cus_r5_b'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16k14b failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5_b, v_attempt_r5_b_ind, 'cs_r5_b_ind', 'cus_r5_b'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16k14c failed'; END IF;
  IF (public.service_complete_checkout_attempt(v_uid_r5_b, 'cs_r5_b_ind', 'cus_r5_b'))->>'outcome' IS DISTINCT FROM 'completed' THEN RAISE EXCEPTION 'T16k14d failed'; END IF;

  v_res := public.service_reserve_checkout_attempt(v_uid_r5_b, 'idem-r5-b-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_b', 1800);
  v_attempt_r5_b1 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5_b, v_attempt_r5_b1, 'cus_r5_b'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16k15 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5_b, v_attempt_r5_b1, 'cs_r5_b1', 'cus_r5_b'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16k16 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_r5_b, v_attempt_r5_b1, 'session_created', 'provider_expired', 'cs_r5_b1', 'cus_r5_b'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16k17 failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_r5_b, 'idem-r5-b-2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_b', 1800, v_attempt_r5_b1);
  v_attempt_r5_b2 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5_b, v_attempt_r5_b2, 'cus_r5_b'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16k18 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5_b, v_attempt_r5_b2, 'cs_r5_b2', 'cus_r5_b'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16k19 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_r5_b, v_attempt_r5_b2, 'session_created', 'provider_expired', 'cs_r5_b2', 'cus_r5_b'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16k20 failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_r5_b, 'idem-r5-b-3', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_b', 1800, v_attempt_r5_b2);
  v_attempt_r5_b3 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5_b, v_attempt_r5_b3, 'cus_r5_b'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16k21 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5_b, v_attempt_r5_b3, 'cs_r5_b3', 'cus_r5_b'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16k22 failed'; END IF;
  IF (public.service_complete_checkout_attempt(v_uid_r5_b, 'cs_r5_b1', 'cus_r5_b'))->>'outcome' IS DISTINCT FROM 'completed' THEN RAISE EXCEPTION 'T16k23 failed'; END IF;
  IF (public.service_complete_checkout_attempt(v_uid_r5_b, 'cs_r5_b2', 'cus_r5_b'))->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed' THEN RAISE EXCEPTION 'T16k24 failed'; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_r5_b, 'cs_r5_b3', 'cus_r5_b');
  SELECT pg_catalog.array_agg(e->>'attempt_id' ORDER BY e->>'attempt_id'),
         pg_catalog.array_agg(e->>'stripe_checkout_session_id' ORDER BY e->>'stripe_checkout_session_id')
  INTO v_ids, v_sessions
  FROM pg_catalog.jsonb_array_elements(v_res->'duplicate_completed_attempts') e;
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR jsonb_array_length(COALESCE(v_res->'duplicate_completed_attempts', '[]'::jsonb)) <> 2
     OR v_ids IS DISTINCT FROM ARRAY[LEAST(v_attempt_r5_b1::text, v_attempt_r5_b2::text), GREATEST(v_attempt_r5_b1::text, v_attempt_r5_b2::text)]
     OR v_sessions IS DISTINCT FROM ARRAY['cs_r5_b1', 'cs_r5_b2'] THEN
    RAISE EXCEPTION 'T16k25 failed: %', v_res;
  END IF;
  -- Replay B1: exact set {B2, B3} (excluding B1 & independent purchase).
  v_res := public.service_complete_checkout_attempt(v_uid_r5_b, 'cs_r5_b1', 'cus_r5_b');
  SELECT pg_catalog.array_agg(e->>'attempt_id' ORDER BY e->>'attempt_id'),
         pg_catalog.array_agg(e->>'stripe_checkout_session_id' ORDER BY e->>'stripe_checkout_session_id')
  INTO v_ids, v_sessions
  FROM pg_catalog.jsonb_array_elements(v_res->'duplicate_completed_attempts') e;
  IF v_ids IS DISTINCT FROM ARRAY[LEAST(v_attempt_r5_b2::text, v_attempt_r5_b3::text), GREATEST(v_attempt_r5_b2::text, v_attempt_r5_b3::text)]
     OR v_sessions IS DISTINCT FROM ARRAY['cs_r5_b2', 'cs_r5_b3'] THEN
    RAISE EXCEPTION 'T16k26 failed: B1 replay set mismatch: %', v_res;
  END IF;
  -- Replay B2: exact set {B1, B3}.
  v_res := public.service_complete_checkout_attempt(v_uid_r5_b, 'cs_r5_b2', 'cus_r5_b');
  SELECT pg_catalog.array_agg(e->>'attempt_id' ORDER BY e->>'attempt_id'),
         pg_catalog.array_agg(e->>'stripe_checkout_session_id' ORDER BY e->>'stripe_checkout_session_id')
  INTO v_ids, v_sessions
  FROM pg_catalog.jsonb_array_elements(v_res->'duplicate_completed_attempts') e;
  IF v_ids IS DISTINCT FROM ARRAY[LEAST(v_attempt_r5_b1::text, v_attempt_r5_b3::text), GREATEST(v_attempt_r5_b1::text, v_attempt_r5_b3::text)]
     OR v_sessions IS DISTINCT FROM ARRAY['cs_r5_b1', 'cs_r5_b3'] THEN
    RAISE EXCEPTION 'T16k27 failed: B2 replay set mismatch: %', v_res;
  END IF;
  -- Replay B3: exact set {B1, B2}.
  v_res := public.service_complete_checkout_attempt(v_uid_r5_b, 'cs_r5_b3', 'cus_r5_b');
  SELECT pg_catalog.array_agg(e->>'attempt_id' ORDER BY e->>'attempt_id'),
         pg_catalog.array_agg(e->>'stripe_checkout_session_id' ORDER BY e->>'stripe_checkout_session_id')
  INTO v_ids, v_sessions
  FROM pg_catalog.jsonb_array_elements(v_res->'duplicate_completed_attempts') e;
  IF v_ids IS DISTINCT FROM ARRAY[LEAST(v_attempt_r5_b1::text, v_attempt_r5_b2::text), GREATEST(v_attempt_r5_b1::text, v_attempt_r5_b2::text)]
     OR v_sessions IS DISTINCT FROM ARRAY['cs_r5_b1', 'cs_r5_b2'] THEN
    RAISE EXCEPTION 'T16k28 failed: B3 replay set mismatch: %', v_res;
  END IF;

  -- Reversed late-order 3-attempt chain (B completes late BEFORE A; then C expires via provider_expired).
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  VALUES
    (v_uid_r5a_1, 'chk-r5a-1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_r5a_2, 'chk-r5a-2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_r5a_3, 'chk-r5a-3@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_r5a_4, 'chk-r5a-4@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')
  ON CONFLICT (id) DO NOTHING;

  v_res := public.service_reserve_checkout_attempt(v_uid_r5a_3, 'idem-r5a-3-a', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_3', 1800);
  v_attempt_r5a_3a := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5a_3, v_attempt_r5a_3a, 'cus_r5a_3'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16k29a failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5a_3, v_attempt_r5a_3a, 'cs_r5a_3a', 'cus_r5a_3'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16k29b failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_r5a_3, v_attempt_r5a_3a, 'session_created', 'provider_expired', 'cs_r5a_3a', 'cus_r5a_3'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16k29c failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_r5a_3, 'idem-r5a-3-b', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_3', 1800, v_attempt_r5a_3a);
  v_attempt_r5a_3b := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5a_3, v_attempt_r5a_3b, 'cus_r5a_3'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16k29d failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5a_3, v_attempt_r5a_3b, 'cs_r5a_3b', 'cus_r5a_3'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16k29e failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_r5a_3, v_attempt_r5a_3b, 'session_created', 'provider_expired', 'cs_r5a_3b', 'cus_r5a_3'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16k29f failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_r5a_3, 'idem-r5a-3-c', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_3', 1800, v_attempt_r5a_3b);
  v_attempt_r5a_3c := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5a_3, v_attempt_r5a_3c, 'cus_r5a_3'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16k29g failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5a_3, v_attempt_r5a_3c, 'cs_r5a_3c', 'cus_r5a_3'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16k29h failed'; END IF;
  -- Late B first, then late A, then C expires.
  v_res := public.service_complete_checkout_attempt(v_uid_r5a_3, 'cs_r5a_3b', 'cus_r5a_3');
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'unresolved' OR (v_res->>'conflicting_attempt_id')::uuid IS DISTINCT FROM v_attempt_r5a_3c THEN RAISE EXCEPTION 'T16k30a failed: %', v_res; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_r5a_3, 'cs_r5a_3a', 'cus_r5a_3');
  SELECT pg_catalog.array_agg(e->>'attempt_id' ORDER BY e->>'attempt_id'),
         pg_catalog.array_agg(e->>'stripe_checkout_session_id' ORDER BY e->>'stripe_checkout_session_id')
  INTO v_ids, v_sessions
  FROM pg_catalog.jsonb_array_elements(v_res->'duplicate_completed_attempts') e;
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR v_ids IS DISTINCT FROM ARRAY[v_attempt_r5a_3b::text]
     OR v_sessions IS DISTINCT FROM ARRAY['cs_r5a_3b']
     OR jsonb_array_length(COALESCE(v_res->'unresolved_dispatched_attempts', '[]'::jsonb)) <> 1 THEN
    RAISE EXCEPTION 'T16k30b failed: %', v_res;
  END IF;
  IF (public.service_transition_checkout_attempt(v_uid_r5a_3, v_attempt_r5a_3c, 'session_created', 'provider_expired', 'cs_r5a_3c', 'cus_r5a_3'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16k30c failed'; END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_r5a_3, 'cs_r5a_3a', 'cus_r5a_3');
  SELECT pg_catalog.array_agg(e->>'attempt_id' ORDER BY e->>'attempt_id'),
         pg_catalog.array_agg(e->>'stripe_checkout_session_id' ORDER BY e->>'stripe_checkout_session_id')
  INTO v_ids, v_sessions
  FROM pg_catalog.jsonb_array_elements(v_res->'duplicate_completed_attempts') e;
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR jsonb_array_length(COALESCE(v_res->'unresolved_dispatched_attempts', '[]'::jsonb)) <> 0
     OR v_ids IS DISTINCT FROM ARRAY[v_attempt_r5a_3b::text]
     OR v_sessions IS DISTINCT FROM ARRAY['cs_r5a_3b'] THEN
    RAISE EXCEPTION 'T16k30d failed: %', v_res;
  END IF;
  v_res := public.service_complete_checkout_attempt(v_uid_r5a_3, 'cs_r5a_3b', 'cus_r5a_3');
  SELECT pg_catalog.array_agg(e->>'attempt_id' ORDER BY e->>'attempt_id'),
         pg_catalog.array_agg(e->>'stripe_checkout_session_id' ORDER BY e->>'stripe_checkout_session_id')
  INTO v_ids, v_sessions
  FROM pg_catalog.jsonb_array_elements(v_res->'duplicate_completed_attempts') e;
  IF v_res->>'reconciliation_status' IS DISTINCT FROM 'duplicate_completed'
     OR jsonb_array_length(COALESCE(v_res->'unresolved_dispatched_attempts', '[]'::jsonb)) <> 0
     OR v_ids IS DISTINCT FROM ARRAY[v_attempt_r5a_3a::text]
     OR v_sessions IS DISTINCT FROM ARRAY['cs_r5a_3a'] THEN
    RAISE EXCEPTION 'T16k30e failed: %', v_res;
  END IF;

  -- T16l (R5 Package B — UNEXECUTED): Completed chain blocks new payable replacement; independent purchase and key replay allowed.
  v_res := public.service_reserve_checkout_attempt(v_uid_r5_c, 'idem-r5-c-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_c', 1800);
  v_attempt_r5_c1 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5_c, v_attempt_r5_c1, 'cus_r5_c'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16l1 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5_c, v_attempt_r5_c1, 'cs_r5_c1', 'cus_r5_c'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16l2 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_r5_c, v_attempt_r5_c1, 'session_created', 'provider_expired', 'cs_r5_c1', 'cus_r5_c'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16l3 failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_r5_c, 'idem-r5-c-2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_c', 1800, v_attempt_r5_c1);
  v_attempt_r5_c2 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5_c, v_attempt_r5_c2, 'cus_r5_c'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16l4 failed'; END IF;
  IF (public.service_complete_checkout_attempt(v_uid_r5_c, 'cs_r5_c1', 'cus_r5_c'))->>'reconciliation_status' IS DISTINCT FROM 'unresolved' THEN RAISE EXCEPTION 'T16l5 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_r5_c, v_attempt_r5_c2, 'provider_dispatching', 'provider_expired', NULL, 'cus_r5_c'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16l6 failed'; END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id), '[]'::jsonb) INTO v_att_before FROM private.checkout_attempts a;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id), '[]'::jsonb) INTO v_key_before FROM private.checkout_attempt_request_keys k;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id), '[]'::jsonb) INTO v_cus_before FROM private.checkout_customer_links c;

  v_res := public.service_reserve_checkout_attempt(v_uid_r5_c, 'idem-r5-c-3', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_c', 1800, v_attempt_r5_c2);
  IF v_res->>'outcome' IS DISTINCT FROM 'replaced_chain_already_completed'
     OR (v_res->>'completed_attempt_id')::uuid IS DISTINCT FROM v_attempt_r5_c1 THEN
    RAISE EXCEPTION 'T16l7 failed: %', v_res;
  END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id), '[]'::jsonb) INTO v_att_after FROM private.checkout_attempts a;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id), '[]'::jsonb) INTO v_key_after FROM private.checkout_attempt_request_keys k;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id), '[]'::jsonb) INTO v_cus_after FROM private.checkout_customer_links c;
  IF v_att_after IS DISTINCT FROM v_att_before OR v_key_after IS DISTINCT FROM v_key_before OR v_cus_after IS DISTINCT FROM v_cus_before THEN
    RAISE EXCEPTION 'T16l8 failed: rejected completed-chain replacement mutated evidence';
  END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_r5_c, 'idem-r5-c-2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_c', 1800, v_attempt_r5_c1))->>'outcome' IS DISTINCT FROM 'reused_by_idempotency' THEN RAISE EXCEPTION 'T16l9 failed'; END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_r5_c, 'idem-r5-c-fresh', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_c', 1800, NULL))->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16l10 failed'; END IF;

  -- T16l Order 2 (R5A Package B — UNEXECUTED): C reserved replacing failed B BEFORE late A completes -> C superseded, dispatch blocked with zero writes.
  v_res := public.service_reserve_checkout_attempt(v_uid_r5a_4, 'idem-r5a-4-a', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_4', 1800);
  v_attempt_r5a_4a := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5a_4, v_attempt_r5a_4a, 'cus_r5a_4'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16l11 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_r5a_4, v_attempt_r5a_4a, 'cs_r5a_4a', 'cus_r5a_4'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16l12 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_r5a_4, v_attempt_r5a_4a, 'session_created', 'provider_expired', 'cs_r5a_4a', 'cus_r5a_4'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16l13 failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_r5a_4, 'idem-r5a-4-b', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_4', 1800, v_attempt_r5a_4a);
  v_attempt_r5a_4b := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_r5a_4, v_attempt_r5a_4b, 'cus_r5a_4'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16l14 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_r5a_4, v_attempt_r5a_4b, 'provider_dispatching', 'creation_failed', NULL, 'cus_r5a_4'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16l15 failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_r5a_4, 'idem-r5a-4-c', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', NULL, 1800, v_attempt_r5a_4b);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16l16 failed: %', v_res; END IF;
  v_attempt_r5a_4c := (v_res->'attempt'->>'id')::uuid;
  v_res := public.service_complete_checkout_attempt(v_uid_r5a_4, 'cs_r5a_4a', 'cus_r5a_4');
  IF v_res->>'outcome' IS DISTINCT FROM 'completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM FALSE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'none'
     OR (v_res->>'superseded_attempt_id')::uuid IS DISTINCT FROM v_attempt_r5a_4c THEN
    RAISE EXCEPTION 'T16l17 failed: %', v_res;
  END IF;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id), '[]'::jsonb) INTO v_att_before FROM private.checkout_attempts a;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id), '[]'::jsonb) INTO v_key_before FROM private.checkout_attempt_request_keys k;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id), '[]'::jsonb) INTO v_cus_before FROM private.checkout_customer_links c;
  v_res := public.service_mark_checkout_dispatching(v_uid_r5a_4, v_attempt_r5a_4c, 'cus_r5a_4_unclaimed');
  IF v_res->>'outcome' IS DISTINCT FROM 'invalid_transition'
     OR (v_res->>'attempt_id')::uuid IS DISTINCT FROM v_attempt_r5a_4c
     OR v_res->>'status' IS DISTINCT FROM 'superseded_by_completion' THEN
    RAISE EXCEPTION 'T16l18 failed: expected rejected dispatch of the superseded attempt, got %', v_res;
  END IF;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id), '[]'::jsonb) INTO v_att_after FROM private.checkout_attempts a;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id), '[]'::jsonb) INTO v_key_after FROM private.checkout_attempt_request_keys k;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id), '[]'::jsonb) INTO v_cus_after FROM private.checkout_customer_links c;
  IF v_att_after IS DISTINCT FROM v_att_before OR v_key_after IS DISTINCT FROM v_key_before OR v_cus_after IS DISTINCT FROM v_cus_before THEN
    RAISE EXCEPTION 'T16l19 failed: rejected dispatch mutated evidence';
  END IF;

  -- T16m (R5 Package C — UNEXECUTED): Rejected reservation with elapsed reserved row leaves ALL 3 tables untouched.
  INSERT INTO private.checkout_attempts (
    id, user_id, account_id_snapshot, idempotency_key, provider_idempotency_key,
    offer_type, stripe_price_id, currency, recurring_amount_minor, billing_interval,
    trial_days, consent_accepted, consent_terms_version, consented_at, terms_fingerprint,
    status, created_at, expires_at, updated_at
  )
  VALUES (
    '00000000-0000-4000-8000-00000000c450', v_uid_r5_d, v_uid_r5_d, 'idem-r5-d-elapsed', 'chk_r5_d_elapsed_provider_key_0001',
    'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month',
    14, TRUE, 'terms-v1', pg_catalog.now() - interval '10 minutes',
    private.checkout_terms_fingerprint(v_uid_r5_d, 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, 'terms-v1'),
    'reserved', pg_catalog.now() - interval '10 minutes', pg_catalog.now() - interval '5 minutes', pg_catalog.now() - interval '10 minutes'
  )
  RETURNING id INTO v_attempt_r5_d_exp;
  INSERT INTO private.checkout_attempt_request_keys (attempt_id, user_id, account_id_snapshot, idempotency_key, terms_fingerprint, created_at)
  VALUES (
    v_attempt_r5_d_exp, v_uid_r5_d, v_uid_r5_d, 'idem-r5-d-elapsed',
    private.checkout_terms_fingerprint(v_uid_r5_d, 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, 'terms-v1'),
    pg_catalog.now() - interval '10 minutes'
  );
  v_attempt_r5_d_other := v_attempt_k1;

  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id), '[]'::jsonb) INTO v_att_before FROM private.checkout_attempts a;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id), '[]'::jsonb) INTO v_key_before FROM private.checkout_attempt_request_keys k;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id), '[]'::jsonb) INTO v_cus_before FROM private.checkout_customer_links c;

  IF (public.service_reserve_checkout_attempt(v_uid_r5_d, 'idem-r5-d-miss', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_d_new', 1800, '00000000-0000-4000-8000-00000000ffee'))->>'outcome' IS DISTINCT FROM 'replaced_attempt_not_found' THEN RAISE EXCEPTION 'T16m1 failed'; END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_r5_d, 'idem-r5-d-forn', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_d_new', 1800, v_attempt_r5_d_other))->>'outcome' IS DISTINCT FROM 'replaced_attempt_owner_mismatch' THEN RAISE EXCEPTION 'T16m2 failed'; END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_r5_d, 'idem-r5-d-cust', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_k', 1800, NULL))->>'outcome' IS DISTINCT FROM 'customer_ownership_conflict' THEN RAISE EXCEPTION 'T16m3 failed'; END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id), '[]'::jsonb) INTO v_att_after FROM private.checkout_attempts a;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id), '[]'::jsonb) INTO v_key_after FROM private.checkout_attempt_request_keys k;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id), '[]'::jsonb) INTO v_cus_after FROM private.checkout_customer_links c;
  IF v_att_after IS DISTINCT FROM v_att_before OR v_key_after IS DISTINCT FROM v_key_before OR v_cus_after IS DISTINCT FROM v_cus_before THEN
    RAISE EXCEPTION 'T16m4 failed: rejected reservation mutated elapsed row or evidence tables';
  END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_r5_d, 'idem-r5-d-valid', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5_d_ok', 1800, NULL))->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16m5 failed'; END IF;
  SELECT * INTO v_row FROM private.checkout_attempts WHERE id = v_attempt_r5_d_exp;
  IF v_row.status IS DISTINCT FROM 'reservation_expired' THEN RAISE EXCEPTION 'T16m6 failed: elapsed row was not expired on accepted replacement'; END IF;

  -- T16n (R5A Package A — UNEXECUTED): Explicit replacement of elapsed reserved row R WITHOUT prior replay, dispatch, or transition.
  INSERT INTO private.checkout_attempts (
    id, user_id, account_id_snapshot, idempotency_key, provider_idempotency_key,
    offer_type, stripe_price_id, currency, recurring_amount_minor, billing_interval,
    trial_days, consent_accepted, consent_terms_version, consented_at, terms_fingerprint,
    status, created_at, expires_at, updated_at
  )
  VALUES (
    '00000000-0000-4000-8000-00000000c451', v_uid_r5a_1, v_uid_r5a_1, 'idem-r5a-r-old', 'chk_r5a_r_old_provider_key_00000001',
    'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month',
    14, TRUE, 'terms-v1', pg_catalog.now() - interval '10 minutes',
    private.checkout_terms_fingerprint(v_uid_r5a_1, 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, 'terms-v1'),
    'reserved', pg_catalog.now() - interval '10 minutes', pg_catalog.now() - interval '5 minutes', pg_catalog.now() - interval '10 minutes'
  )
  RETURNING id INTO v_attempt_r5a_r;
  INSERT INTO private.checkout_attempt_request_keys (attempt_id, user_id, account_id_snapshot, idempotency_key, terms_fingerprint, created_at)
  VALUES (
    v_attempt_r5a_r, v_uid_r5a_1, v_uid_r5a_1, 'idem-r5a-r-old',
    private.checkout_terms_fingerprint(v_uid_r5a_1, 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, 'terms-v1'),
    pg_catalog.now() - interval '10 minutes'
  );
  -- Still-live reservation control on v_uid_r5a_2.
  v_res := public.service_reserve_checkout_attempt(v_uid_r5a_2, 'idem-r5a-live-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_2', 1800, NULL);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T16n0 failed: %', v_res; END IF;
  v_attempt_r5a_live := (v_res->'attempt'->>'id')::uuid;

  -- Open lookup MUST hide elapsed R without mutating R.
  IF (public.service_get_open_checkout_attempt(v_uid_r5a_1)->>'found')::boolean IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'T16n1 failed: open lookup exposed elapsed reserved row R';
  END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id), '[]'::jsonb) INTO v_att_before FROM private.checkout_attempts a;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id), '[]'::jsonb) INTO v_key_before FROM private.checkout_attempt_request_keys k;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id), '[]'::jsonb) INTO v_cus_before FROM private.checkout_customer_links c;

  -- Rejected controls MUST leave R still reserved and ALL 3 tables 100% unchanged.
  IF (public.service_reserve_checkout_attempt(v_uid_r5a_1, 'idem-r5a-r-cust', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_k', 1800, v_attempt_r5a_r))->>'outcome' IS DISTINCT FROM 'customer_ownership_conflict' THEN RAISE EXCEPTION 'T16n2 failed'; END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_r5a_1, 'idem-r5a-r-miss', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_1_rej', 1800, '00000000-0000-4000-8000-00000000fff0'))->>'outcome' IS DISTINCT FROM 'replaced_attempt_not_found' THEN RAISE EXCEPTION 'T16n3 failed'; END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_r5a_1, 'idem-r5a-r-forn', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_1_rej', 1800, v_attempt_r5_d_exp))->>'outcome' IS DISTINCT FROM 'replaced_attempt_owner_mismatch' THEN RAISE EXCEPTION 'T16n4 failed'; END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_r5a_1, 'idem-r5a-r-qexp', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_1_rej', 1800, v_attempt_q1))->>'outcome' IS DISTINCT FROM 'replaced_attempt_owner_mismatch' THEN RAISE EXCEPTION 'T16n5 failed'; END IF;
  IF (public.service_reserve_checkout_attempt(v_uid_r5a_2, 'idem-r5a-live-2', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_2', 1800, v_attempt_r5a_live))->>'outcome' IS DISTINCT FROM 'open_attempt_terms_conflict' THEN RAISE EXCEPTION 'T16n6 failed'; END IF;

  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id), '[]'::jsonb) INTO v_att_after FROM private.checkout_attempts a;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id), '[]'::jsonb) INTO v_key_after FROM private.checkout_attempt_request_keys k;
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id), '[]'::jsonb) INTO v_cus_after FROM private.checkout_customer_links c;
  IF v_att_after IS DISTINCT FROM v_att_before OR v_key_after IS DISTINCT FROM v_key_before OR v_cus_after IS DISTINCT FROM v_cus_before THEN
    RAISE EXCEPTION 'T16n7 failed: rejected control mutated elapsed R or evidence tables';
  END IF;

  -- Valid fresh key explicitly replacing elapsed reserved R MUST expire R atomically and create exactly one successor.
  v_res := public.service_reserve_checkout_attempt(v_uid_r5a_1, 'idem-r5a-r-new', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_1_ok', 1800, v_attempt_r5a_r);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved'
     OR (v_res->'attempt'->>'replaces_attempt_id')::uuid IS DISTINCT FROM v_attempt_r5a_r
     OR v_res->'attempt'->>'id' IS NULL
     OR (v_res->'attempt'->>'id')::uuid IS NOT DISTINCT FROM v_attempt_r5a_r THEN
    RAISE EXCEPTION 'T16n8 failed: %', v_res;
  END IF;
  v_attempt_r5a_r_succ := (v_res->'attempt'->>'id')::uuid;
  SELECT * INTO v_row FROM private.checkout_attempts WHERE id = v_attempt_r5a_r;
  IF v_row.status IS DISTINCT FROM 'reservation_expired' OR v_row.closed_at IS NULL THEN
    RAISE EXCEPTION 'T16n9 failed: elapsed R was not expired atomically: status=% closed_at=%', v_row.status, v_row.closed_at;
  END IF;
  SELECT pg_catalog.count(*) INTO v_succ_count FROM private.checkout_attempts WHERE replaces_attempt_id = v_attempt_r5a_r;
  IF v_succ_count <> 1 THEN RAISE EXCEPTION 'T16n10 failed: expected 1 successor, got %', v_succ_count; END IF;
  SELECT * INTO v_row FROM private.checkout_attempts WHERE id = v_attempt_r5a_r_succ;
  IF NOT FOUND OR v_row.user_id IS DISTINCT FROM v_uid_r5a_1
     OR v_row.replaces_attempt_id IS DISTINCT FROM v_attempt_r5a_r
     OR v_row.status IS DISTINCT FROM 'reserved' THEN
    RAISE EXCEPTION 'T16n10b failed: returned successor does not match stored replacement';
  END IF;

  -- Old key replays R as terminal reservation_expired; new key replays the same successor.
  v_res := public.service_reserve_checkout_attempt(v_uid_r5a_1, 'idem-r5a-r-old', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_1_ok', 1800, NULL);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency'
     OR (v_res->>'terminal')::boolean IS DISTINCT FROM TRUE
     OR (v_res->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_r5a_r
     OR v_res->'attempt'->>'status' IS DISTINCT FROM 'reservation_expired' THEN
    RAISE EXCEPTION 'T16n11 failed: old key replay mismatch: %', v_res;
  END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_r5a_1, 'idem-r5a-r-new', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r5a_1_ok', 1800, v_attempt_r5a_r);
  IF v_res->>'outcome' IS DISTINCT FROM 'reused_by_idempotency'
     OR (v_res->>'terminal')::boolean IS DISTINCT FROM FALSE
     OR (v_res->'attempt'->>'id')::uuid IS DISTINCT FROM v_attempt_r5a_r_succ
     OR (v_res->'attempt'->>'replaces_attempt_id')::uuid IS DISTINCT FROM v_attempt_r5a_r THEN
    RAISE EXCEPTION 'T16n12 failed: new key replay mismatch: %', v_res;
  END IF;

  -- T16j (R4 — UNEXECUTED): Unrelated open G3 stays untouched when G1 completes without replacement link.
  v_res := public.service_reserve_checkout_attempt(v_uid_n, 'idem-r4-n-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_n', 1800);
  v_attempt_n1 := (v_res->'attempt'->>'id')::uuid;
  IF (public.service_mark_checkout_dispatching(v_uid_n, v_attempt_n1, 'cus_r4_n'))->>'outcome' IS DISTINCT FROM 'dispatching' THEN RAISE EXCEPTION 'T16j1 failed'; END IF;
  IF (public.service_bind_checkout_session(v_uid_n, v_attempt_n1, 'cs_r4_n1', 'cus_r4_n'))->>'outcome' IS DISTINCT FROM 'bound' THEN RAISE EXCEPTION 'T16j2 failed'; END IF;
  IF (public.service_transition_checkout_attempt(v_uid_n, v_attempt_n1, 'session_created', 'provider_expired', 'cs_r4_n1', 'cus_r4_n'))->>'outcome' IS DISTINCT FROM 'transitioned' THEN RAISE EXCEPTION 'T16j3 failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(v_uid_n, 'idem-r4-n-3', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_r4_n', 1800);
  v_attempt_n3 := (v_res->'attempt'->>'id')::uuid;
  v_res := public.service_complete_checkout_attempt(v_uid_n, 'cs_r4_n1', 'cus_r4_n');
  IF v_res->>'outcome' IS DISTINCT FROM 'completed'
     OR (v_res->>'reconciliation_required')::boolean IS DISTINCT FROM FALSE
     OR v_res->>'reconciliation_status' IS DISTINCT FROM 'none'
     OR v_res->>'superseded_attempt_id' IS NOT NULL THEN
    RAISE EXCEPTION 'T16j4 failed: unrelated G3 was linked or superseded: %', v_res;
  END IF;
  SELECT * INTO v_row FROM private.checkout_attempts WHERE id = v_attempt_n3;
  IF v_row.status IS DISTINCT FROM 'reserved' OR v_row.replaces_attempt_id IS NOT NULL THEN
    RAISE EXCEPTION 'T16j5 failed: unrelated G3 status mutated';
  END IF;

  -- T17: Direct immutability trigger check on BOTH consent_terms_version and created_at.
  v_denied := FALSE;
  BEGIN UPDATE private.checkout_attempts SET consent_terms_version = 'terms-tampered' WHERE id = v_attempt_a1; EXCEPTION WHEN check_violation THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T17a failed'; END IF;
  v_denied := FALSE;
  BEGIN UPDATE private.checkout_attempts SET created_at = pg_catalog.now() - interval '1 day' WHERE id = v_attempt_a1; EXCEPTION WHEN check_violation THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T17b failed'; END IF;

  -- T18: Full before/after snapshot equality for existing subscription, profile, and plan.
  SELECT pg_catalog.to_jsonb(s) INTO v_sub_after FROM private.subscriptions s WHERE s.user_id = v_uid_b;
  SELECT pg_catalog.to_jsonb(p) INTO v_prof_after FROM public.user_profiles p WHERE p.user_id = v_uid_b;
  SELECT pg_catalog.to_jsonb(pl) INTO v_plan_after FROM public.plans pl WHERE pl.id = v_plan_id;
  IF v_sub_after IS DISTINCT FROM v_sub_before OR v_prof_after IS DISTINCT FROM v_prof_before OR v_plan_after IS DISTINCT FROM v_plan_before THEN
    RAISE EXCEPTION 'T18 failed: existing records mutated';
  END IF;

  -- T19: Account deletion retains checkout_attempts, request_keys, AND customer_links.
  v_res := public.service_reserve_checkout_attempt(v_uid_del, 'idem-r3-del-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_test_del', 1800);
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T19a failed: %', v_res; END IF;
  v_attempt_del := (v_res->'attempt'->>'id')::uuid;
  DELETE FROM auth.users WHERE id = v_uid_del;
  SELECT * INTO v_row FROM private.checkout_attempts WHERE id = v_attempt_del;
  IF NOT FOUND OR v_row.user_id IS NOT NULL OR v_row.account_id_snapshot IS DISTINCT FROM v_uid_del THEN RAISE EXCEPTION 'T19b failed'; END IF;
  SELECT * INTO v_key_row FROM private.checkout_attempt_request_keys WHERE attempt_id = v_attempt_del AND idempotency_key = 'idem-r3-del-1';
  IF NOT FOUND OR v_key_row.user_id IS NOT NULL OR v_key_row.account_id_snapshot IS DISTINCT FROM v_uid_del THEN RAISE EXCEPTION 'T19c failed'; END IF;
  SELECT * INTO v_cus_row FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_test_del';
  IF NOT FOUND OR v_cus_row.user_id IS NOT NULL OR v_cus_row.account_id_snapshot IS DISTINCT FROM v_uid_del THEN RAISE EXCEPTION 'T19d failed'; END IF;
END;
$$;

-- T20: service_role denied direct writes AND internal private helpers + positive RPC check.
SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_denied boolean;
  v_res jsonb;
BEGIN
  v_denied := FALSE;
  BEGIN INSERT INTO private.checkout_attempts (account_id_snapshot, idempotency_key, provider_idempotency_key, offer_type, stripe_price_id, currency, recurring_amount_minor, billing_interval, trial_days, consent_accepted, consent_terms_version, terms_fingerprint, status, expires_at) VALUES ('00000000-0000-4000-8000-00000000c299', 'idem-bypass-1', 'chk_bypass_provider_key_000001', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', pg_catalog.repeat('a', 64), 'reserved', pg_catalog.now() + interval '1 hour'); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T20a failed'; END IF;

  v_denied := FALSE;
  BEGIN UPDATE private.checkout_attempts SET stripe_customer_id = 'cus_x' WHERE FALSE; EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T20b failed'; END IF;

  v_denied := FALSE;
  BEGIN INSERT INTO private.checkout_attempt_request_keys (attempt_id, account_id_snapshot, idempotency_key, terms_fingerprint) VALUES ('00000000-0000-4000-8000-00000000c299', '00000000-0000-4000-8000-00000000c299', 'idem-bypass-2', pg_catalog.repeat('a', 64)); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T20c failed'; END IF;

  v_denied := FALSE;
  BEGIN UPDATE private.checkout_attempt_request_keys SET idempotency_key = 'idem-tamper' WHERE FALSE; EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T20d failed'; END IF;

  v_denied := FALSE;
  BEGIN INSERT INTO private.checkout_customer_links (stripe_customer_id, account_id_snapshot) VALUES ('cus_bypass', '00000000-0000-4000-8000-00000000c299'); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T20e failed'; END IF;

  v_denied := FALSE;
  BEGIN UPDATE private.checkout_customer_links SET account_id_snapshot = '00000000-0000-4000-8000-00000000c299' WHERE FALSE; EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T20f failed'; END IF;

  v_denied := FALSE;
  BEGIN PERFORM private.persist_checkout_customer_link('00000000-0000-4000-8000-00000000c299', 'cus_helper_bypass'); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T20g failed: service_role called persist_checkout_customer_link'; END IF;

  v_denied := FALSE;
  BEGIN PERFORM private.validate_and_lock_checkout_customer('00000000-0000-4000-8000-00000000c299', 'cus_helper_bypass', NULL); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T20h failed: service_role called validate_and_lock_checkout_customer'; END IF;

  v_denied := FALSE;
  BEGIN PERFORM private.summarize_checkout_chain_reconciliation('00000000-0000-4000-8000-00000000c299', '00000000-0000-4000-8000-00000000c299', NULL); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T20j failed: service_role called summarize_checkout_chain_reconciliation'; END IF;

  v_res := public.service_get_open_checkout_attempt('00000000-0000-4000-8000-00000000c201');
  IF (v_res->>'found') IS NULL THEN RAISE EXCEPTION 'T20i failed: %', v_res; END IF;
END;
$$;
RESET ROLE;

-- T20k (R5A Package B — UNEXECUTED): Catalog privilege assertions covering ALL 8 private.* helpers across service_role, authenticated, and anon.
DO $$
DECLARE
  v_role text;
  v_sig text;
  v_priv boolean;
  v_roles text[] := ARRAY['service_role', 'authenticated', 'anon'];
  v_sigs text[] := ARRAY[
    'private.checkout_terms_fingerprint(uuid, text, text, text, integer, text, integer, text)',
    'private.validate_and_lock_checkout_customer(uuid, text, text)',
    'private.persist_checkout_customer_link(uuid, text)',
    'private.format_checkout_attempt(private.checkout_attempts)',
    'private.summarize_checkout_chain_reconciliation(uuid, uuid, uuid)',
    'private.guard_checkout_customer_link_immutability()',
    'private.guard_checkout_attempt_immutability()',
    'private.guard_checkout_request_key_immutability()'
  ];
BEGIN
  FOREACH v_role IN ARRAY v_roles LOOP
    FOREACH v_sig IN ARRAY v_sigs LOOP
      v_priv := pg_catalog.has_function_privilege(v_role, v_sig, 'EXECUTE');
      IF v_priv IS DISTINCT FROM FALSE THEN
        RAISE EXCEPTION 'T20k failed: role % unexpectedly has EXECUTE on %', v_role, v_sig;
      END IF;
    END LOOP;
  END LOOP;
END;
$$;

-- T21: authenticated and anon denied on ALL 3 private tables and ALL 6 RPCs.
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  v_denied boolean;
  v_uid uuid := '00000000-0000-4000-8000-00000000c201';
BEGIN
  v_denied := FALSE; BEGIN PERFORM * FROM private.checkout_attempts LIMIT 1; EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21a failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM * FROM private.checkout_attempt_request_keys LIMIT 1; EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21b failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM * FROM private.checkout_customer_links LIMIT 1; EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21c failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM public.service_reserve_checkout_attempt(v_uid, 'idem-auth-01', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1'); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21d failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM public.service_get_open_checkout_attempt(v_uid); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21e failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM public.service_mark_checkout_dispatching(v_uid, v_uid); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21f failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM public.service_bind_checkout_session(v_uid, v_uid, 'cs_auth'); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21g failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM public.service_complete_checkout_attempt(v_uid, 'cs_auth'); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21h failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM public.service_transition_checkout_attempt(v_uid, v_uid, 'reserved', 'reservation_expired'); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21i failed'; END IF;
END;
$$;
RESET ROLE;

SET LOCAL ROLE anon;
DO $$
DECLARE
  v_denied boolean;
  v_uid uuid := '00000000-0000-4000-8000-00000000c201';
BEGIN
  v_denied := FALSE; BEGIN PERFORM * FROM private.checkout_attempts LIMIT 1; EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21j failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM * FROM private.checkout_attempt_request_keys LIMIT 1; EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21k failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM * FROM private.checkout_customer_links LIMIT 1; EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21l failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM public.service_reserve_checkout_attempt(v_uid, 'idem-anon-01', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1'); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21m failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM public.service_get_open_checkout_attempt(v_uid); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21n failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM public.service_mark_checkout_dispatching(v_uid, v_uid); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21o failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM public.service_bind_checkout_session(v_uid, v_uid, 'cs_anon'); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21p failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM public.service_complete_checkout_attempt(v_uid, 'cs_anon'); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21q failed'; END IF;
  v_denied := FALSE; BEGIN PERFORM public.service_transition_checkout_attempt(v_uid, v_uid, 'reserved', 'reservation_expired'); EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T21r failed'; END IF;
END;
$$;
RESET ROLE;

-- T22: Nested savepoint repeat check (distinct from full-script repetition in .md).
SAVEPOINT sp_repeat_check;
DO $$
DECLARE
  v_uid_r uuid := '00000000-0000-4000-8000-00000000c206';
  v_res jsonb;
BEGIN
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  VALUES (v_uid_r, 'chk-r3-rep@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')
  ON CONFLICT (id) DO NOTHING;
  v_res := public.service_reserve_checkout_attempt(v_uid_r, 'idem-r3-rep-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1');
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T22a failed: %', v_res; END IF;
END;
$$;
ROLLBACK TO SAVEPOINT sp_repeat_check;

DO $$
DECLARE
  v_uid_r uuid := '00000000-0000-4000-8000-00000000c206';
  v_res jsonb;
BEGIN
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  VALUES (v_uid_r, 'chk-r3-rep@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')
  ON CONFLICT (id) DO NOTHING;
  v_res := public.service_reserve_checkout_attempt(v_uid_r, 'idem-r3-rep-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1');
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T22b failed: %', v_res; END IF;
END;
$$;

-- T23: Default rollback leaves zero residual synthetic records.
ROLLBACK;
