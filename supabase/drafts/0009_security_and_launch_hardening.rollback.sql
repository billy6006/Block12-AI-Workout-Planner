-- ============================================================================
-- DRAFT ROLLBACK SCRIPT — DO NOT EXECUTE AGAINST PRODUCTION OR SHARED DBs.
-- Block12 Section 187: Reversible, non-destructive rollback for
-- supabase/migrations/0009_security_and_launch_hardening.sql
--
-- Status: UNEXECUTED static draft.
-- IMPORTANT: Invoke with psql -X -v ON_ERROR_STOP=1 (NO --single-transaction).
-- Prerequisite: Roll back 0010 first if 0010 is currently applied.
-- ============================================================================

BEGIN;

-- 1. Drop 0009-only RPCs
DROP FUNCTION IF EXISTS public.service_check_rate_limit(text, integer, integer);
DROP FUNCTION IF EXISTS public.service_get_account_billing_snapshot(uuid);
DROP FUNCTION IF EXISTS public.service_clear_payment_failure(uuid);
DROP FUNCTION IF EXISTS public.service_record_or_get_first_payment_failure(uuid, text, bigint);
DROP FUNCTION IF EXISTS public.service_record_trial_redemption(uuid, text, text, text, text, text);
DROP FUNCTION IF EXISTS public.service_check_trial_redemption(text, text, text);

-- 2. Restore 0003 7-argument service_reserve_pro_quota_lease
DROP FUNCTION IF EXISTS public.service_reserve_pro_quota_lease(text, timestamptz, timestamptz, text, uuid, text, integer, integer);

CREATE OR REPLACE FUNCTION public.service_reserve_pro_quota_lease(
  p_billing_root_hash text,
  p_period_start timestamptz,
  p_period_end timestamptz,
  p_idempotency_key text,
  p_uid uuid,
  p_intake_fingerprint text,
  p_lease_seconds integer DEFAULT 180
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
  v_new_lease_expires timestamptz := pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds);
BEGIN
  IF p_uid IS NULL THEN
    RAISE EXCEPTION 'service_reserve_pro_quota_lease requires p_uid'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_billing_root_hash, 0)
  );

  SELECT * INTO v_existing
  FROM private.pro_quota_reservations
  WHERE user_id = p_uid
    AND idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status = 'released' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'key_already_released');
    ELSIF v_existing.status = 'committed' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'replay');
    ELSIF v_existing.status = 'reserved' AND v_existing.lease_expires_at > pg_catalog.now() THEN
      RETURN pg_catalog.jsonb_build_object('status', 'in_flight');
    END IF;
  END IF;

  SELECT
    COALESCE(pg_catalog.count(*) FILTER (WHERE status = 'released' AND created_at >= pg_catalog.now() - interval '1 hour'), 0),
    COALESCE(pg_catalog.count(*) FILTER (WHERE status = 'released' AND period_start >= (p_period_start - interval '5 minutes')), 0)
  INTO v_released_hour, v_released_cycle
  FROM private.pro_quota_reservations
  WHERE billing_root_hash = p_billing_root_hash;

  IF v_released_hour >= 5 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'rate_limited_hourly');
  END IF;
  IF v_released_cycle >= 10 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'rate_limited_cycle');
  END IF;

  SELECT COUNT(*) INTO v_active_count
  FROM private.pro_quota_reservations
  WHERE billing_root_hash = p_billing_root_hash
    AND period_start >= (p_period_start - interval '5 minutes')
    AND NOT (user_id IS NOT DISTINCT FROM p_uid AND idempotency_key = p_idempotency_key)
    AND (status = 'committed' OR (status = 'reserved' AND lease_expires_at > pg_catalog.now()));

  IF v_active_count >= 3 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'quota_exhausted');
  END IF;

  INSERT INTO private.pro_quota_reservations (
    billing_root_hash, period_start, period_end, idempotency_key,
    user_id, intake_fingerprint, status, lease_expires_at
  )
  VALUES (
    p_billing_root_hash, p_period_start, p_period_end, p_idempotency_key,
    p_uid, p_intake_fingerprint, 'reserved', v_new_lease_expires
  )
  ON CONFLICT (user_id, idempotency_key) DO UPDATE SET
    billing_root_hash = EXCLUDED.billing_root_hash,
    period_start = EXCLUDED.period_start,
    period_end = EXCLUDED.period_end,
    intake_fingerprint = EXCLUDED.intake_fingerprint,
    status = 'reserved',
    lease_expires_at = EXCLUDED.lease_expires_at;

  RETURN pg_catalog.jsonb_build_object('status', 'reserved', 'lease_expires_at', v_new_lease_expires);
END;
$$;

REVOKE ALL ON FUNCTION public.service_reserve_pro_quota_lease(text, timestamptz, timestamptz, text, uuid, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_reserve_pro_quota_lease(text, timestamptz, timestamptz, text, uuid, text, integer) TO service_role;

-- 3. Restore 0002 run_ttl_cleanup (without edge_rate_limits)
CREATE OR REPLACE FUNCTION private.run_ttl_cleanup()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM private.pro_generation_idempotency WHERE expires_at <= pg_catalog.now();
  DELETE FROM private.generation_audit WHERE created_at <= pg_catalog.now() - interval '90 days';
  DELETE FROM private.stripe_webhook_events WHERE received_at <= pg_catalog.now() - interval '90 days';
  DELETE FROM private.pro_quota_reservations WHERE period_end <= pg_catalog.now() - interval '7 days';
END;
$$;

REVOKE ALL ON FUNCTION private.run_ttl_cleanup() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.run_ttl_cleanup() TO service_role;

-- 4. Restore 0002 get_pro_quota_status and 0008 service_get_subscription (UID-based comped hash)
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
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'unauthorized' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT * INTO v_sub FROM private.subscriptions s WHERE s.user_id = v_uid;
  v_has_sub := FOUND;

  IF v_has_sub THEN
    IF v_sub.status IN ('active', 'in_grace_period')
       AND v_sub.effective_expires_at IS NOT NULL
       AND v_sub.effective_expires_at > pg_catalog.now() THEN
      v_effective_status := v_sub.status;
      v_period_start := v_sub.period_start;
      v_period_end := v_sub.period_end;
      v_billing_hash := v_sub.billing_root_hash;
      v_cancel_at_period_end := COALESCE(v_sub.cancel_at_period_end, false);
    ELSE
      v_effective_status := 'expired';
      v_period_end := v_sub.period_end;
      v_cancel_at_period_end := COALESCE(v_sub.cancel_at_period_end, false);
    END IF;
  END IF;

  IF v_effective_status IN ('none', 'expired') AND private.is_comped_user(v_uid) THEN
    v_effective_status := 'active';
    v_period_start := pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    v_period_end := v_period_start + interval '1 month';
    v_billing_hash := 'comped:' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_uid::text, 'UTF8')), 'hex');
    v_cancel_at_period_end := false;
  END IF;

  IF v_billing_hash IS NOT NULL AND v_period_start IS NOT NULL THEN
    SELECT
      COALESCE(pg_catalog.count(*) FILTER (WHERE r.status = 'committed'), 0),
      COALESCE(pg_catalog.count(*) FILTER (WHERE r.status = 'reserved' AND r.lease_expires_at > pg_catalog.now()), 0)
    INTO v_committed, v_reserved
    FROM private.pro_quota_reservations r
    WHERE r.billing_root_hash = v_billing_hash
      AND r.period_start >= (v_period_start - interval '5 minutes');
  END IF;

  IF v_effective_status IN ('active', 'in_grace_period') THEN
    SELECT (p.id IS NOT NULL), p.created_at
    INTO v_has_active_cloud_data, v_active_plan_activated_at
    FROM public.user_profiles up
    LEFT JOIN public.plans p ON p.id = up.active_plan_id AND p.user_id = v_uid
    WHERE up.user_id = v_uid;
    IF NOT FOUND THEN
      v_has_active_cloud_data := EXISTS (SELECT 1 FROM public.plans WHERE user_id = v_uid);
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', v_effective_status,
    'remaining_plans', GREATEST(0, 3 - (v_committed + v_reserved)),
    'reserved_plans', v_reserved,
    'period_end', v_period_end,
    'cancel_at_period_end', v_cancel_at_period_end,
    'has_active_cloud_data', COALESCE(v_has_active_cloud_data, false),
    'active_plan_activated_at', v_active_plan_activated_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_pro_quota_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_pro_quota_status() TO authenticated;

CREATE OR REPLACE FUNCTION public.service_get_subscription(p_uid uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub private.subscriptions%ROWTYPE;
  v_has_sub boolean := false;
  v_comped boolean := private.is_comped_user(p_uid);
  v_comped_start timestamptz := pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_comped_end timestamptz := v_comped_start + interval '1 month';
  v_comped_hash text := 'comped:' || pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_uid::text, 'UTF8')), 'hex');
BEGIN
  SELECT * INTO v_sub FROM private.subscriptions s WHERE s.user_id = p_uid;
  v_has_sub := FOUND;

  IF v_has_sub
     AND v_sub.status IN ('active', 'in_grace_period')
     AND v_sub.effective_expires_at IS NOT NULL
     AND v_sub.effective_expires_at > pg_catalog.now() THEN
    RETURN pg_catalog.jsonb_build_object(
      'found', true, 'is_comped', false, 'user_id', v_sub.user_id,
      'stripe_customer_id', v_sub.stripe_customer_id,
      'stripe_subscription_id', v_sub.stripe_subscription_id,
      'status', v_sub.status, 'cancel_at_period_end', v_sub.cancel_at_period_end,
      'period_start', v_sub.period_start, 'period_end', v_sub.period_end,
      'effective_expires_at', v_sub.effective_expires_at,
      'billing_root_hash', v_sub.billing_root_hash,
      'last_event_created', v_sub.last_event_created, 'synced_at', v_sub.synced_at,
      'state_revision', v_sub.state_revision,
      'current_subscription_bound_at', v_sub.current_subscription_bound_at,
      'needs_reconciliation', v_sub.needs_reconciliation,
      'reconciliation_reason', v_sub.reconciliation_reason
    );
  END IF;

  IF v_comped THEN
    RETURN pg_catalog.jsonb_build_object(
      'found', true, 'is_comped', true, 'user_id', p_uid,
      'stripe_customer_id', CASE WHEN v_has_sub THEN v_sub.stripe_customer_id ELSE NULL END,
      'stripe_subscription_id', NULL, 'status', 'active', 'cancel_at_period_end', false,
      'period_start', v_comped_start, 'period_end', v_comped_end,
      'effective_expires_at', v_comped_end, 'billing_root_hash', v_comped_hash,
      'last_event_created', CASE WHEN v_has_sub THEN v_sub.last_event_created ELSE 0 END,
      'synced_at', pg_catalog.now(),
      'state_revision', CASE WHEN v_has_sub THEN v_sub.state_revision ELSE 0 END,
      'current_subscription_bound_at', CASE WHEN v_has_sub THEN v_sub.current_subscription_bound_at ELSE NULL END,
      'needs_reconciliation', CASE WHEN v_has_sub THEN v_sub.needs_reconciliation ELSE FALSE END,
      'reconciliation_reason', CASE WHEN v_has_sub THEN v_sub.reconciliation_reason ELSE NULL END
    );
  END IF;

  IF NOT v_has_sub THEN
    RETURN pg_catalog.jsonb_build_object(
      'found', false, 'is_comped', false, 'state_revision', 0, 'needs_reconciliation', false
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'found', true, 'is_comped', false, 'user_id', v_sub.user_id,
    'stripe_customer_id', v_sub.stripe_customer_id,
    'stripe_subscription_id', v_sub.stripe_subscription_id,
    'status', CASE WHEN v_sub.effective_expires_at IS NOT NULL AND v_sub.effective_expires_at <= pg_catalog.now() THEN 'expired' ELSE v_sub.status END,
    'cancel_at_period_end', v_sub.cancel_at_period_end,
    'period_start', v_sub.period_start, 'period_end', v_sub.period_end,
    'effective_expires_at', v_sub.effective_expires_at,
    'billing_root_hash', v_sub.billing_root_hash,
    'last_event_created', v_sub.last_event_created, 'synced_at', v_sub.synced_at,
    'state_revision', v_sub.state_revision,
    'current_subscription_bound_at', v_sub.current_subscription_bound_at,
    'needs_reconciliation', v_sub.needs_reconciliation,
    'reconciliation_reason', v_sub.reconciliation_reason
  );
END;
$$;

REVOKE ALL ON FUNCTION public.service_get_subscription(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.service_get_subscription(uuid) TO service_role;

DROP FUNCTION IF EXISTS private.comped_billing_hash(uuid);

-- 5. Restore 0001 write policies & privileges on user_profiles and plans
GRANT INSERT, UPDATE, DELETE ON TABLE public.user_profiles TO authenticated;
GRANT INSERT, UPDATE, DELETE ON TABLE public.plans TO authenticated;

CREATE POLICY user_profiles_insert_pro ON public.user_profiles
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND private.has_active_pro(auth.uid()));
CREATE POLICY user_profiles_update_pro ON public.user_profiles
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id AND private.has_active_pro(auth.uid()))
  WITH CHECK (auth.uid() = user_id AND private.has_active_pro(auth.uid()));
CREATE POLICY user_profiles_delete_pro ON public.user_profiles
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id AND private.has_active_pro(auth.uid()));

CREATE POLICY plans_insert_pro ON public.plans
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id AND private.has_active_pro(auth.uid()));
CREATE POLICY plans_update_pro ON public.plans
  FOR UPDATE TO authenticated
  USING (auth.uid() = user_id AND private.has_active_pro(auth.uid()))
  WITH CHECK (auth.uid() = user_id AND private.has_active_pro(auth.uid()));
CREATE POLICY plans_delete_pro ON public.plans
  FOR DELETE TO authenticated
  USING (auth.uid() = user_id AND private.has_active_pro(auth.uid()));

-- 6. Non-destructively drop 0009 tables/columns ONLY if empty
DO $$
DECLARE
  v_cnt bigint := 0;
BEGIN
  IF pg_catalog.to_regclass('private.trial_redemptions') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE private.trial_redemptions IN ACCESS EXCLUSIVE MODE';
    SELECT pg_catalog.count(*) INTO v_cnt FROM private.trial_redemptions;
    IF v_cnt = 0 THEN
      DROP TABLE private.trial_redemptions;
    ELSE
      RAISE NOTICE 'rollback 0009: private.trial_redemptions (% row(s)) preserved intact.', v_cnt;
    END IF;
  END IF;

  IF pg_catalog.to_regclass('private.edge_rate_limits') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE private.edge_rate_limits IN ACCESS EXCLUSIVE MODE';
    SELECT pg_catalog.count(*) INTO v_cnt FROM private.edge_rate_limits;
    IF v_cnt = 0 THEN
      DROP TABLE private.edge_rate_limits;
    ELSE
      RAISE NOTICE 'rollback 0009: private.edge_rate_limits (% row(s)) preserved intact.', v_cnt;
    END IF;
  END IF;

  SELECT pg_catalog.count(*) INTO v_cnt
  FROM private.subscriptions
  WHERE first_failed_invoice_id IS NOT NULL OR first_payment_failure_at IS NOT NULL;
  IF v_cnt = 0 THEN
    ALTER TABLE private.subscriptions
      DROP COLUMN IF EXISTS first_failed_invoice_id,
      DROP COLUMN IF EXISTS first_payment_failure_at;
  ELSE
    RAISE NOTICE 'rollback 0009: failure tracking columns on private.subscriptions preserved (% row(s) populated).', v_cnt;
  END IF;

  SELECT pg_catalog.count(*) INTO v_cnt
  FROM private.pro_quota_reservations
  WHERE user_id IS NULL;
  IF v_cnt = 0 THEN
    ALTER TABLE private.pro_quota_reservations DROP CONSTRAINT IF EXISTS fk_pro_quota_reservations_user;
    ALTER TABLE private.pro_quota_reservations ALTER COLUMN user_id SET NOT NULL;
    ALTER TABLE private.pro_quota_reservations
      ADD CONSTRAINT fk_pro_quota_reservations_user
      FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
  ELSE
    RAISE NOTICE 'rollback 0009: nullable user_id on private.pro_quota_reservations preserved (% orphaned row(s)).', v_cnt;
  END IF;
END;
$$;

COMMIT;
