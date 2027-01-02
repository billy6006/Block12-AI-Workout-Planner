-- ============================================================================
-- DRAFT TEST SCRIPT — DO NOT EXECUTE AGAINST PRODUCTION OR SHARED DATABASES.
-- Block12 B12-TRIAL-02C-2A-R2: Rollback-only SQL regression tests for
-- supabase/drafts/0007_subscription_ownership.sql (UNEXECUTED — STATIC DRAFT)
--
-- Prerequisites (later, in an approved disposable PostgreSQL 15+ DB only):
--   - Migrations 0001-0005 applied unchanged.
--   - supabase/drafts/0006_checkout_attempts.sql applied unchanged.
--   - supabase/drafts/0007_subscription_ownership.sql applied.
--
-- Defaults to ROLLBACK so zero synthetic rows persist.
-- Every assertion uses null-safe IS DISTINCT FROM, explicit SQLSTATE + message
-- prefix checks, and full to_jsonb() snapshots across all 7 evidence tables
-- where side-effect freedom is verified.
--
-- NOTE: Single-session sequential tests do NOT prove concurrent locking
-- across checkout, reconciliation, webhooks, competing subscription claims,
-- deletion-versus-writer races, or rollback races. See
-- supabase/drafts/0007_subscription_ownership.md for Procedures P07-A..P07-G.
-- ============================================================================

BEGIN;

-- T01: Catalog signatures, argument names, SECURITY DEFINER, search_path, and helper revocations.
DO $$
DECLARE
  v_args text;
  v_ret text;
  v_secdef boolean;
  v_config text[];
  v_role text;
  v_sig text;
  v_priv boolean;
  v_roles text[] := ARRAY['service_role', 'authenticated', 'anon'];
  v_helper_sigs text[] := ARRAY[
    'private.guard_subscription_ownership_link_immutability()',
    'private.guard_webhook_event_identity_immutability()',
    'private.preserve_subscription_ownership_on_delete()',
    'private.persist_subscription_ownership_link(uuid, text)',
    'private.validate_and_lock_subscription_write(uuid, text, text, boolean)',
    'private.apply_validated_subscription_upsert(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz)'
  ];
  v_public_sigs text[] := ARRAY[
    'public.service_resolve_user_by_stripe(text, text)',
    'public.service_upsert_subscription(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz)',
    'public.service_apply_stripe_webhook(text, text, bigint, uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text)'
  ];
BEGIN
  -- service_resolve_user_by_stripe
  SELECT pg_catalog.pg_get_function_arguments(p.oid),
         pg_catalog.pg_get_function_result(p.oid),
         p.prosecdef,
         p.proconfig
  INTO v_args, v_ret, v_secdef, v_config
  FROM pg_catalog.pg_proc p
  WHERE p.oid = 'public.service_resolve_user_by_stripe(text, text)'::regprocedure;
  IF v_ret IS DISTINCT FROM 'uuid'
     OR v_args IS DISTINCT FROM 'p_stripe_customer_id text DEFAULT NULL::text, p_stripe_subscription_id text DEFAULT NULL::text'
     OR v_secdef IS DISTINCT FROM TRUE
     OR NOT (COALESCE(v_config, ARRAY[]::text[]) @> ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'T01a failed: resolve signature/config mismatch: args=% ret=% secdef=% cfg=%', v_args, v_ret, v_secdef, v_config;
  END IF;

  -- service_upsert_subscription
  SELECT pg_catalog.pg_get_function_arguments(p.oid),
         pg_catalog.pg_get_function_result(p.oid),
         p.prosecdef,
         p.proconfig
  INTO v_args, v_ret, v_secdef, v_config
  FROM pg_catalog.pg_proc p
  WHERE p.oid = 'public.service_upsert_subscription(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz)'::regprocedure;
  IF v_ret IS DISTINCT FROM 'void'
     OR pg_catalog.replace(v_args, 'pg_catalog.now()', 'now()') IS DISTINCT FROM 'p_uid uuid, p_stripe_customer_id text, p_stripe_subscription_id text, p_status text, p_cancel_at_period_end boolean, p_period_start timestamp with time zone, p_period_end timestamp with time zone, p_effective_expires_at timestamp with time zone, p_billing_root_hash text, p_last_event_created bigint DEFAULT NULL::bigint, p_synced_at timestamp with time zone DEFAULT now()'
     OR v_secdef IS DISTINCT FROM TRUE
     OR NOT (COALESCE(v_config, ARRAY[]::text[]) @> ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'T01b failed: upsert signature/config mismatch: args=% ret=% secdef=% cfg=%', v_args, v_ret, v_secdef, v_config;
  END IF;

  -- service_apply_stripe_webhook
  SELECT pg_catalog.pg_get_function_arguments(p.oid),
         pg_catalog.pg_get_function_result(p.oid),
         p.prosecdef,
         p.proconfig
  INTO v_args, v_ret, v_secdef, v_config
  FROM pg_catalog.pg_proc p
  WHERE p.oid = 'public.service_apply_stripe_webhook(text, text, bigint, uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text)'::regprocedure;
  IF v_ret IS DISTINCT FROM 'jsonb'
     OR v_args IS DISTINCT FROM 'p_event_id text, p_event_type text, p_event_created bigint, p_uid uuid, p_stripe_customer_id text, p_stripe_subscription_id text, p_status text, p_cancel_at_period_end boolean, p_period_start timestamp with time zone, p_period_end timestamp with time zone, p_effective_expires_at timestamp with time zone, p_billing_root_hash text'
     OR v_secdef IS DISTINCT FROM TRUE
     OR NOT (COALESCE(v_config, ARRAY[]::text[]) @> ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'T01c failed: webhook signature/config mismatch: args=% ret=% secdef=% cfg=%', v_args, v_ret, v_secdef, v_config;
  END IF;

  -- All 6 private.* helpers revoked from service_role, authenticated, anon.
  FOREACH v_role IN ARRAY v_roles LOOP
    FOREACH v_sig IN ARRAY v_helper_sigs LOOP
      v_priv := pg_catalog.has_function_privilege(v_role, v_sig, 'EXECUTE');
      IF v_priv IS DISTINCT FROM FALSE THEN
        RAISE EXCEPTION 'T01d failed: role % unexpectedly has EXECUTE on %', v_role, v_sig;
      END IF;
    END LOOP;
  END LOOP;

  -- Public RPCs granted ONLY to service_role (denied to authenticated and anon).
  FOREACH v_sig IN ARRAY v_public_sigs LOOP
    IF pg_catalog.has_function_privilege('service_role', v_sig, 'EXECUTE') IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'T01e failed: service_role missing EXECUTE on %', v_sig;
    END IF;
    IF pg_catalog.has_function_privilege('authenticated', v_sig, 'EXECUTE') IS DISTINCT FROM FALSE THEN
      RAISE EXCEPTION 'T01f failed: authenticated unexpectedly has EXECUTE on %', v_sig;
    END IF;
    IF pg_catalog.has_function_privilege('anon', v_sig, 'EXECUTE') IS DISTINCT FROM FALSE THEN
      RAISE EXCEPTION 'T01g failed: anon unexpectedly has EXECUTE on %', v_sig;
    END IF;
  END LOOP;
END;
$$;

-- T02 through T10: Ownership, resolution, writes, webhooks, deletion, legacy duplicates, savepoints.
DO $$
DECLARE
  v_uid_a uuid := '00000000-0000-4000-7000-000000000001';
  v_uid_b uuid := '00000000-0000-4000-7000-000000000002';
  v_uid_c uuid := '00000000-0000-4000-7000-000000000003';
  v_uid_att uuid := '00000000-0000-4000-7000-000000000004';
  v_uid_leg1 uuid := '00000000-0000-4000-7000-000000000005';
  v_uid_leg2 uuid := '00000000-0000-4000-7000-000000000006';
  v_uid_del_mod uuid := '00000000-0000-4000-7000-000000000007';
  v_uid_del_leg uuid := '00000000-0000-4000-7000-000000000008';
  v_uid_dup1 uuid := '00000000-0000-4000-7000-000000000009';
  v_uid_dup2 uuid := '00000000-0000-4000-7000-000000000010';
  v_uid_dup3 uuid := '00000000-0000-4000-7000-000000000011';
  v_uid_dup4 uuid := '00000000-0000-4000-7000-000000000012';
  v_uid_chk_only uuid := '00000000-0000-4000-7000-000000000013';
  v_uid_leg_rep_u uuid := '00000000-0000-4000-7000-000000000014';
  v_uid_leg_rep_w uuid := '00000000-0000-4000-7000-000000000015';
  v_uid_wb_a uuid := '00000000-0000-4000-7000-000000000016';
  v_uid_wb_b uuid := '00000000-0000-4000-7000-000000000017';
  v_uid_wb_del uuid := '00000000-0000-4000-7000-000000000018';
  v_uid_missing uuid := '00000000-0000-4000-7000-00000000ffff';

  v_res jsonb;
  v_resolved uuid;
  v_sub private.subscriptions%ROWTYPE;
  v_sub_before private.subscriptions%ROWTYPE;
  v_link private.subscription_ownership_links%ROWTYPE;
  v_clink private.checkout_customer_links%ROWTYPE;
  v_ident private.stripe_webhook_event_identities%ROWTYPE;
  v_snap_before jsonb;
  v_snap_after jsonb;
  v_err_state text;
  v_err_msg text;
  v_caught boolean;
  v_dup_cus_cnt integer;
  v_dup_sub_cnt integer;
  v_now timestamptz := pg_catalog.now();
  v_pstart timestamptz := pg_catalog.now() - interval '1 hour';
  v_pend timestamptz := pg_catalog.now() + interval '14 days';
BEGIN
  INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
  VALUES
    (v_uid_a, 'own-07-a@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_b, 'own-07-b@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_c, 'own-07-c@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_att, 'own-07-att@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_leg1, 'own-07-leg1@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_leg2, 'own-07-leg2@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_del_mod, 'own-07-delmod@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_del_leg, 'own-07-delleg@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_dup1, 'own-07-dup1@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_dup2, 'own-07-dup2@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_dup3, 'own-07-dup3@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_dup4, 'own-07-dup4@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_chk_only, 'own-07-chkonly@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_leg_rep_u, 'own-07-legrepu@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_leg_rep_w, 'own-07-legrepw@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_wb_a, 'own-07-wba@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_wb_b, 'own-07-wbb@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
    (v_uid_wb_del, 'own-07-wbdel@example.invalid', v_now, '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')
  ON CONFLICT (id) DO NOTHING;

  -- T02: Unseen/null/blank inputs and 0006 checkout-link-only resolution (no entitlement).
  IF public.service_resolve_user_by_stripe(NULL, NULL) IS NOT NULL THEN RAISE EXCEPTION 'T02a failed'; END IF;
  IF public.service_resolve_user_by_stripe('', '   ') IS NOT NULL THEN RAISE EXCEPTION 'T02b failed'; END IF;
  IF public.service_resolve_user_by_stripe('cus_unseen_07', NULL) IS NOT NULL THEN RAISE EXCEPTION 'T02c failed'; END IF;
  IF public.service_resolve_user_by_stripe(NULL, 'sub_unseen_07') IS NOT NULL THEN RAISE EXCEPTION 'T02d failed'; END IF;
  IF public.service_resolve_user_by_stripe('cus_unseen_07', 'sub_unseen_07') IS NOT NULL THEN RAISE EXCEPTION 'T02e failed'; END IF;

  v_res := public.service_reserve_checkout_attempt(
    v_uid_a, 'idem-0007-a-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_0006_only_a', 1800, NULL
  );
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T02f failed: %', v_res; END IF;
  v_resolved := public.service_resolve_user_by_stripe('cus_0006_only_a', NULL);
  IF v_resolved IS DISTINCT FROM v_uid_a THEN RAISE EXCEPTION 'T02g failed: %', v_resolved; END IF;
  v_resolved := public.service_resolve_user_by_stripe('cus_0006_only_a', 'sub_unseen_new_a');
  IF v_resolved IS DISTINCT FROM v_uid_a THEN RAISE EXCEPTION 'T02h failed: %', v_resolved; END IF;
  IF private.has_active_pro(v_uid_a) IS DISTINCT FROM FALSE THEN RAISE EXCEPTION 'T02i failed: checkout link granted Pro'; END IF;
  IF (public.service_get_subscription(v_uid_a)->>'found')::boolean IS DISTINCT FROM FALSE THEN RAISE EXCEPTION 'T02j failed: checkout link created subscription'; END IF;

  v_res := public.service_reserve_checkout_attempt(
    v_uid_chk_only, 'idem-0007-chkonly', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_chk_only', 1800, NULL
  );
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T02k failed: %', v_res; END IF;
  IF public.service_resolve_user_by_stripe('cus_chk_only', NULL) IS DISTINCT FROM v_uid_chk_only THEN RAISE EXCEPTION 'T02l failed'; END IF;
  IF private.has_active_pro(v_uid_chk_only) IS DISTINCT FROM FALSE THEN RAISE EXCEPTION 'T02m failed'; END IF;

  -- T03: Resolver contradictory IDs in both directions and unseen customer mismatch.
  PERFORM public.service_upsert_subscription(
    v_uid_b, 'cus_b1', 'sub_b1', 'active', false, v_pstart, v_pend, v_pend, 'hash_b1', 100, v_now
  );
  PERFORM public.service_upsert_subscription(
    v_uid_a, 'cus_0006_only_a', 'sub_a1', 'active', false, v_pstart, v_pend, v_pend, 'hash_a1', 100, v_now
  );

  v_caught := FALSE;
  BEGIN
    PERFORM public.service_resolve_user_by_stripe('cus_0006_only_a', 'sub_b1');
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
    v_caught := TRUE;
  END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_identifier_mismatch%' THEN
    RAISE EXCEPTION 'T03a failed: caught=% state=% msg=%', v_caught, v_err_state, v_err_msg;
  END IF;

  v_caught := FALSE;
  BEGIN
    PERFORM public.service_resolve_user_by_stripe('cus_b1', 'sub_a1');
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
    v_caught := TRUE;
  END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_identifier_mismatch%' THEN
    RAISE EXCEPTION 'T03b failed: caught=% state=% msg=%', v_caught, v_err_state, v_err_msg;
  END IF;

  v_caught := FALSE;
  BEGIN
    PERFORM public.service_resolve_user_by_stripe('cus_unseen_other', 'sub_b1');
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
    v_caught := TRUE;
  END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_customer_mismatch%' THEN
    RAISE EXCEPTION 'T03c failed: caught=% state=% msg=%', v_caught, v_err_state, v_err_msg;
  END IF;

  -- T04: Normal checkout customer creation, first subscription binding, null partial update, same-customer replacement.
  PERFORM public.service_upsert_subscription(
    v_uid_c, 'cus_c1', NULL, 'expired', false, NULL, NULL, NULL, NULL, NULL, NULL
  );
  SELECT * INTO v_clink FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_c1';
  IF NOT FOUND OR v_clink.user_id IS DISTINCT FROM v_uid_c OR v_clink.account_id_snapshot IS DISTINCT FROM v_uid_c THEN
    RAISE EXCEPTION 'T04a failed: checkout customer link not persisted';
  END IF;
  v_res := public.service_reserve_checkout_attempt(
    v_uid_c, 'idem-0007-c-1', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_c1', 1800, NULL
  );
  IF v_res->>'outcome' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'T04b failed: %', v_res; END IF;

  v_res := public.service_apply_stripe_webhook(
    'evt_07_c_1', 'checkout.session.completed', 1000, v_uid_c, 'cus_c1', 'sub_c1', 'active', false, v_pstart, v_pend, v_pend, 'hash_c1'
  );
  IF v_res->>'applied' IS DISTINCT FROM 'true' OR v_res->>'status' IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'T04c failed: %', v_res;
  END IF;
  SELECT * INTO v_link FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_c1';
  IF NOT FOUND OR v_link.user_id IS DISTINCT FROM v_uid_c THEN RAISE EXCEPTION 'T04d failed'; END IF;

  -- Null identifiers preserve stored customer and subscription IDs via COALESCE.
  PERFORM public.service_upsert_subscription(
    v_uid_c, NULL, NULL, 'in_grace_period', false, NULL, NULL, v_pend + interval '3 days', NULL, 1001, v_now
  );
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_uid_c;
  IF v_sub.stripe_customer_id IS DISTINCT FROM 'cus_c1' OR v_sub.stripe_subscription_id IS DISTINCT FROM 'sub_c1' OR v_sub.status IS DISTINCT FROM 'in_grace_period' THEN
    RAISE EXCEPTION 'T04e failed: %', pg_catalog.to_jsonb(v_sub);
  END IF;

  -- Same-customer replacement subscription updates active sub while keeping historical sub_c1 ownership link.
  PERFORM public.service_upsert_subscription(
    v_uid_c, 'cus_c1', 'sub_c2', 'active', false, v_pstart, v_pend, v_pend, 'hash_c2', 1002, v_now
  );
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_uid_c;
  IF v_sub.stripe_subscription_id IS DISTINCT FROM 'sub_c2' THEN RAISE EXCEPTION 'T04f failed'; END IF;
  SELECT * INTO v_link FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_c1';
  IF NOT FOUND OR v_link.user_id IS DISTINCT FROM v_uid_c THEN RAISE EXCEPTION 'T04g failed: lost sub_c1 link'; END IF;
  SELECT * INTO v_link FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_c2';
  IF NOT FOUND OR v_link.user_id IS DISTINCT FROM v_uid_c THEN RAISE EXCEPTION 'T04h failed: missing sub_c2 link'; END IF;

  -- T05: Legacy subscriptions without checkout/ownership links.
  INSERT INTO private.subscriptions (
    user_id, stripe_customer_id, stripe_subscription_id, status, cancel_at_period_end,
    period_start, period_end, effective_expires_at, billing_root_hash, last_event_created, synced_at
  )
  VALUES
    (v_uid_leg1, 'cus_leg1', 'sub_leg1', 'active', false, v_pstart, v_pend, v_pend, 'hash_leg1', 50, v_now),
    (v_uid_leg2, NULL, 'sub_leg2', 'expired', false, v_pstart, v_now - interval '1 day', v_now - interval '1 day', 'hash_leg2', 50, v_now);

  IF public.service_resolve_user_by_stripe('cus_leg1', 'sub_leg1') IS DISTINCT FROM v_uid_leg1 THEN RAISE EXCEPTION 'T05a failed'; END IF;
  IF public.service_resolve_user_by_stripe(NULL, 'sub_leg2') IS DISTINCT FROM v_uid_leg2 THEN RAISE EXCEPTION 'T05b failed'; END IF;
  -- Package D: unseen customer paired with known live subscription whose owner has NO customer yet returns the live owner.
  IF public.service_resolve_user_by_stripe('cus_leg2_new', 'sub_leg2') IS DISTINCT FROM v_uid_leg2 THEN RAISE EXCEPTION 'T05b2 failed'; END IF;
  v_res := public.service_reserve_checkout_attempt(
    v_uid_att, 'idem-0007-att-leg', 'trial_14d_to_paid', 'price_1', 'usd', 1200, 'month', 14, TRUE, 'terms-v1', 'cus_leg1', 1800, NULL
  );
  IF v_res->>'outcome' IS DISTINCT FROM 'customer_ownership_conflict' THEN RAISE EXCEPTION 'T05c failed: %', v_res; END IF;

  v_caught := FALSE;
  BEGIN
    PERFORM public.service_upsert_subscription(v_uid_att, 'cus_leg1', 'sub_att_x', 'active', false, v_pstart, v_pend, v_pend, 'hash_att', 60, v_now);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
    v_caught := TRUE;
  END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' OR v_err_msg NOT LIKE 'subscription_ownership_customer_conflict%' THEN
    RAISE EXCEPTION 'T05d failed: % %', v_err_state, v_err_msg;
  END IF;

  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_att_leg2', 'customer.subscription.updated', 60, v_uid_att, 'cus_att_x', 'sub_leg2', 'active', false, v_pstart, v_pend, v_pend, 'hash_att');
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
    v_caught := TRUE;
  END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' OR v_err_msg NOT LIKE 'subscription_ownership_subscription_conflict%' THEN
    RAISE EXCEPTION 'T05e failed: % %', v_err_state, v_err_msg;
  END IF;
  IF EXISTS (SELECT 1 FROM private.stripe_webhook_events WHERE event_id = 'evt_07_att_leg2') THEN
    RAISE EXCEPTION 'T05e2 failed: rejected legacy conflict event was consumed';
  END IF;

  -- Legitimate reconcile on legacy account backfills both links; safe first customer bind works.
  PERFORM public.service_upsert_subscription(v_uid_leg1, 'cus_leg1', 'sub_leg1', 'active', false, v_pstart, v_pend, v_pend, 'hash_leg1', 51, v_now);
  IF NOT EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_leg1' AND user_id = v_uid_leg1)
     OR NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_leg1' AND user_id = v_uid_leg1) THEN
    RAISE EXCEPTION 'T05f failed: legacy backfill missing';
  END IF;
  PERFORM public.service_upsert_subscription(v_uid_leg2, 'cus_leg2_new', 'sub_leg2', 'active', false, v_pstart, v_pend, v_pend, 'hash_leg2', 52, v_now);
  IF NOT EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_leg2_new' AND user_id = v_uid_leg2) THEN
    RAISE EXCEPTION 'T05g failed: safe first customer bind failed';
  END IF;

  -- Package A (T05h-T05q): First-write replacement of legacy subscriptions with NO prior links (both writers).
  INSERT INTO private.subscriptions (
    user_id, stripe_customer_id, stripe_subscription_id, status, cancel_at_period_end,
    period_start, period_end, effective_expires_at, billing_root_hash, last_event_created, synced_at
  )
  VALUES
    (v_uid_leg_rep_u, 'cus_lru', 'sub_lru_old', 'active', false, v_pstart, v_pend, v_pend, 'hash_lru', 10, v_now),
    (v_uid_leg_rep_w, 'cus_lrw', 'sub_lrw_old', 'active', false, v_pstart, v_pend, v_pend, 'hash_lrw', 10, v_now);

  -- Validation failure 1: foreign customer cus_lrw owned by v_uid_leg_rep_w with unseen sub_lru_fail -> 23505 customer_conflict.
  SELECT * INTO v_sub_before FROM private.subscriptions WHERE user_id = v_uid_leg_rep_u;
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_upsert_subscription(v_uid_leg_rep_u, 'cus_lrw', 'sub_lru_fail', 'active', false, v_pstart, v_pend, v_pend, 'h', 11, v_now);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
    v_caught := TRUE;
  END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' OR v_err_msg NOT LIKE 'subscription_ownership_customer_conflict%' THEN
    RAISE EXCEPTION 'T05h failed: % %', v_err_state, v_err_msg;
  END IF;
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_uid_leg_rep_u;
  IF pg_catalog.to_jsonb(v_sub) IS DISTINCT FROM pg_catalog.to_jsonb(v_sub_before)
     OR EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id IN ('sub_lru_old', 'sub_lru_fail'))
     OR EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_lru') THEN
    RAISE EXCEPTION 'T05h2 failed: foreign-customer validation failure mutated subscription or link tables';
  END IF;

  -- Validation failure 2: unseen replacement customer cus_lru_unseen_swap -> 23514 customer_mismatch.
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_upsert_subscription(v_uid_leg_rep_u, 'cus_lru_unseen_swap', 'sub_lru_fail', 'active', false, v_pstart, v_pend, v_pend, 'h', 11, v_now);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
    v_caught := TRUE;
  END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_customer_mismatch%' THEN
    RAISE EXCEPTION 'T05h1b failed: % %', v_err_state, v_err_msg;
  END IF;
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_uid_leg_rep_u;
  IF pg_catalog.to_jsonb(v_sub) IS DISTINCT FROM pg_catalog.to_jsonb(v_sub_before)
     OR EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id IN ('sub_lru_old', 'sub_lru_fail'))
     OR EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id IN ('cus_lru', 'cus_lru_unseen_swap')) THEN
    RAISE EXCEPTION 'T05h2b failed: unseen-customer validation failure mutated subscription or link tables';
  END IF;

  -- First-write replacement via service_upsert_subscription: BOTH sub_lru_old and sub_lru_new persisted.
  PERFORM public.service_upsert_subscription(v_uid_leg_rep_u, 'cus_lru', 'sub_lru_new', 'active', false, v_pstart, v_pend, v_pend, 'hash_lru_new', 12, v_now);
  IF NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_lru_old' AND user_id = v_uid_leg_rep_u)
     OR NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_lru_new' AND user_id = v_uid_leg_rep_u)
     OR NOT EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_lru' AND user_id = v_uid_leg_rep_u) THEN
    RAISE EXCEPTION 'T05i failed: first-write upsert replacement lost historical ownership link';
  END IF;
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_uid_leg_rep_u;
  IF v_sub.stripe_subscription_id IS DISTINCT FROM 'sub_lru_new' THEN RAISE EXCEPTION 'T05j failed: new sub not current'; END IF;
  IF public.service_resolve_user_by_stripe(NULL, 'sub_lru_old') IS DISTINCT FROM v_uid_leg_rep_u
     OR public.service_resolve_user_by_stripe(NULL, 'sub_lru_new') IS DISTINCT FROM v_uid_leg_rep_u THEN
    RAISE EXCEPTION 'T05k failed: historical/current resolver mismatch';
  END IF;

  -- Cross-account hijack of historical sub_lru_old (older event timestamp 11 < 12) fails on BOTH writers and leaves event retryable.
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_upsert_subscription(v_uid_att, 'cus_att_lru', 'sub_lru_old', 'active', false, v_pstart, v_pend, v_pend, 'h', 11, v_now);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
    v_caught := TRUE;
  END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' OR v_err_msg NOT LIKE 'subscription_ownership_subscription_conflict%' THEN
    RAISE EXCEPTION 'T05l1 failed: % %', v_err_state, v_err_msg;
  END IF;
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_lru_hijack', 'customer.subscription.updated', 11, v_uid_att, 'cus_att_lru', 'sub_lru_old', 'expired', false, v_pstart, v_pend, v_pend, 'h');
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
    v_caught := TRUE;
  END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' OR v_err_msg NOT LIKE 'subscription_ownership_subscription_conflict%' THEN
    RAISE EXCEPTION 'T05l2 failed: % %', v_err_state, v_err_msg;
  END IF;
  IF EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_att_lru')
     OR EXISTS (SELECT 1 FROM private.stripe_webhook_events WHERE event_id = 'evt_lru_hijack')
     OR EXISTS (SELECT 1 FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_lru_hijack') THEN
    RAISE EXCEPTION 'T05l3 failed: rejected historical hijack mutated links or consumed event';
  END IF;
  -- Retryable older historical event (timestamp 11 < active sub_lru_new watermark 12) returns stale_event, records receipt, and leaves active sub_lru_new unchanged.
  SELECT * INTO v_sub_before FROM private.subscriptions WHERE user_id = v_uid_leg_rep_u;
  v_res := public.service_apply_stripe_webhook('evt_lru_hijack', 'customer.subscription.updated', 11, v_uid_leg_rep_u, 'cus_lru', 'sub_lru_old', 'expired', false, v_pstart, v_pend, v_pend, 'hash_lru');
  IF v_res->>'applied' IS DISTINCT FROM 'false' OR v_res->>'reason' IS DISTINCT FROM 'stale_event' THEN
    RAISE EXCEPTION 'T05l4 failed: expected stale_event, got %', v_res;
  END IF;
  SELECT * INTO v_ident FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_lru_hijack';
  IF NOT FOUND
     OR v_ident.event_created IS DISTINCT FROM 11
     OR v_ident.stripe_customer_id IS DISTINCT FROM 'cus_lru'
     OR v_ident.stripe_subscription_id IS DISTINCT FROM 'sub_lru_old'
     OR v_ident.account_id_snapshot IS DISTINCT FROM v_uid_leg_rep_u THEN
    RAISE EXCEPTION 'T05l4b failed: stale receipt identity mismatch: %', pg_catalog.to_jsonb(v_ident);
  END IF;
  v_res := public.service_apply_stripe_webhook('evt_lru_hijack', 'customer.subscription.updated', 11, v_uid_leg_rep_u, 'cus_lru', 'sub_lru_old', 'expired', false, v_pstart, v_pend, v_pend, 'hash_lru');
  IF v_res->>'applied' IS DISTINCT FROM 'false' OR v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN
    RAISE EXCEPTION 'T05l4c failed: duplicate replay of stale historical event returned %', v_res;
  END IF;
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_uid_leg_rep_u;
  IF pg_catalog.to_jsonb(v_sub) IS DISTINCT FROM pg_catalog.to_jsonb(v_sub_before)
     OR v_sub.stripe_subscription_id IS DISTINCT FROM 'sub_lru_new'
     OR v_sub.status IS DISTINCT FROM 'active'
     OR v_sub.last_event_created IS DISTINCT FROM 12 THEN
    RAISE EXCEPTION 'T05l4d failed: stale historical event mutated active subscription: %', pg_catalog.to_jsonb(v_sub);
  END IF;

  -- Separate current-subscription retry control (timestamp 13 > 12 on active sub_lru_new): hijack rejected unconsumed, legitimate owner retry applied.
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_lru_curr_hijack', 'customer.subscription.updated', 13, v_uid_att, 'cus_att_lru', 'sub_lru_new', 'active', false, v_pstart, v_pend, v_pend, 'h');
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
    v_caught := TRUE;
  END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' OR v_err_msg NOT LIKE 'subscription_ownership_subscription_conflict%' THEN
    RAISE EXCEPTION 'T05l5a failed: % %', v_err_state, v_err_msg;
  END IF;
  IF EXISTS (SELECT 1 FROM private.stripe_webhook_events WHERE event_id = 'evt_lru_curr_hijack') THEN
    RAISE EXCEPTION 'T05l5b failed: rejected current-subscription hijack consumed event';
  END IF;
  v_res := public.service_apply_stripe_webhook('evt_lru_curr_hijack', 'customer.subscription.updated', 13, v_uid_leg_rep_u, 'cus_lru', 'sub_lru_new', 'active', false, v_pstart, v_pend, v_pend, 'hash_lru_new');
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'T05l5c failed: legitimate current-subscription retry failed: %', v_res;
  END IF;
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_uid_leg_rep_u;
  IF v_sub.stripe_subscription_id IS DISTINCT FROM 'sub_lru_new' OR v_sub.last_event_created IS DISTINCT FROM 13 THEN
    RAISE EXCEPTION 'T05l5d failed: unexpected subscription state after current retry: %', pg_catalog.to_jsonb(v_sub);
  END IF;

  -- First-write replacement via service_apply_stripe_webhook: BOTH sub_lrw_old and sub_lrw_new persisted.
  v_res := public.service_apply_stripe_webhook('evt_lrw_1', 'customer.subscription.created', 12, v_uid_leg_rep_w, 'cus_lrw', 'sub_lrw_new', 'active', false, v_pstart, v_pend, v_pend, 'hash_lrw_new');
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T05m failed: %', v_res; END IF;
  IF NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_lrw_old' AND user_id = v_uid_leg_rep_w)
     OR NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_lrw_new' AND user_id = v_uid_leg_rep_w)
     OR public.service_resolve_user_by_stripe(NULL, 'sub_lrw_old') IS DISTINCT FROM v_uid_leg_rep_w THEN
    RAISE EXCEPTION 'T05n failed: first-write webhook replacement lost historical link';
  END IF;
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_uid_leg_rep_w;
  IF v_sub.stripe_subscription_id IS DISTINCT FROM 'sub_lrw_new' THEN RAISE EXCEPTION 'T05o failed: new sub not current'; END IF;

  -- Deleting v_uid_leg_rep_w preserves BOTH sub_lrw_old and sub_lrw_new with user_id IS NULL.
  DELETE FROM auth.users WHERE id = v_uid_leg_rep_w;
  IF NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_lrw_old' AND user_id IS NULL AND account_id_snapshot = v_uid_leg_rep_w)
     OR NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_lrw_new' AND user_id IS NULL AND account_id_snapshot = v_uid_leg_rep_w) THEN
    RAISE EXCEPTION 'T05p failed: account deletion lost legacy historical link';
  END IF;
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_upsert_subscription(v_uid_att, 'cus_att_lrw', 'sub_lrw_old', 'active', false, v_pstart, v_pend, v_pend, 'h', 14, v_now);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT;
    v_caught := TRUE;
  END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23503' OR v_err_msg NOT LIKE 'subscription_ownership_deleted_account%' THEN
    RAISE EXCEPTION 'T05q failed: % %', v_err_state, v_err_msg;
  END IF;

  -- T06: Explicit-user bypass attempts, contradictory IDs in both writers, 7-table zero-write snapshot, unconsumed event proof.
  SELECT pg_catalog.jsonb_build_object(
    'subs', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(s) ORDER BY s.user_id) FROM private.subscriptions s), '[]'::jsonb),
    'evts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(e) ORDER BY e.event_id) FROM private.stripe_webhook_events e), '[]'::jsonb),
    'eids', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(i) ORDER BY i.event_id) FROM private.stripe_webhook_event_identities i), '[]'::jsonb),
    'slinks', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(l) ORDER BY l.stripe_subscription_id) FROM private.subscription_ownership_links l), '[]'::jsonb),
    'clinks', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id) FROM private.checkout_customer_links c), '[]'::jsonb),
    'atts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id) FROM private.checkout_attempts a), '[]'::jsonb),
    'keys', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id) FROM private.checkout_attempt_request_keys k), '[]'::jsonb)
  ) INTO v_snap_before;

  -- T06a: NULL p_uid in upsert -> 22023.
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_upsert_subscription(NULL, 'cus_null', 'sub_null', 'active', false, v_pstart, v_pend, v_pend, 'h', 1, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '22023' OR v_err_msg NOT LIKE 'subscription_ownership_invalid_account%' THEN RAISE EXCEPTION 'T06a failed: % %', v_err_state, v_err_msg; END IF;

  -- T06b: invalid/NULL p_status in upsert & webhook -> 23514.
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_upsert_subscription(v_uid_b, 'cus_b1', 'sub_b1', 'trialing', false, v_pstart, v_pend, v_pend, 'h', 101, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_invalid_status%' THEN RAISE EXCEPTION 'T06b1 failed: % %', v_err_state, v_err_msg; END IF;
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_upsert_subscription(v_uid_b, 'cus_b1', 'sub_b1', NULL, false, v_pstart, v_pend, v_pend, 'h', 101, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_invalid_status%' THEN RAISE EXCEPTION 'T06b1b failed: % %', v_err_state, v_err_msg; END IF;
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_rej_1', 'customer.subscription.updated', 101, v_uid_b, 'cus_b1', 'sub_b1', 'bogus', false, v_pstart, v_pend, v_pend, 'h');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_invalid_status%' THEN RAISE EXCEPTION 'T06b2 failed: % %', v_err_state, v_err_msg; END IF;

  -- T06c: Attacker claiming B's customer and pure 0006-link-only customer via explicit p_uid.
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_rej_2', 'customer.subscription.updated', 200, v_uid_att, 'cus_b1', 'sub_att_1', 'active', false, v_pstart, v_pend, v_pend, 'h');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' OR v_err_msg NOT LIKE 'subscription_ownership_customer_conflict%' THEN RAISE EXCEPTION 'T06c failed: % %', v_err_state, v_err_msg; END IF;

  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_rej_2b', 'customer.subscription.updated', 200, v_uid_att, 'cus_chk_only', 'sub_att_chk', 'active', false, v_pstart, v_pend, v_pend, 'h');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' OR v_err_msg NOT LIKE 'subscription_ownership_customer_conflict%' THEN RAISE EXCEPTION 'T06c2 failed: % %', v_err_state, v_err_msg; END IF;

  -- T06d: Attacker claiming B's subscription with unseen cus_att_partial (must NOT persist cus_att_partial).
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_rej_3', 'customer.subscription.updated', 200, v_uid_att, 'cus_att_partial', 'sub_b1', 'active', false, v_pstart, v_pend, v_pend, 'h');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' OR v_err_msg NOT LIKE 'subscription_ownership_subscription_conflict%' THEN RAISE EXCEPTION 'T06d failed: % %', v_err_state, v_err_msg; END IF;

  -- T06e: Cross-identifier mismatches in both directions (explicit p_uid_b and p_uid_att).
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_rej_4', 'customer.subscription.updated', 200, v_uid_b, 'cus_b1', 'sub_c1', 'active', false, v_pstart, v_pend, v_pend, 'h');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_identifier_mismatch%' THEN RAISE EXCEPTION 'T06e1 failed: % %', v_err_state, v_err_msg; END IF;

  v_caught := FALSE;
  BEGIN
    PERFORM public.service_upsert_subscription(v_uid_b, 'cus_c1', 'sub_b1', 'active', false, v_pstart, v_pend, v_pend, 'h', 200, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_identifier_mismatch%' THEN RAISE EXCEPTION 'T06e2 failed: % %', v_err_state, v_err_msg; END IF;

  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_rej_5', 'customer.subscription.updated', 200, v_uid_att, 'cus_b1', 'sub_c1', 'active', false, v_pstart, v_pend, v_pend, 'h');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_identifier_mismatch%' THEN RAISE EXCEPTION 'T06e3 failed: % %', v_err_state, v_err_msg; END IF;

  -- T06f: Customer swap on B with unseen customer ID -> 23514 customer_mismatch.
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_rej_6', 'customer.subscription.updated', 200, v_uid_b, 'cus_unseen_swap', 'sub_b1', 'active', false, v_pstart, v_pend, v_pend, 'h');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_customer_mismatch%' THEN
    RAISE EXCEPTION 'T06f failed: % %', v_err_state, v_err_msg;
  END IF;

  -- T06g: Full 7-table snapshot MUST be identical (zero partial writes, zero consumed events).
  SELECT pg_catalog.jsonb_build_object(
    'subs', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(s) ORDER BY s.user_id) FROM private.subscriptions s), '[]'::jsonb),
    'evts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(e) ORDER BY e.event_id) FROM private.stripe_webhook_events e), '[]'::jsonb),
    'eids', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(i) ORDER BY i.event_id) FROM private.stripe_webhook_event_identities i), '[]'::jsonb),
    'slinks', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(l) ORDER BY l.stripe_subscription_id) FROM private.subscription_ownership_links l), '[]'::jsonb),
    'clinks', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(c) ORDER BY c.stripe_customer_id) FROM private.checkout_customer_links c), '[]'::jsonb),
    'atts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.id) FROM private.checkout_attempts a), '[]'::jsonb),
    'keys', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(k) ORDER BY k.id) FROM private.checkout_attempt_request_keys k), '[]'::jsonb)
  ) INTO v_snap_after;
  IF v_snap_after IS DISTINCT FROM v_snap_before THEN
    RAISE EXCEPTION 'T06g failed: rejected write mutated one or more evidence tables';
  END IF;

  -- T06h: Rejected event evt_07_rej_4 was NOT consumed and succeeds when retried with valid args for B.
  v_res := public.service_apply_stripe_webhook(
    'evt_07_rej_4', 'customer.subscription.updated', 200, v_uid_b, 'cus_b1', 'sub_b1', 'active', false, v_pstart, v_pend, v_pend, 'hash_b1'
  );
  IF v_res->>'applied' IS DISTINCT FROM 'true' OR v_res->>'status' IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'T06h failed: rejected event could not be retried: %', v_res;
  END IF;

  -- T07: Duplicate, conflicting redelivery, intentional ignored, unresolved live owner, contradictory stale, legitimate stale.
  v_res := public.service_apply_stripe_webhook(
    'evt_07_c_1', 'checkout.session.completed', 1000, v_uid_c, 'cus_c1', 'sub_c1', 'active', false, v_pstart, v_pend, v_pend, 'hash_c1'
  );
  IF v_res->>'applied' IS DISTINCT FROM 'false' OR v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN
    RAISE EXCEPTION 'T07a failed: %', v_res;
  END IF;

  -- Conflicting redeliveries of evt_07_c_1 MUST fail instead of silently returning duplicate_event.
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_c_1', 'checkout.session.completed', 1000, v_uid_att, 'cus_c1', 'sub_c1', 'active', false, v_pstart, v_pend, v_pend, 'hash_c1');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' THEN RAISE EXCEPTION 'T07b1 failed: %', v_err_state; END IF;

  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_c_1', 'customer.subscription.deleted', 1000, v_uid_c, 'cus_c1', 'sub_c1', 'expired', false, v_pstart, v_pend, v_pend, 'hash_c1');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' THEN RAISE EXCEPTION 'T07b2 failed: %', v_err_state; END IF;

  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_c_1', 'checkout.session.completed', 1000, v_uid_c, 'cus_c1', 'sub_c2', 'active', false, v_pstart, v_pend, v_pend, 'hash_c2');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' THEN RAISE EXCEPTION 'T07b3 failed: %', v_err_state; END IF;

  -- Intentional ignored: unseen external identifiers + NULL status.
  v_res := public.service_apply_stripe_webhook(
    'evt_07_ign_ext', 'customer.subscription.deleted', 300, NULL, 'cus_ext_unseen', 'sub_ext_unseen', 'expired', false, v_pstart, v_pend, v_pend, 'h'
  );
  IF v_res->>'applied' IS DISTINCT FROM 'false' OR v_res->>'reason' IS DISTINCT FROM 'ignored' THEN RAISE EXCEPTION 'T07c1 failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook(
    'evt_07_ign_null', 'invoice.paid', 1003, v_uid_c, 'cus_c1', 'sub_c2', NULL, false, v_pstart, v_pend, NULL, 'hash_c2'
  );
  IF v_res->>'applied' IS DISTINCT FROM 'false' OR v_res->>'reason' IS DISTINCT FROM 'ignored' THEN RAISE EXCEPTION 'T07c2 failed: %', v_res; END IF;

  -- Actionable event with p_uid = NULL referencing known live owner MUST raise 23514 (NOT silently ignored).
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_unres_live', 'customer.subscription.updated', 1004, NULL, 'cus_c1', 'sub_c2', 'active', false, v_pstart, v_pend, v_pend, 'hash_c2');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_unresolved_owner%' THEN
    RAISE EXCEPTION 'T07d failed: % %', v_err_state, v_err_msg;
  END IF;
  IF EXISTS (SELECT 1 FROM private.stripe_webhook_events WHERE event_id = 'evt_07_unres_live') THEN
    RAISE EXCEPTION 'T07d2 failed: unresolved live-owner event was consumed';
  END IF;

  -- Contradictory stale event (cross-identifier mismatch: B's cus_b1 + C's sub_c2) -> 23514; NOT consumed.
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_stale_bad', 'customer.subscription.updated', 1, v_uid_c, 'cus_b1', 'sub_c2', 'expired', false, v_pstart, v_pend, v_pend, 'hash_c2');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_identifier_mismatch%' THEN
    RAISE EXCEPTION 'T07e1 failed: % %', v_err_state, v_err_msg;
  END IF;
  IF EXISTS (SELECT 1 FROM private.stripe_webhook_events WHERE event_id = 'evt_07_stale_bad') THEN
    RAISE EXCEPTION 'T07e2 failed: contradictory stale event was consumed';
  END IF;
  -- Separate stale single-owner conflict (both cus_b1 & sub_b1 belong to B while p_uid = C) -> 23505; NOT consumed.
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_07_stale_bad_single', 'customer.subscription.updated', 1, v_uid_c, 'cus_b1', 'sub_b1', 'expired', false, v_pstart, v_pend, v_pend, 'hash_b1');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' OR v_err_msg NOT LIKE 'subscription_ownership_customer_conflict%' THEN
    RAISE EXCEPTION 'T07e1b failed: % %', v_err_state, v_err_msg;
  END IF;
  IF EXISTS (SELECT 1 FROM private.stripe_webhook_events WHERE event_id = 'evt_07_stale_bad_single') THEN
    RAISE EXCEPTION 'T07e2b failed: single-owner conflict stale event was consumed';
  END IF;
  v_res := public.service_apply_stripe_webhook(
    'evt_07_stale_ok', 'customer.subscription.updated', 1, v_uid_c, 'cus_c1', 'sub_c2', 'expired', false, v_pstart, v_pend, v_pend, 'hash_c2'
  );
  IF v_res->>'applied' IS DISTINCT FROM 'false' OR v_res->>'reason' IS DISTINCT FROM 'stale_event' THEN
    RAISE EXCEPTION 'T07e3 failed: %', v_res;
  END IF;
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_uid_c;
  IF v_sub.status IS DISTINCT FROM 'active' THEN RAISE EXCEPTION 'T07e4 failed: stale event overwrote status'; END IF;

  -- Package B (T07f-T07p): Customer-only webhook replay identity, ignored/stale receipts, deletion, legacy events, TTL cascade.
  PERFORM public.service_upsert_subscription(v_uid_wb_a, 'cus_wb_a', 'sub_wb_a', 'active', false, v_pstart, v_pend, v_pend, 'hash_wba', 100, v_now);
  PERFORM public.service_upsert_subscription(v_uid_wb_b, 'cus_wb_b', 'sub_wb_b', 'active', false, v_pstart, v_pend, v_pend, 'hash_wbb', 100, v_now);

  -- Order A then B on customer-only charge.refunded (stripe_subscription_id = NULL).
  v_res := public.service_apply_stripe_webhook('evt_wb_ab', 'charge.refunded', 200, v_uid_wb_a, 'cus_wb_a', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T07f1 failed: %', v_res; END IF;
  SELECT * INTO v_ident FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_wb_ab';
  IF NOT FOUND OR v_ident.stripe_customer_id IS DISTINCT FROM 'cus_wb_a' OR v_ident.stripe_subscription_id IS NOT NULL OR v_ident.account_id_snapshot IS DISTINCT FROM v_uid_wb_a OR v_ident.event_created IS DISTINCT FROM 200 THEN
    RAISE EXCEPTION 'T07f2 failed: identity receipt mismatch: %', pg_catalog.to_jsonb(v_ident);
  END IF;
  -- Matching retry (even with changed derived p_status = NULL) -> duplicate_event.
  v_res := public.service_apply_stripe_webhook('evt_wb_ab', 'charge.refunded', 200, v_uid_wb_a, 'cus_wb_a', NULL, NULL, false, NULL, NULL, NULL, NULL);
  IF v_res->>'applied' IS DISTINCT FROM 'false' OR v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN RAISE EXCEPTION 'T07f3 failed: %', v_res; END IF;
  -- Conflicting replay for B with B's own customer -> 23514 subscription_webhook_event_conflict.
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_wb_ab', 'charge.refunded', 200, v_uid_wb_b, 'cus_wb_b', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_webhook_event_conflict%' THEN
    RAISE EXCEPTION 'T07g1 failed: % %', v_err_state, v_err_msg;
  END IF;
  -- Conflicting replay with altered event_created -> 23514.
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_wb_ab', 'charge.refunded', 201, v_uid_wb_a, 'cus_wb_a', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_webhook_event_conflict%' THEN
    RAISE EXCEPTION 'T07g2 failed: % %', v_err_state, v_err_msg;
  END IF;
  -- Conflicting replay for B with A's customer -> 23505.
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_wb_ab', 'charge.refunded', 200, v_uid_wb_b, 'cus_wb_a', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' THEN RAISE EXCEPTION 'T07g3 failed: %', v_err_state; END IF;

  -- Reverse order B then A.
  v_res := public.service_apply_stripe_webhook('evt_wb_ba', 'charge.refunded', 200, v_uid_wb_b, 'cus_wb_b', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T07h1 failed: %', v_res; END IF;
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_wb_ba', 'charge.refunded', 200, v_uid_wb_a, 'cus_wb_a', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_webhook_event_conflict%' THEN
    RAISE EXCEPTION 'T07h2 failed: % %', v_err_state, v_err_msg;
  END IF;

  -- Ignored unseen customer-only event: matching retry succeeds, different unseen customer rejected.
  v_res := public.service_apply_stripe_webhook('evt_wb_ign_1', 'charge.refunded', 210, NULL, 'cus_wb_u1', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  IF v_res->>'applied' IS DISTINCT FROM 'false' OR v_res->>'reason' IS DISTINCT FROM 'ignored' THEN RAISE EXCEPTION 'T07i1 failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_wb_ign_1', 'charge.refunded', 210, NULL, 'cus_wb_u1', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  IF v_res->>'applied' IS DISTINCT FROM 'false' OR v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN RAISE EXCEPTION 'T07i2 failed: %', v_res; END IF;
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_wb_ign_1', 'charge.refunded', 210, NULL, 'cus_wb_u2', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_webhook_event_conflict%' THEN
    RAISE EXCEPTION 'T07i3 failed: % %', v_err_state, v_err_msg;
  END IF;

  -- Stale event identity receipt checked on replay.
  v_res := public.service_apply_stripe_webhook('evt_wb_stale_1', 'charge.refunded', 50, v_uid_wb_a, 'cus_wb_a', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  IF v_res->>'applied' IS DISTINCT FROM 'false' OR v_res->>'reason' IS DISTINCT FROM 'stale_event' THEN RAISE EXCEPTION 'T07j1 failed: %', v_res; END IF;
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_wb_stale_1', 'charge.refunded', 50, v_uid_wb_b, 'cus_wb_b', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' THEN RAISE EXCEPTION 'T07j2 failed: %', v_err_state; END IF;

  -- Post-deletion customer-only replay: both original p_uid and derived NULL succeed; wrong customer fails.
  v_res := public.service_apply_stripe_webhook('evt_wb_del_1', 'charge.refunded', 300, v_uid_wb_del, 'cus_wb_del', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T07k1 failed: %', v_res; END IF;
  DELETE FROM auth.users WHERE id = v_uid_wb_del;
  v_res := public.service_apply_stripe_webhook('evt_wb_del_1', 'charge.refunded', 300, v_uid_wb_del, 'cus_wb_del', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  IF v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN RAISE EXCEPTION 'T07k2 failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_wb_del_1', 'charge.refunded', 300, NULL, 'cus_wb_del', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  IF v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN RAISE EXCEPTION 'T07k3 failed: %', v_res; END IF;
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_wb_del_1', 'charge.refunded', 300, v_uid_wb_a, 'cus_wb_a', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' THEN RAISE EXCEPTION 'T07k4 failed: %', v_err_state; END IF;

  -- Legacy event rows without identity receipt: matching retry succeeds WITHOUT inventing an identity row; conflict fails.
  INSERT INTO private.stripe_webhook_events (event_id, event_type, stripe_subscription_id, status_after, received_at)
  VALUES
    ('evt_leg_sub', 'customer.subscription.updated', 'sub_wb_a', 'active', v_now),
    ('evt_leg_nosub', 'charge.refunded', NULL, 'expired', v_now),
    ('evt_ttl_old', 'charge.refunded', NULL, 'expired', v_now - interval '95 days');
  INSERT INTO private.stripe_webhook_event_identities (event_id, event_created, stripe_customer_id, stripe_subscription_id, account_id_snapshot, recorded_at)
  VALUES ('evt_ttl_old', 10, 'cus_wb_a', NULL, v_uid_wb_a, v_now - interval '95 days');

  v_res := public.service_apply_stripe_webhook('evt_leg_sub', 'customer.subscription.updated', 100, v_uid_wb_a, 'cus_wb_a', 'sub_wb_a', 'active', false, v_pstart, v_pend, v_pend, 'hash_wba');
  IF v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN RAISE EXCEPTION 'T07l1 failed: %', v_res; END IF;
  v_res := public.service_apply_stripe_webhook('evt_leg_nosub', 'charge.refunded', 100, v_uid_wb_a, 'cus_wb_a', NULL, 'expired', false, NULL, NULL, v_now, NULL);
  IF v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN RAISE EXCEPTION 'T07l2 failed: %', v_res; END IF;
  IF EXISTS (SELECT 1 FROM private.stripe_webhook_event_identities WHERE event_id IN ('evt_leg_sub', 'evt_leg_nosub')) THEN
    RAISE EXCEPTION 'T07l3 failed: invented identity row for legacy event';
  END IF;
  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_leg_sub', 'customer.subscription.updated', 100, v_uid_wb_b, 'cus_wb_b', 'sub_wb_a', 'active', false, v_pstart, v_pend, v_pend, 'h');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' THEN RAISE EXCEPTION 'T07l4 failed: %', v_err_state; END IF;

  -- TTL cleanup cascades deletion of >90-day-old event to stripe_webhook_event_identities while keeping recent receipts.
  PERFORM private.run_ttl_cleanup();
  IF EXISTS (SELECT 1 FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_ttl_old') THEN
    RAISE EXCEPTION 'T07m1 failed: TTL cleanup did not cascade to identity table';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM private.stripe_webhook_event_identities WHERE event_id = 'evt_wb_ab') THEN
    RAISE EXCEPTION 'T07m2 failed: TTL cleanup removed recent identity receipt';
  END IF;

  -- T08: Account deletion preserves link evidence for both modern and pre-0007 legacy accounts.
  v_res := public.service_apply_stripe_webhook(
    'evt_del_pre', 'checkout.session.completed', 500, v_uid_del_mod, 'cus_del_mod', 'sub_del_mod', 'active', false, v_pstart, v_pend, v_pend, 'hash_del_mod'
  );
  IF v_res->>'applied' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'T08a failed: %', v_res; END IF;
  INSERT INTO private.subscriptions (
    user_id, stripe_customer_id, stripe_subscription_id, status, cancel_at_period_end,
    period_start, period_end, effective_expires_at, billing_root_hash, last_event_created, synced_at
  )
  VALUES (v_uid_del_leg, 'cus_del_leg', 'sub_del_leg', 'expired', true, v_pstart, v_now, v_now, 'hash_del_leg', 50, v_now);

  DELETE FROM auth.users WHERE id IN (v_uid_del_mod, v_uid_del_leg);
  IF EXISTS (SELECT 1 FROM private.subscriptions WHERE user_id IN (v_uid_del_mod, v_uid_del_leg)) THEN
    RAISE EXCEPTION 'T08b failed: deleted subscriptions still present';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_del_mod' AND user_id IS NULL AND account_id_snapshot = v_uid_del_mod)
     OR NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_del_mod' AND user_id IS NULL AND account_id_snapshot = v_uid_del_mod)
     OR NOT EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_del_leg' AND user_id IS NULL AND account_id_snapshot = v_uid_del_leg)
     OR NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_del_leg' AND user_id IS NULL AND account_id_snapshot = v_uid_del_leg) THEN
    RAISE EXCEPTION 'T08c failed: deletion did not preserve ownership links';
  END IF;

  IF public.service_resolve_user_by_stripe('cus_del_mod', NULL) IS NOT NULL THEN RAISE EXCEPTION 'T08d1 failed'; END IF;
  IF public.service_resolve_user_by_stripe(NULL, 'sub_del_leg') IS NOT NULL THEN RAISE EXCEPTION 'T08d2 failed'; END IF;
  v_caught := FALSE;
  BEGIN PERFORM public.service_resolve_user_by_stripe('cus_del_mod', 'sub_b1');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_identifier_mismatch%' THEN
    RAISE EXCEPTION 'T08d3 failed: % %', v_err_state, v_err_msg;
  END IF;
  v_caught := FALSE;
  BEGIN PERFORM public.service_resolve_user_by_stripe('cus_b1', 'sub_del_leg');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE, v_err_msg = MESSAGE_TEXT; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23514' OR v_err_msg NOT LIKE 'subscription_ownership_identifier_mismatch%' THEN
    RAISE EXCEPTION 'T08d4 failed: % %', v_err_state, v_err_msg;
  END IF;
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_upsert_subscription(v_uid_del_mod, 'cus_del_mod', 'sub_del_mod', 'active', false, v_pstart, v_pend, v_pend, 'h', 501, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23503' THEN RAISE EXCEPTION 'T08e1 failed: %', v_err_state; END IF;
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_del_post', 'customer.subscription.updated', 502, v_uid_att, 'cus_del_leg', 'sub_att_del', 'active', false, v_pstart, v_pend, v_pend, 'h');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23503' THEN RAISE EXCEPTION 'T08e2 failed: %', v_err_state; END IF;
  v_caught := FALSE;
  BEGIN
    PERFORM public.service_apply_stripe_webhook('evt_del_post_null', 'customer.subscription.updated', 503, NULL, 'cus_del_leg', 'sub_del_leg', 'expired', false, v_pstart, v_pend, v_pend, 'h');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23503' THEN RAISE EXCEPTION 'T08e2b failed: %', v_err_state; END IF;
  IF EXISTS (SELECT 1 FROM private.stripe_webhook_events WHERE event_id IN ('evt_del_post', 'evt_del_post_null')) THEN
    RAISE EXCEPTION 'T08e3 failed: deleted-account webhook event was consumed';
  END IF;
  -- Matching redelivery of evt_del_pre (processed BEFORE deletion) still returns duplicate_event.
  v_res := public.service_apply_stripe_webhook(
    'evt_del_pre', 'checkout.session.completed', 500, v_uid_del_mod, 'cus_del_mod', 'sub_del_mod', 'active', false, v_pstart, v_pend, v_pend, 'hash_del_mod'
  );
  IF v_res->>'applied' IS DISTINCT FROM 'false' OR v_res->>'reason' IS DISTINCT FROM 'duplicate_event' THEN
    RAISE EXCEPTION 'T08f failed: %', v_res;
  END IF;

  -- T09: Legacy duplicate records fail closed (never guess a winner) + read-only preflight detects both.
  INSERT INTO private.subscriptions (
    user_id, stripe_customer_id, stripe_subscription_id, status, cancel_at_period_end,
    period_start, period_end, effective_expires_at, billing_root_hash, last_event_created, synced_at
  )
  VALUES
    (v_uid_dup1, 'cus_legacy_dup', NULL, 'active', false, v_pstart, v_pend, v_pend, 'hd1', 1, v_now),
    (v_uid_dup2, 'cus_legacy_dup', NULL, 'expired', false, v_pstart, v_now, v_now, 'hd2', 1, v_now),
    (v_uid_dup3, NULL, 'sub_legacy_dup', 'active', false, v_pstart, v_pend, v_pend, 'hd3', 1, v_now),
    (v_uid_dup4, NULL, 'sub_legacy_dup', 'expired', false, v_pstart, v_now, v_now, 'hd4', 1, v_now);

  SELECT pg_catalog.count(*) INTO v_dup_cus_cnt
  FROM (SELECT stripe_customer_id FROM private.subscriptions WHERE stripe_customer_id IS NOT NULL GROUP BY stripe_customer_id HAVING pg_catalog.count(DISTINCT user_id) > 1) q;
  SELECT pg_catalog.count(*) INTO v_dup_sub_cnt
  FROM (SELECT stripe_subscription_id FROM private.subscriptions WHERE stripe_subscription_id IS NOT NULL GROUP BY stripe_subscription_id HAVING pg_catalog.count(DISTINCT user_id) > 1) q;
  IF v_dup_cus_cnt < 1 OR v_dup_sub_cnt < 1 THEN RAISE EXCEPTION 'T09a failed: preflight missed duplicates'; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_resolve_user_by_stripe('cus_legacy_dup', NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' THEN RAISE EXCEPTION 'T09b failed: %', v_err_state; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_resolve_user_by_stripe(NULL, 'sub_legacy_dup');
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' THEN RAISE EXCEPTION 'T09c failed: %', v_err_state; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_upsert_subscription(v_uid_dup1, NULL, NULL, 'expired', true, NULL, NULL, NULL, NULL, 2, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' THEN RAISE EXCEPTION 'T09d failed: %', v_err_state; END IF;

  v_caught := FALSE;
  BEGIN PERFORM public.service_apply_stripe_webhook('evt_07_dup_sub', 'customer.subscription.updated', 2, v_uid_dup3, NULL, NULL, 'expired', true, NULL, NULL, NULL, NULL);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23505' THEN RAISE EXCEPTION 'T09e failed: %', v_err_state; END IF;

  -- Clean unrelated account still succeeds despite legacy duplicates on other rows.
  IF public.service_resolve_user_by_stripe('cus_b1', 'sub_b1') IS DISTINCT FROM v_uid_b THEN
    RAISE EXCEPTION 'T09f failed: clean lookup broken';
  END IF;

  -- Unknown/deleted explicit p_uid rejected before any link write.
  v_caught := FALSE;
  BEGIN PERFORM public.service_upsert_subscription(v_uid_missing, 'cus_miss_07', 'sub_miss_07', 'active', false, v_pstart, v_pend, v_pend, 'h', 1, v_now);
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_err_state = RETURNED_SQLSTATE; v_caught := TRUE; END;
  IF NOT v_caught OR v_err_state IS DISTINCT FROM '23503' THEN RAISE EXCEPTION 'T09g failed: %', v_err_state; END IF;
END;
$$;

-- T10: Savepoint rollback of a claim frees identifiers cleanly for another account (fresh users created before savepoint).
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES
  ('00000000-0000-4000-7000-000000000091', 'own-07-sp1@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated'),
  ('00000000-0000-4000-7000-000000000092', 'own-07-sp2@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')
ON CONFLICT (id) DO NOTHING;

SAVEPOINT sp_claim_rollback;
DO $$
DECLARE
  v_uid_sp1 uuid := '00000000-0000-4000-7000-000000000091';
  v_now timestamptz := pg_catalog.now();
BEGIN
  PERFORM public.service_upsert_subscription(v_uid_sp1, 'cus_sp_07', 'sub_sp_07', 'active', false, v_now, v_now + interval '7 days', v_now + interval '7 days', 'hsp', 1, v_now);
  IF NOT EXISTS (SELECT 1 FROM private.subscriptions WHERE user_id = v_uid_sp1 AND stripe_customer_id = 'cus_sp_07' AND stripe_subscription_id = 'sub_sp_07')
     OR NOT EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_sp_07' AND user_id = v_uid_sp1)
     OR NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_sp_07' AND user_id = v_uid_sp1)
     OR public.service_resolve_user_by_stripe('cus_sp_07', 'sub_sp_07') IS DISTINCT FROM v_uid_sp1 THEN
    RAISE EXCEPTION 'T10a failed: initial savepoint claim missing before rollback';
  END IF;
END;
$$;
ROLLBACK TO SAVEPOINT sp_claim_rollback;
DO $$
DECLARE
  v_uid_sp2 uuid := '00000000-0000-4000-7000-000000000092';
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF EXISTS (SELECT 1 FROM private.subscriptions WHERE stripe_customer_id = 'cus_sp_07' OR stripe_subscription_id = 'sub_sp_07')
     OR EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_sp_07')
     OR EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_sp_07')
     OR public.service_resolve_user_by_stripe('cus_sp_07', 'sub_sp_07') IS NOT NULL THEN
    RAISE EXCEPTION 'T10b failed: rolled-back claim was still present';
  END IF;
  PERFORM public.service_upsert_subscription(v_uid_sp2, 'cus_sp_07', 'sub_sp_07', 'active', false, v_now, v_now + interval '7 days', v_now + interval '7 days', 'hsp', 1, v_now);
  IF public.service_resolve_user_by_stripe('cus_sp_07', 'sub_sp_07') IS DISTINCT FROM v_uid_sp2 THEN
    RAISE EXCEPTION 'T10c failed: second account could not claim rolled-back identifiers';
  END IF;
END;
$$;

-- T10b: Post-write rollback of a valid first legacy replacement restores entire pre-write state before clean retry.
INSERT INTO auth.users (id, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role)
VALUES
  ('00000000-0000-4000-7000-000000000093', 'own-07-legreprb@example.invalid', pg_catalog.now(), '{}'::jsonb, '{}'::jsonb, 'authenticated', 'authenticated')
ON CONFLICT (id) DO NOTHING;

INSERT INTO private.subscriptions (
  user_id, stripe_customer_id, stripe_subscription_id, status, cancel_at_period_end,
  period_start, period_end, effective_expires_at, billing_root_hash, last_event_created, synced_at
)
VALUES (
  '00000000-0000-4000-7000-000000000093', 'cus_lrrb', 'sub_lrrb_old', 'active', false,
  '2026-12-01T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz, '2026-12-15T00:00:00Z'::timestamptz,
  'hash_lrrb_old', 10, '2026-12-01T00:00:00Z'::timestamptz
);

SAVEPOINT sp_leg_rep_rb;
DO $$
DECLARE
  v_uid uuid := '00000000-0000-4000-7000-000000000093';
  v_sub private.subscriptions%ROWTYPE;
BEGIN
  PERFORM public.service_upsert_subscription(
    v_uid, 'cus_lrrb', 'sub_lrrb_new', 'active', false,
    '2026-12-01T00:00:00Z'::timestamptz, '2026-12-22T00:00:00Z'::timestamptz, '2026-12-22T00:00:00Z'::timestamptz,
    'hash_lrrb_new', 12, '2026-12-02T00:00:00Z'::timestamptz
  );
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_uid;
  IF v_sub.stripe_subscription_id IS DISTINCT FROM 'sub_lrrb_new'
     OR v_sub.last_event_created IS DISTINCT FROM 12
     OR NOT EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_lrrb' AND user_id = v_uid)
     OR NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_lrrb_old' AND user_id = v_uid)
     OR NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_lrrb_new' AND user_id = v_uid) THEN
    RAISE EXCEPTION 'T10b1 failed: replacement row or ownership links missing before rollback';
  END IF;
END;
$$;
ROLLBACK TO SAVEPOINT sp_leg_rep_rb;
RELEASE SAVEPOINT sp_leg_rep_rb;
DO $$
DECLARE
  v_uid uuid := '00000000-0000-4000-7000-000000000093';
  v_sub private.subscriptions%ROWTYPE;
BEGIN
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_uid;
  IF v_sub.stripe_customer_id IS DISTINCT FROM 'cus_lrrb'
     OR v_sub.stripe_subscription_id IS DISTINCT FROM 'sub_lrrb_old'
     OR v_sub.billing_root_hash IS DISTINCT FROM 'hash_lrrb_old'
     OR v_sub.last_event_created IS DISTINCT FROM 10
     OR EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_lrrb')
     OR EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id IN ('sub_lrrb_old', 'sub_lrrb_new')) THEN
    RAISE EXCEPTION 'T10b2 failed: savepoint rollback did not restore complete pre-write legacy state: %', pg_catalog.to_jsonb(v_sub);
  END IF;
  PERFORM public.service_upsert_subscription(
    v_uid, 'cus_lrrb', 'sub_lrrb_new', 'active', false,
    '2026-12-01T00:00:00Z'::timestamptz, '2026-12-22T00:00:00Z'::timestamptz, '2026-12-22T00:00:00Z'::timestamptz,
    'hash_lrrb_new', 12, '2026-12-02T00:00:00Z'::timestamptz
  );
  SELECT * INTO v_sub FROM private.subscriptions WHERE user_id = v_uid;
  IF v_sub.stripe_subscription_id IS DISTINCT FROM 'sub_lrrb_new'
     OR NOT EXISTS (SELECT 1 FROM private.checkout_customer_links WHERE stripe_customer_id = 'cus_lrrb' AND user_id = v_uid)
     OR NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_lrrb_old' AND user_id = v_uid)
     OR NOT EXISTS (SELECT 1 FROM private.subscription_ownership_links WHERE stripe_subscription_id = 'sub_lrrb_new' AND user_id = v_uid) THEN
    RAISE EXCEPTION 'T10b3 failed: clean retry after rollback failed';
  END IF;
END;
$$;

-- T11: Immutability triggers and table privilege checks for service_role, authenticated, anon.
DO $$
DECLARE
  v_denied boolean := FALSE;
BEGIN
  BEGIN
    UPDATE private.subscription_ownership_links SET account_id_snapshot = '00000000-0000-4000-7000-00000000ffff' WHERE stripe_subscription_id = 'sub_b1';
  EXCEPTION WHEN check_violation THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T11a failed: subscription_ownership_links was mutable'; END IF;
  v_denied := FALSE;
  BEGIN
    UPDATE private.stripe_webhook_event_identities SET stripe_customer_id = 'cus_tampered' WHERE event_id = 'evt_wb_ab';
  EXCEPTION WHEN check_violation THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T11a2 failed: stripe_webhook_event_identities was mutable'; END IF;
END;
$$;

SET LOCAL ROLE service_role;
DO $$
DECLARE
  v_denied boolean := FALSE;
BEGIN
  BEGIN INSERT INTO private.subscription_ownership_links (stripe_subscription_id, account_id_snapshot) VALUES ('sub_bypass', '00000000-0000-4000-7000-000000000001');
  EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T11b failed: service_role inserted ownership link'; END IF;
  v_denied := FALSE;
  BEGIN UPDATE private.subscription_ownership_links SET account_id_snapshot = '00000000-0000-4000-7000-000000000001' WHERE FALSE;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T11c failed: service_role updated ownership link'; END IF;
  v_denied := FALSE;
  BEGIN INSERT INTO private.stripe_webhook_event_identities (event_id, event_created) VALUES ('evt_bypass', 1);
  EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T11c2 failed: service_role inserted webhook identity'; END IF;
  v_denied := FALSE;
  BEGIN UPDATE private.stripe_webhook_event_identities SET stripe_customer_id = 'cus_x' WHERE FALSE;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T11c3 failed: service_role updated webhook identity'; END IF;
END;
$$;
RESET ROLE;

SET LOCAL ROLE authenticated;
DO $$
DECLARE v_denied boolean := FALSE;
BEGIN
  BEGIN PERFORM * FROM private.subscription_ownership_links LIMIT 1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T11d failed: authenticated read ownership links'; END IF;
  v_denied := FALSE;
  BEGIN PERFORM * FROM private.stripe_webhook_event_identities LIMIT 1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T11d2 failed: authenticated read webhook identities'; END IF;
END;
$$;
RESET ROLE;

SET LOCAL ROLE anon;
DO $$
DECLARE v_denied boolean := FALSE;
BEGIN
  BEGIN PERFORM * FROM private.subscription_ownership_links LIMIT 1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T11e failed: anon read ownership links'; END IF;
  v_denied := FALSE;
  BEGIN PERFORM * FROM private.stripe_webhook_event_identities LIMIT 1;
  EXCEPTION WHEN insufficient_privilege THEN v_denied := TRUE; END;
  IF NOT v_denied THEN RAISE EXCEPTION 'T11e2 failed: anon read webhook identities'; END IF;
END;
$$;
RESET ROLE;

-- T12: Default rollback leaves zero synthetic rows.
ROLLBACK;
