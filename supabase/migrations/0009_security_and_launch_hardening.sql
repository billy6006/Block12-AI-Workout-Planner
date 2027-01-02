-- ============================================================================
-- Migration 0009 — Pre-Launch Security, Billing, Quota & Rate-Limit Hardening
--
-- Prerequisites:
--   - Migrations 0001-0008 applied in order.
--
-- What this migration hardens:
--   1. Preserves private.pro_quota_reservations across auth.users deletion
--      (ON DELETE SET NULL instead of ON DELETE CASCADE) and binds comped
--      billing_root_hash to normalized lowercase email so delete-and-recreate
--      cannot reset AI quota or rate limits.
--   2. Adds private.trial_redemptions ledger (non-cascading, keyed by HMAC of
--      normalized email and Stripe card fingerprint) + service_check_trial_redemption
--      and service_record_trial_redemption RPCs to prevent unlimited free trials.
--   3. Replaces hardcoded 3-plan quota check in service_reserve_pro_quota_lease
--      with explicit p_quota_limit parameter (default 3, clamped 0..100) so
--      trial vs. paid allowances are enforced server-side in Postgres.
--   4. Persists first_failed_invoice_id & first_payment_failure_at on
--      private.subscriptions + RPCs so stripe-webhook never scans global
--      stripe.events.list().
--   5. Adds public.service_get_account_billing_snapshot(uuid) returning live
--      customer, current subscription, real superseded_subscription_ids from
--      private.subscription_lifecycle_state, and checkout_customer_ids.
--   6. Adds private.edge_rate_limits + public.service_check_rate_limit RPC for
--      per-user Edge Function throttling (cleaned up by private.run_ttl_cleanup).
--   7. Drops direct INSERT/UPDATE/DELETE RLS policies and table write grants on
--      public.user_profiles and public.plans from authenticated/anon so all
--      writes must go through the validated SECURITY DEFINER sync RPCs.
-- ============================================================================

-- 1. Preserve quota history across account deletion ---------------------------
DO $$
DECLARE
  v_fk_name text;
BEGIN
  SELECT c.conname INTO v_fk_name
  FROM pg_catalog.pg_constraint c
  JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'private'
    AND t.relname = 'pro_quota_reservations'
    AND c.contype = 'f'
  LIMIT 1;

  IF v_fk_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE private.pro_quota_reservations DROP CONSTRAINT %I', v_fk_name);
  END IF;
END;
$$;

ALTER TABLE private.pro_quota_reservations
  ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE private.pro_quota_reservations
  ADD CONSTRAINT fk_pro_quota_reservations_user
  FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;

-- Email-bound deterministic hash for comped accounts (survives account delete/recreate)
CREATE OR REPLACE FUNCTION private.comped_billing_hash(p_uid uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE(
    (
      SELECT 'comped_email:' || pg_catalog.encode(
        pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.lower(pg_catalog.btrim(u.email)), 'UTF8')),
        'hex'
      )
      FROM auth.users u
      WHERE u.id = p_uid
        AND u.email IS NOT NULL
        AND pg_catalog.btrim(u.email) <> ''
    ),
    'comped:' || pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(p_uid::text, 'UTF8')),
      'hex'
    )
  );
$$;

REVOKE ALL ON FUNCTION private.comped_billing_hash(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Update get_pro_quota_status to use email-bound comped hash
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

  SELECT * INTO v_sub
  FROM private.subscriptions s
  WHERE s.user_id = v_uid;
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
    v_billing_hash := private.comped_billing_hash(v_uid);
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
    SELECT
      (p.id IS NOT NULL),
      p.created_at
    INTO v_has_active_cloud_data, v_active_plan_activated_at
    FROM public.user_profiles up
    LEFT JOIN public.plans p
      ON p.id = up.active_plan_id AND p.user_id = v_uid
    WHERE up.user_id = v_uid;

    IF NOT FOUND THEN
      v_has_active_cloud_data := EXISTS (SELECT 1 FROM public.plans WHERE user_id = v_uid);
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', v_effective_status,
    'used_plans', v_committed + v_reserved,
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

-- Update service_get_subscription to return email-bound comped hash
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
  v_comped_hash text := private.comped_billing_hash(p_uid);
BEGIN
  SELECT * INTO v_sub
  FROM private.subscriptions s
  WHERE s.user_id = p_uid;
  v_has_sub := FOUND;

  IF v_has_sub
     AND v_sub.status IN ('active', 'in_grace_period')
     AND v_sub.effective_expires_at IS NOT NULL
     AND v_sub.effective_expires_at > pg_catalog.now() THEN
    RETURN pg_catalog.jsonb_build_object(
      'found', true,
      'is_comped', false,
      'user_id', v_sub.user_id,
      'stripe_customer_id', v_sub.stripe_customer_id,
      'stripe_subscription_id', v_sub.stripe_subscription_id,
      'status', v_sub.status,
      'cancel_at_period_end', v_sub.cancel_at_period_end,
      'period_start', v_sub.period_start,
      'period_end', v_sub.period_end,
      'effective_expires_at', v_sub.effective_expires_at,
      'billing_root_hash', v_sub.billing_root_hash,
      'last_event_created', v_sub.last_event_created,
      'synced_at', v_sub.synced_at,
      'state_revision', v_sub.state_revision,
      'current_subscription_bound_at', v_sub.current_subscription_bound_at,
      'needs_reconciliation', v_sub.needs_reconciliation,
      'reconciliation_reason', v_sub.reconciliation_reason
    );
  END IF;

  IF v_comped THEN
    RETURN pg_catalog.jsonb_build_object(
      'found', true,
      'is_comped', true,
      'user_id', p_uid,
      'stripe_customer_id', CASE WHEN v_has_sub THEN v_sub.stripe_customer_id ELSE NULL END,
      'stripe_subscription_id', NULL,
      'status', 'active',
      'cancel_at_period_end', false,
      'period_start', v_comped_start,
      'period_end', v_comped_end,
      'effective_expires_at', v_comped_end,
      'billing_root_hash', v_comped_hash,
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
      'found', false,
      'is_comped', false,
      'state_revision', 0,
      'needs_reconciliation', false
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'found', true,
    'is_comped', false,
    'user_id', v_sub.user_id,
    'stripe_customer_id', v_sub.stripe_customer_id,
    'stripe_subscription_id', v_sub.stripe_subscription_id,
    'status', CASE
      WHEN v_sub.effective_expires_at IS NOT NULL AND v_sub.effective_expires_at <= pg_catalog.now() THEN 'expired'
      ELSE v_sub.status
    END,
    'cancel_at_period_end', v_sub.cancel_at_period_end,
    'period_start', v_sub.period_start,
    'period_end', v_sub.period_end,
    'effective_expires_at', v_sub.effective_expires_at,
    'billing_root_hash', v_sub.billing_root_hash,
    'last_event_created', v_sub.last_event_created,
    'synced_at', v_sub.synced_at,
    'state_revision', v_sub.state_revision,
    'current_subscription_bound_at', v_sub.current_subscription_bound_at,
    'needs_reconciliation', v_sub.needs_reconciliation,
    'reconciliation_reason', v_sub.reconciliation_reason
  );
END;
$$;

-- 2. Server-enforced dynamic AI quota allowance -------------------------------
DROP FUNCTION IF EXISTS public.service_reserve_pro_quota_lease(text, timestamptz, timestamptz, text, uuid, text, integer);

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

  IF v_active_count >= v_effective_limit THEN
    RETURN pg_catalog.jsonb_build_object('status', 'quota_exhausted');
  END IF;

  INSERT INTO private.pro_quota_reservations (
    billing_root_hash,
    period_start,
    period_end,
    idempotency_key,
    user_id,
    intake_fingerprint,
    status,
    lease_expires_at
  )
  VALUES (
    p_billing_root_hash,
    p_period_start,
    p_period_end,
    p_idempotency_key,
    p_uid,
    p_intake_fingerprint,
    'reserved',
    v_new_lease_expires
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

-- 3. Durable trial redemption ledger (survives account deletion) --------------
CREATE TABLE IF NOT EXISTS private.trial_redemptions (
  identity_type text NOT NULL CHECK (identity_type IN ('email_hmac', 'card_fingerprint_hmac')),
  identity_hash text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(identity_hash)) >= 32),
  offer_id text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(offer_id)) BETWEEN 1 AND 128),
  first_account_id uuid NOT NULL,
  stripe_customer_id text NULL,
  stripe_subscription_id text NULL,
  redeemed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (identity_type, identity_hash, offer_id)
);

CREATE INDEX IF NOT EXISTS idx_trial_redemptions_account
  ON private.trial_redemptions (first_account_id);

REVOKE ALL ON TABLE private.trial_redemptions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE private.trial_redemptions TO service_role;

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
    )
    VALUES (
      'email_hmac', v_email, v_offer, p_uid,
      p_stripe_customer_id, p_stripe_subscription_id, pg_catalog.now()
    )
    ON CONFLICT (identity_type, identity_hash, offer_id) DO NOTHING;
  END IF;

  IF v_card IS NOT NULL THEN
    INSERT INTO private.trial_redemptions (
      identity_type, identity_hash, offer_id, first_account_id,
      stripe_customer_id, stripe_subscription_id, redeemed_at
    )
    VALUES (
      'card_fingerprint_hmac', v_card, v_offer, p_uid,
      p_stripe_customer_id, p_stripe_subscription_id, pg_catalog.now()
    )
    ON CONFLICT (identity_type, identity_hash, offer_id) DO NOTHING;
  END IF;
END;
$$;

-- 4. Durable first payment failure timestamp (replaces global events scan) ----
ALTER TABLE private.subscriptions
  ADD COLUMN IF NOT EXISTS first_failed_invoice_id text NULL,
  ADD COLUMN IF NOT EXISTS first_payment_failure_at bigint NULL;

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
      UPDATE private.subscriptions
      SET first_payment_failure_at = p_event_created
      WHERE user_id = p_uid;
      RETURN p_event_created;
    END IF;
    RETURN v_existing_ts;
  END IF;

  UPDATE private.subscriptions
  SET first_failed_invoice_id = v_inv,
      first_payment_failure_at = p_event_created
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
  IF p_uid IS NULL THEN
    RETURN;
  END IF;
  UPDATE private.subscriptions
  SET first_failed_invoice_id = NULL,
      first_payment_failure_at = NULL
  WHERE user_id = p_uid;
END;
$$;

-- 5. Account billing snapshot with real superseded subscriptions --------------
CREATE OR REPLACE FUNCTION public.service_get_account_billing_snapshot(p_uid uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_customer_id text := NULL;
  v_current_sub_id text := NULL;
  v_superseded jsonb := '[]'::jsonb;
  v_checkout_customers jsonb := '[]'::jsonb;
BEGIN
  IF p_uid IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'stripe_customer_id', NULL,
      'current_subscription_id', NULL,
      'superseded_subscription_ids', '[]'::jsonb,
      'checkout_customer_ids', '[]'::jsonb
    );
  END IF;

  SELECT
    NULLIF(pg_catalog.btrim(COALESCE(s.stripe_customer_id, '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(s.stripe_subscription_id, '')), '')
  INTO v_customer_id, v_current_sub_id
  FROM private.subscriptions s
  WHERE s.user_id = p_uid;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(x.stripe_subscription_id ORDER BY x.superseded_at ASC NULLS LAST, x.stripe_subscription_id ASC),
    '[]'::jsonb
  )
  INTO v_superseded
  FROM private.subscription_lifecycle_state x
  WHERE x.account_id_snapshot = p_uid
    AND x.lifecycle_status = 'superseded';

  SELECT COALESCE(
    pg_catalog.jsonb_agg(DISTINCT c.stripe_customer_id ORDER BY c.stripe_customer_id ASC),
    '[]'::jsonb
  )
  INTO v_checkout_customers
  FROM (
    SELECT l.stripe_customer_id
    FROM private.checkout_customer_links l
    WHERE l.account_id_snapshot = p_uid
    UNION
    SELECT a.stripe_customer_id
    FROM private.checkout_attempts a
    WHERE a.account_id_snapshot = p_uid
      AND a.stripe_customer_id IS NOT NULL
  ) c;

  IF v_customer_id IS NULL AND pg_catalog.jsonb_array_length(v_checkout_customers) > 0 THEN
    v_customer_id := v_checkout_customers->>0;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'stripe_customer_id', v_customer_id,
    'current_subscription_id', v_current_sub_id,
    'superseded_subscription_ids', v_superseded,
    'checkout_customer_ids', v_checkout_customers
  );
END;
$$;

-- 6. Per-user Edge Function rate limiter --------------------------------------
CREATE TABLE IF NOT EXISTS private.edge_rate_limits (
  bucket text PRIMARY KEY CHECK (pg_catalog.char_length(bucket) BETWEEN 1 AND 256),
  window_start timestamptz NOT NULL,
  request_count integer NOT NULL CHECK (request_count >= 0)
);

CREATE INDEX IF NOT EXISTS idx_edge_rate_limits_window_start
  ON private.edge_rate_limits (window_start);

REVOKE ALL ON TABLE private.edge_rate_limits FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.service_check_rate_limit(
  p_bucket text,
  p_max_requests integer,
  p_window_seconds integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_window interval := pg_catalog.make_interval(secs => GREATEST(1, COALESCE(p_window_seconds, 60)));
  v_max integer := GREATEST(1, COALESCE(p_max_requests, 10));
  v_row private.edge_rate_limits%ROWTYPE;
  v_retry_secs integer := 0;
BEGIN
  IF p_bucket IS NULL OR pg_catalog.btrim(p_bucket) = '' THEN
    RETURN pg_catalog.jsonb_build_object('allowed', true, 'remaining', v_max, 'retry_after_seconds', 0);
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('rate_limit:' || p_bucket, 0)
  );

  SELECT * INTO v_row
  FROM private.edge_rate_limits
  WHERE bucket = p_bucket
  FOR UPDATE;

  IF NOT FOUND OR v_row.window_start + v_window <= v_now THEN
    INSERT INTO private.edge_rate_limits (bucket, window_start, request_count)
    VALUES (p_bucket, v_now, 1)
    ON CONFLICT (bucket) DO UPDATE SET
      window_start = EXCLUDED.window_start,
      request_count = 1;
    RETURN pg_catalog.jsonb_build_object(
      'allowed', true,
      'remaining', GREATEST(0, v_max - 1),
      'retry_after_seconds', 0
    );
  END IF;

  IF v_row.request_count >= v_max THEN
    v_retry_secs := GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM ((v_row.window_start + v_window) - v_now)))::integer
    );
    RETURN pg_catalog.jsonb_build_object(
      'allowed', false,
      'remaining', 0,
      'retry_after_seconds', v_retry_secs
    );
  END IF;

  UPDATE private.edge_rate_limits
  SET request_count = request_count + 1
  WHERE bucket = p_bucket;

  RETURN pg_catalog.jsonb_build_object(
    'allowed', true,
    'remaining', GREATEST(0, v_max - (v_row.request_count + 1)),
    'retry_after_seconds', 0
  );
END;
$$;

-- Include edge_rate_limits cleanup in daily TTL cron
CREATE OR REPLACE FUNCTION private.run_ttl_cleanup()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM private.pro_generation_idempotency
  WHERE expires_at <= pg_catalog.now();

  DELETE FROM private.generation_audit
  WHERE created_at <= pg_catalog.now() - interval '90 days';

  DELETE FROM private.stripe_webhook_events
  WHERE received_at <= pg_catalog.now() - interval '90 days';

  DELETE FROM private.pro_quota_reservations
  WHERE period_end <= pg_catalog.now() - interval '7 days';

  DELETE FROM private.edge_rate_limits
  WHERE window_start <= pg_catalog.now() - interval '24 hours';
END;
$$;

REVOKE ALL ON FUNCTION private.run_ttl_cleanup() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.run_ttl_cleanup() TO service_role;

-- 7. Enforce RPC-only writes on public.user_profiles and public.plans ---------
DROP POLICY IF EXISTS user_profiles_insert_pro ON public.user_profiles;
DROP POLICY IF EXISTS user_profiles_update_pro ON public.user_profiles;
DROP POLICY IF EXISTS user_profiles_delete_pro ON public.user_profiles;

DROP POLICY IF EXISTS plans_insert_pro ON public.plans;
DROP POLICY IF EXISTS plans_update_pro ON public.plans;
DROP POLICY IF EXISTS plans_delete_pro ON public.plans;

REVOKE INSERT, UPDATE, DELETE ON TABLE public.user_profiles FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.plans FROM anon, authenticated;

-- 8. Restrict all new service_* RPCs strictly to service_role -----------------
DO $$
DECLARE
  v_fn text;
  v_service_fns text[] := ARRAY[
    'public.service_get_subscription(uuid)',
    'public.service_reserve_pro_quota_lease(text, timestamptz, timestamptz, text, uuid, text, integer, integer)',
    'public.service_check_trial_redemption(text, text, text)',
    'public.service_record_trial_redemption(uuid, text, text, text, text, text)',
    'public.service_record_or_get_first_payment_failure(uuid, text, bigint)',
    'public.service_clear_payment_failure(uuid)',
    'public.service_get_account_billing_snapshot(uuid)',
    'public.service_check_rate_limit(text, integer, integer)'
  ];
BEGIN
  FOREACH v_fn IN ARRAY v_service_fns LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || v_fn || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || v_fn || ' TO service_role';
  END LOOP;
END;
$$;
