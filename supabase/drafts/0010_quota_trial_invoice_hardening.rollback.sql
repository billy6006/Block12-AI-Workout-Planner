-- ============================================================================
-- DRAFT ROLLBACK SCRIPT — DO NOT EXECUTE AGAINST PRODUCTION OR SHARED DBs.
-- Block12 Section 187: Reversible, non-destructive rollback for
-- supabase/migrations/0010_quota_trial_invoice_hardening.sql
--
-- Status: UNEXECUTED static draft.
-- IMPORTANT: Invoke with psql -X -v ON_ERROR_STOP=1 (NO --single-transaction).
-- Restores exact 0009 RPC signatures and preserves populated 0010 tables.
-- ============================================================================

BEGIN;

-- 1. Drop trigger and 0010-only RPCs
DROP TRIGGER IF EXISTS trg_sync_subscription_failure_on_replacement ON private.subscriptions;
DROP FUNCTION IF EXISTS private.sync_subscription_failure_on_replacement();

DROP FUNCTION IF EXISTS public.service_get_pro_quota_usage(uuid, text, timestamptz, integer);
DROP FUNCTION IF EXISTS public.service_check_trial_redemption(text, text, text[]);
DROP FUNCTION IF EXISTS public.service_record_trial_redemption(uuid, text, text, text[], text, text);
DROP FUNCTION IF EXISTS public.service_record_or_get_first_payment_failure(uuid, text, text, bigint, integer);
DROP FUNCTION IF EXISTS public.service_clear_payment_failure(uuid, text, text, bigint);

-- 2. Restore exact 0009 trial-redemption RPCs
CREATE OR REPLACE FUNCTION public.service_check_trial_redemption(
  p_offer_id text,
  p_email_hash text DEFAULT NULL,
  p_card_fingerprint_hash text DEFAULT NULL
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM private.trial_redemptions t
    WHERE t.offer_id = pg_catalog.btrim(p_offer_id)
      AND (
        (p_email_hash IS NOT NULL AND t.identity_type = 'email_hmac' AND t.identity_hash = p_email_hash)
        OR (p_card_fingerprint_hash IS NOT NULL AND t.identity_type = 'card_fingerprint_hmac' AND t.identity_hash = p_card_fingerprint_hash)
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.service_record_trial_redemption(
  p_uid uuid,
  p_offer_id text,
  p_email_hash text DEFAULT NULL,
  p_card_fingerprint_hash text DEFAULT NULL,
  p_stripe_customer_id text DEFAULT NULL,
  p_stripe_subscription_id text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_offer text := NULLIF(pg_catalog.btrim(COALESCE(p_offer_id, '')), '');
  v_email text := NULLIF(pg_catalog.btrim(COALESCE(p_email_hash, '')), '');
  v_card text := NULLIF(pg_catalog.btrim(COALESCE(p_card_fingerprint_hash, '')), '');
BEGIN
  IF p_uid IS NULL OR v_offer IS NULL THEN
    RETURN;
  END IF;
  IF v_email IS NOT NULL THEN
    INSERT INTO private.trial_redemptions (
      identity_type, identity_hash, offer_id, first_account_id,
      stripe_customer_id, stripe_subscription_id, redeemed_at
    ) VALUES (
      'email_hmac', v_email, v_offer, p_uid,
      p_stripe_customer_id, p_stripe_subscription_id, pg_catalog.now()
    ) ON CONFLICT (identity_type, identity_hash, offer_id) DO NOTHING;
  END IF;
  IF v_card IS NOT NULL THEN
    INSERT INTO private.trial_redemptions (
      identity_type, identity_hash, offer_id, first_account_id,
      stripe_customer_id, stripe_subscription_id, redeemed_at
    ) VALUES (
      'card_fingerprint_hmac', v_card, v_offer, p_uid,
      p_stripe_customer_id, p_stripe_subscription_id, pg_catalog.now()
    ) ON CONFLICT (identity_type, identity_hash, offer_id) DO NOTHING;
  END IF;
END;
$$;

-- 3. Restore exact 0009 payment failure RPCs
CREATE OR REPLACE FUNCTION public.service_record_or_get_first_payment_failure(
  p_uid uuid,
  p_invoice_id text,
  p_event_created bigint
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_inv text := NULLIF(pg_catalog.btrim(COALESCE(p_invoice_id, '')), '');
  v_existing_inv text;
  v_existing_ts bigint;
BEGIN
  IF p_uid IS NULL OR v_inv IS NULL OR p_event_created IS NULL OR p_event_created <= 0 THEN
    RETURN NULL;
  END IF;

  SELECT s.first_failed_invoice_id, s.first_payment_failure_at
  INTO v_existing_inv, v_existing_ts
  FROM private.subscriptions s
  WHERE s.user_id = p_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN p_event_created;
  END IF;

  IF v_existing_inv = v_inv AND v_existing_ts IS NOT NULL AND v_existing_ts > 0 THEN
    IF p_event_created < v_existing_ts THEN
      UPDATE private.subscriptions SET first_payment_failure_at = p_event_created WHERE user_id = p_uid;
      RETURN p_event_created;
    END IF;
    RETURN v_existing_ts;
  END IF;

  UPDATE private.subscriptions
  SET first_failed_invoice_id = v_inv, first_payment_failure_at = p_event_created
  WHERE user_id = p_uid;
  RETURN p_event_created;
END;
$$;

CREATE OR REPLACE FUNCTION public.service_clear_payment_failure(p_uid uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_uid IS NULL THEN RETURN; END IF;
  UPDATE private.subscriptions
  SET first_failed_invoice_id = NULL, first_payment_failure_at = NULL
  WHERE user_id = p_uid;
END;
$$;

-- 4. Restore 0009 service_reserve_pro_quota_lease and get_pro_quota_status
CREATE OR REPLACE FUNCTION public.service_reserve_pro_quota_lease(
  p_billing_root_hash text,
  p_period_start timestamptz,
  p_period_end timestamptz,
  p_idempotency_key text,
  p_uid uuid,
  p_intake_fingerprint text,
  p_lease_seconds integer DEFAULT 180,
  p_quota_limit integer DEFAULT 3
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_existing private.pro_quota_reservations%ROWTYPE;
  v_released_hour integer := 0;
  v_released_cycle integer := 0;
  v_active_count integer := 0;
  v_effective_limit integer := LEAST(GREATEST(COALESCE(p_quota_limit, 3), 0), 100);
  v_new_lease_expires timestamptz := pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds);
BEGIN
  IF p_uid IS NULL THEN
    RAISE EXCEPTION 'service_reserve_pro_quota_lease requires p_uid' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_billing_root_hash, 0));
  SELECT * INTO v_existing FROM private.pro_quota_reservations WHERE user_id = p_uid AND idempotency_key = p_idempotency_key FOR UPDATE;
  IF FOUND THEN
    IF v_existing.status = 'released' THEN RETURN pg_catalog.jsonb_build_object('status', 'key_already_released');
    ELSIF v_existing.status = 'committed' THEN RETURN pg_catalog.jsonb_build_object('status', 'replay');
    ELSIF v_existing.status = 'reserved' AND v_existing.lease_expires_at > pg_catalog.now() THEN RETURN pg_catalog.jsonb_build_object('status', 'in_flight');
    END IF;
  END IF;
  SELECT
    COALESCE(pg_catalog.count(*) FILTER (WHERE status = 'released' AND created_at >= pg_catalog.now() - interval '1 hour'), 0),
    COALESCE(pg_catalog.count(*) FILTER (WHERE status = 'released' AND period_start >= (p_period_start - interval '5 minutes')), 0)
  INTO v_released_hour, v_released_cycle
  FROM private.pro_quota_reservations WHERE billing_root_hash = p_billing_root_hash;
  IF v_released_hour >= 5 THEN RETURN pg_catalog.jsonb_build_object('status', 'rate_limited_hourly'); END IF;
  IF v_released_cycle >= 10 THEN RETURN pg_catalog.jsonb_build_object('status', 'rate_limited_cycle'); END IF;
  SELECT COUNT(*) INTO v_active_count FROM private.pro_quota_reservations
  WHERE billing_root_hash = p_billing_root_hash
    AND period_start >= (p_period_start - interval '5 minutes')
    AND NOT (user_id IS NOT DISTINCT FROM p_uid AND idempotency_key = p_idempotency_key)
    AND (status = 'committed' OR (status = 'reserved' AND lease_expires_at > pg_catalog.now()));
  IF v_active_count >= v_effective_limit THEN RETURN pg_catalog.jsonb_build_object('status', 'quota_exhausted'); END IF;
  INSERT INTO private.pro_quota_reservations (billing_root_hash, period_start, period_end, idempotency_key, user_id, intake_fingerprint, status, lease_expires_at)
  VALUES (p_billing_root_hash, p_period_start, p_period_end, p_idempotency_key, p_uid, p_intake_fingerprint, 'reserved', v_new_lease_expires)
  ON CONFLICT (user_id, idempotency_key) DO UPDATE SET
    billing_root_hash = EXCLUDED.billing_root_hash, period_start = EXCLUDED.period_start, period_end = EXCLUDED.period_end,
    intake_fingerprint = EXCLUDED.intake_fingerprint, status = 'reserved', lease_expires_at = EXCLUDED.lease_expires_at;
  RETURN pg_catalog.jsonb_build_object('status', 'reserved', 'lease_expires_at', v_new_lease_expires);
END;
$$;

CREATE OR REPLACE FUNCTION public.get_pro_quota_status()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_sub private.subscriptions%ROWTYPE;
  v_has_sub boolean := false;
  v_effective_status text := 'none';
  v_period_start timestamptz := NULL;
  v_period_end timestamptz := NULL;
  v_billing_hash text := NULL;
  v_cancel_at_period_end boolean := false;
  v_committed integer := 0;
  v_reserved integer := 0;
  v_has_active_cloud_data boolean := false;
  v_active_plan_activated_at timestamptz := NULL;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'unauthorized' USING ERRCODE = 'insufficient_privilege'; END IF;
  SELECT * INTO v_sub FROM private.subscriptions s WHERE s.user_id = v_uid;
  v_has_sub := FOUND;
  IF v_has_sub THEN
    IF v_sub.status IN ('active', 'in_grace_period') AND v_sub.effective_expires_at IS NOT NULL AND v_sub.effective_expires_at > pg_catalog.now() THEN
      v_effective_status := v_sub.status; v_period_start := v_sub.period_start; v_period_end := v_sub.period_end;
      v_billing_hash := v_sub.billing_root_hash; v_cancel_at_period_end := COALESCE(v_sub.cancel_at_period_end, false);
    ELSE
      v_effective_status := 'expired'; v_period_end := v_sub.period_end; v_cancel_at_period_end := COALESCE(v_sub.cancel_at_period_end, false);
    END IF;
  END IF;
  IF v_effective_status IN ('none', 'expired') AND private.is_comped_user(v_uid) THEN
    v_effective_status := 'active';
    v_period_start := pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    v_period_end := v_period_start + interval '1 month';
    v_billing_hash := private.comped_billing_hash(v_uid);
    v_cancel_at_period_end := false;
  END IF;
  IF v_billing_hash IS NOT NULL AND v_period_start IS NOT NULL THEN
    SELECT
      COALESCE(pg_catalog.count(*) FILTER (WHERE r.status = 'committed'), 0),
      COALESCE(pg_catalog.count(*) FILTER (WHERE r.status = 'reserved' AND r.lease_expires_at > pg_catalog.now()), 0)
    INTO v_committed, v_reserved
    FROM private.pro_quota_reservations r
    WHERE r.billing_root_hash = v_billing_hash AND r.period_start >= (v_period_start - interval '5 minutes');
  END IF;
  IF v_effective_status IN ('active', 'in_grace_period') THEN
    SELECT (p.id IS NOT NULL), p.created_at INTO v_has_active_cloud_data, v_active_plan_activated_at
    FROM public.user_profiles up LEFT JOIN public.plans p ON p.id = up.active_plan_id AND p.user_id = v_uid
    WHERE up.user_id = v_uid;
    IF NOT FOUND THEN v_has_active_cloud_data := EXISTS (SELECT 1 FROM public.plans WHERE user_id = v_uid); END IF;
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'status', v_effective_status, 'remaining_plans', GREATEST(0, 3 - (v_committed + v_reserved)),
    'reserved_plans', v_reserved, 'period_end', v_period_end,
    'cancel_at_period_end', v_cancel_at_period_end,
    'has_active_cloud_data', COALESCE(v_has_active_cloud_data, false),
    'active_plan_activated_at', v_active_plan_activated_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_pro_quota_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_pro_quota_status() TO authenticated;

-- 5. Restrict restored service_* RPCs strictly to service_role
DO $$
DECLARE
  v_fn text;
  v_service_fns text[] := ARRAY[
    'public.service_reserve_pro_quota_lease(text, timestamptz, timestamptz, text, uuid, text, integer, integer)',
    'public.service_check_trial_redemption(text, text, text)',
    'public.service_record_trial_redemption(uuid, text, text, text, text, text)',
    'public.service_record_or_get_first_payment_failure(uuid, text, bigint)',
    'public.service_clear_payment_failure(uuid)'
  ];
BEGIN
  FOREACH v_fn IN ARRAY v_service_fns LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || v_fn || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || v_fn || ' TO service_role';
  END LOOP;
END;
$$;

-- 6. Non-destructively drop 0010 tables ONLY if empty
DO $$
DECLARE
  v_cnt bigint := 0;
BEGIN
  IF pg_catalog.to_regclass('private.account_quota_policies') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE private.account_quota_policies IN ACCESS EXCLUSIVE MODE';
    SELECT pg_catalog.count(*) INTO v_cnt FROM private.account_quota_policies;
    IF v_cnt = 0 THEN
      DROP TABLE private.account_quota_policies;
    ELSE
      RAISE NOTICE 'rollback 0010: private.account_quota_policies (% row(s)) preserved intact.', v_cnt;
    END IF;
  END IF;

  IF pg_catalog.to_regclass('private.subscription_invoice_failures') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE private.subscription_invoice_failures IN ACCESS EXCLUSIVE MODE';
    SELECT pg_catalog.count(*) INTO v_cnt FROM private.subscription_invoice_failures;
    IF v_cnt = 0 THEN
      DROP TABLE private.subscription_invoice_failures;
    ELSE
      RAISE NOTICE 'rollback 0010: private.subscription_invoice_failures (% row(s)) preserved intact.', v_cnt;
    END IF;
  END IF;
END;
$$;

COMMIT;
