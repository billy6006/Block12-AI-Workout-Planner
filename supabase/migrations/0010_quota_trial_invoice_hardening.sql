-- ============================================================================
-- Migration 0010 — Dynamic Quota Consistency, Trial Redemption Reliability,
--                  and Subscription/Invoice-Scoped Payment Failure Tracking
--
-- Prerequisites:
--   - Migrations 0001-0009 applied in order.
--
-- Additive corrective migration preserving 0001-0009 migration history:
--   1. Adds private.account_quota_policies and public.service_get_pro_quota_usage
--      so server offer, quota read, atomic reservation, and client displays
--      agree for any allowance (0, 1, 3, >3) without a fixed 3-credit cap.
--      Updates service_reserve_pro_quota_lease and get_pro_quota_status to
--      expose used_plans, committed_plans, reserved_plans, quota_limit, and
--      dynamic remaining_plans (falling back to 3 only when no policy row
--      exists in legacy pre-ordered mode).
--   2. Reconciles trial-redemption RPCs to support email HMAC + array of card
--      fingerprint HMACs, and fails closed (raises invalid_parameter_value)
--      when user ID, offer ID, or all identity hashes are missing. Does NOT
--      delete private.trial_redemptions in private.run_ttl_cleanup() so
--      retention policy remains an explicit owner decision.
--   3. Adds private.subscription_invoice_failures keyed by
--      (stripe_subscription_id, stripe_invoice_id) with a replacement trigger
--      on private.subscriptions, and replaces 0009's account-global failure
--      RPCs with subscription- and invoice-scoped RPCs that preserve the
--      earliest failure timestamp, tighten grace deadlines on delayed earlier
--      deliveries, insert tombstones on invoice.paid before out-of-order
--      failures, ignore superseded subscriptions, and isolate replacements.
-- ============================================================================

-- 1. Dynamic quota policy & consistent usage/reservation/read RPCs -----------
CREATE TABLE IF NOT EXISTS private.account_quota_policies (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  quota_limit integer NOT NULL CHECK (quota_limit BETWEEN 0 AND 100),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

REVOKE ALL ON TABLE private.account_quota_policies FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.service_get_pro_quota_usage(
  p_uid uuid,
  p_billing_root_hash text,
  p_period_start timestamptz,
  p_quota_limit integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_committed integer := 0;
  v_reserved integer := 0;
  v_used integer := 0;
  v_limit integer := NULL;
BEGIN
  IF p_uid IS NULL OR p_billing_root_hash IS NULL OR pg_catalog.btrim(p_billing_root_hash) = '' OR p_period_start IS NULL THEN
    RAISE EXCEPTION 'quota_usage_invalid_input: p_uid, p_billing_root_hash, and p_period_start are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_quota_limit IS NOT NULL THEN
    v_limit := LEAST(GREATEST(p_quota_limit, 0), 100);
    IF EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_uid) THEN
      INSERT INTO private.account_quota_policies (user_id, quota_limit, updated_at)
      VALUES (p_uid, v_limit, pg_catalog.now())
      ON CONFLICT (user_id) DO UPDATE SET
        quota_limit = EXCLUDED.quota_limit,
        updated_at = EXCLUDED.updated_at;
    END IF;
  ELSE
    SELECT a.quota_limit INTO v_limit
    FROM private.account_quota_policies a
    WHERE a.user_id = p_uid;
  END IF;

  SELECT
    COALESCE(pg_catalog.count(*) FILTER (WHERE r.status = 'committed'), 0),
    COALESCE(pg_catalog.count(*) FILTER (WHERE r.status = 'reserved' AND r.lease_expires_at > pg_catalog.now()), 0)
  INTO v_committed, v_reserved
  FROM private.pro_quota_reservations r
  WHERE r.billing_root_hash = p_billing_root_hash
    AND r.period_start >= (p_period_start - interval '5 minutes');

  v_used := v_committed + v_reserved;

  RETURN pg_catalog.jsonb_build_object(
    'committed_plans', v_committed,
    'reserved_plans', v_reserved,
    'used_plans', v_used,
    'quota_limit', v_limit,
    'remaining_plans', CASE
      WHEN v_limit IS NOT NULL THEN GREATEST(0, v_limit - v_used)
      ELSE NULL
    END
  );
END;
$$;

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

  IF EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_uid) THEN
    INSERT INTO private.account_quota_policies (user_id, quota_limit, updated_at)
    VALUES (p_uid, v_effective_limit, pg_catalog.now())
    ON CONFLICT (user_id) DO UPDATE SET
      quota_limit = EXCLUDED.quota_limit,
      updated_at = EXCLUDED.updated_at;
  END IF;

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
    RETURN pg_catalog.jsonb_build_object(
      'status', 'quota_exhausted',
      'quota_limit', v_effective_limit,
      'used_plans', v_active_count,
      'remaining_plans', 0
    );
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

  RETURN pg_catalog.jsonb_build_object(
    'status', 'reserved',
    'lease_expires_at', v_new_lease_expires,
    'quota_limit', v_effective_limit,
    'used_plans', v_active_count + 1,
    'remaining_plans', GREATEST(0, v_effective_limit - (v_active_count + 1))
  );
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
  v_used integer := 0;
  v_policy_limit integer := NULL;
  v_remaining integer := 0;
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

  SELECT a.quota_limit INTO v_policy_limit
  FROM private.account_quota_policies a
  WHERE a.user_id = v_uid;

  IF v_billing_hash IS NOT NULL AND v_period_start IS NOT NULL THEN
    SELECT
      COALESCE(pg_catalog.count(*) FILTER (WHERE r.status = 'committed'), 0),
      COALESCE(pg_catalog.count(*) FILTER (WHERE r.status = 'reserved' AND r.lease_expires_at > pg_catalog.now()), 0)
    INTO v_committed, v_reserved
    FROM private.pro_quota_reservations r
    WHERE r.billing_root_hash = v_billing_hash
      AND r.period_start >= (v_period_start - interval '5 minutes');
  END IF;

  v_used := v_committed + v_reserved;

  IF v_effective_status NOT IN ('active', 'in_grace_period') THEN
    v_remaining := 0;
  ELSIF v_policy_limit IS NOT NULL THEN
    v_remaining := GREATEST(0, v_policy_limit - v_used);
  ELSE
    -- Legacy pre-ordered fallback only when no dynamic policy row exists.
    v_remaining := GREATEST(0, 3 - v_used);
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
    'remaining_plans', v_remaining,
    'used_plans', v_used,
    'committed_plans', v_committed,
    'reserved_plans', v_reserved,
    'quota_limit', v_policy_limit,
    'period_end', v_period_end,
    'cancel_at_period_end', v_cancel_at_period_end,
    'has_active_cloud_data', COALESCE(v_has_active_cloud_data, false),
    'active_plan_activated_at', v_active_plan_activated_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_pro_quota_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_pro_quota_status() TO authenticated;

-- 2. Reconciled, fail-closed trial-redemption RPCs ---------------------------
DROP FUNCTION IF EXISTS public.service_check_trial_redemption(text, text, text);
DROP FUNCTION IF EXISTS public.service_record_trial_redemption(uuid, text, text, text, text, text);

CREATE OR REPLACE FUNCTION public.service_check_trial_redemption(
  p_offer_id text,
  p_email_hash text DEFAULT NULL,
  p_card_fingerprint_hashes text[] DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_offer text := NULLIF(pg_catalog.btrim(COALESCE(p_offer_id, '')), '');
  v_email text := NULLIF(pg_catalog.btrim(COALESCE(p_email_hash, '')), '');
  v_card_hashes text[];
BEGIN
  IF v_offer IS NULL THEN
    RAISE EXCEPTION 'trial_redemption_invalid_input: p_offer_id is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT COALESCE(pg_catalog.array_agg(DISTINCT h), ARRAY[]::text[])
  INTO v_card_hashes
  FROM (
    SELECT pg_catalog.btrim(x) AS h
    FROM pg_catalog.unnest(COALESCE(p_card_fingerprint_hashes, ARRAY[]::text[])) AS x
    WHERE x IS NOT NULL
      AND pg_catalog.char_length(pg_catalog.btrim(x)) >= 32
  ) clean;

  IF v_email IS NULL AND COALESCE(pg_catalog.array_length(v_card_hashes, 1), 0) = 0 THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM private.trial_redemptions t
    WHERE t.offer_id = v_offer
      AND (
        (v_email IS NOT NULL AND t.identity_type = 'email_hmac' AND t.identity_hash = v_email)
        OR (COALESCE(pg_catalog.array_length(v_card_hashes, 1), 0) > 0
            AND t.identity_type = 'card_fingerprint_hmac'
            AND t.identity_hash = ANY(v_card_hashes))
      )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.service_record_trial_redemption(
  p_uid uuid,
  p_offer_id text,
  p_email_hash text DEFAULT NULL,
  p_card_fingerprint_hashes text[] DEFAULT NULL,
  p_stripe_customer_id text DEFAULT NULL,
  p_stripe_subscription_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_offer text := NULLIF(pg_catalog.btrim(COALESCE(p_offer_id, '')), '');
  v_email text := NULLIF(pg_catalog.btrim(COALESCE(p_email_hash, '')), '');
  v_card_hashes text[];
  v_card_hash text;
  v_card_count integer := 0;
BEGIN
  IF p_uid IS NULL OR v_offer IS NULL THEN
    RAISE EXCEPTION 'trial_redemption_invalid_input: p_uid and p_offer_id are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  SELECT COALESCE(pg_catalog.array_agg(DISTINCT h), ARRAY[]::text[])
  INTO v_card_hashes
  FROM (
    SELECT pg_catalog.btrim(x) AS h
    FROM pg_catalog.unnest(COALESCE(p_card_fingerprint_hashes, ARRAY[]::text[])) AS x
    WHERE x IS NOT NULL
      AND pg_catalog.char_length(pg_catalog.btrim(x)) >= 32
  ) clean;

  v_card_count := COALESCE(pg_catalog.array_length(v_card_hashes, 1), 0);

  IF v_email IS NOT NULL AND pg_catalog.char_length(v_email) < 32 THEN
    RAISE EXCEPTION 'trial_redemption_invalid_input: p_email_hash must be at least 32 characters'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF v_email IS NULL AND v_card_count = 0 THEN
    RAISE EXCEPTION 'trial_redemption_missing_identity: at least one email or card fingerprint hash is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF v_email IS NOT NULL THEN
    INSERT INTO private.trial_redemptions (
      identity_type, identity_hash, offer_id, first_account_id,
      stripe_customer_id, stripe_subscription_id, redeemed_at
    )
    VALUES (
      'email_hmac', v_email, v_offer, p_uid,
      NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), ''),
      NULLIF(pg_catalog.btrim(COALESCE(p_stripe_subscription_id, '')), ''),
      pg_catalog.now()
    )
    ON CONFLICT (identity_type, identity_hash, offer_id) DO NOTHING;
  END IF;

  IF v_card_count > 0 THEN
    FOREACH v_card_hash IN ARRAY v_card_hashes LOOP
      INSERT INTO private.trial_redemptions (
        identity_type, identity_hash, offer_id, first_account_id,
        stripe_customer_id, stripe_subscription_id, redeemed_at
      )
      VALUES (
        'card_fingerprint_hmac', v_card_hash, v_offer, p_uid,
        NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), ''),
        NULLIF(pg_catalog.btrim(COALESCE(p_stripe_subscription_id, '')), ''),
        pg_catalog.now()
      )
      ON CONFLICT (identity_type, identity_hash, offer_id) DO NOTHING;
    END LOOP;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'recorded', true,
    'email_recorded', (v_email IS NOT NULL),
    'card_count', v_card_count
  );
END;
$$;

-- 3. Subscription- and invoice-scoped payment failure tracking ----------------
CREATE TABLE IF NOT EXISTS private.subscription_invoice_failures (
  stripe_subscription_id text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(stripe_subscription_id)) BETWEEN 1 AND 255),
  stripe_invoice_id text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(stripe_invoice_id)) BETWEEN 1 AND 255),
  user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  account_id_snapshot uuid NOT NULL,
  first_failed_at bigint NOT NULL CHECK (first_failed_at > 0),
  latest_failed_at bigint NOT NULL CHECK (latest_failed_at >= first_failed_at),
  cleared_at timestamptz NULL,
  cleared_event_created bigint NULL CHECK (cleared_event_created IS NULL OR cleared_event_created > 0),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (stripe_subscription_id, stripe_invoice_id)
);

CREATE INDEX IF NOT EXISTS idx_sub_invoice_failures_account
  ON private.subscription_invoice_failures (account_id_snapshot, stripe_subscription_id);

REVOKE ALL ON TABLE private.subscription_invoice_failures FROM PUBLIC, anon, authenticated, service_role;

-- Backfill existing 0009 summary columns when subscription ID is known
INSERT INTO private.subscription_invoice_failures (
  stripe_subscription_id,
  stripe_invoice_id,
  user_id,
  account_id_snapshot,
  first_failed_at,
  latest_failed_at,
  cleared_at,
  cleared_event_created,
  updated_at
)
SELECT
  pg_catalog.btrim(s.stripe_subscription_id),
  pg_catalog.btrim(s.first_failed_invoice_id),
  s.user_id,
  s.user_id,
  s.first_payment_failure_at,
  s.first_payment_failure_at,
  NULL,
  NULL,
  pg_catalog.now()
FROM private.subscriptions s
WHERE s.stripe_subscription_id IS NOT NULL
  AND pg_catalog.btrim(s.stripe_subscription_id) <> ''
  AND s.first_failed_invoice_id IS NOT NULL
  AND pg_catalog.btrim(s.first_failed_invoice_id) <> ''
  AND s.first_payment_failure_at IS NOT NULL
  AND s.first_payment_failure_at > 0
ON CONFLICT (stripe_subscription_id, stripe_invoice_id) DO NOTHING;

-- Isolate failure markers whenever a subscription is replaced
CREATE OR REPLACE FUNCTION private.sync_subscription_failure_on_replacement()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.stripe_subscription_id IS DISTINCT FROM NEW.stripe_subscription_id THEN
    IF OLD.stripe_subscription_id IS NOT NULL AND pg_catalog.btrim(OLD.stripe_subscription_id) <> '' THEN
      UPDATE private.subscription_invoice_failures
      SET cleared_at = COALESCE(cleared_at, pg_catalog.now()),
          updated_at = pg_catalog.now()
      WHERE stripe_subscription_id = OLD.stripe_subscription_id
        AND cleared_at IS NULL;
    END IF;
    NEW.first_failed_invoice_id := NULL;
    NEW.first_payment_failure_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.sync_subscription_failure_on_replacement() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_sync_subscription_failure_on_replacement ON private.subscriptions;
CREATE TRIGGER trg_sync_subscription_failure_on_replacement
  BEFORE UPDATE ON private.subscriptions
  FOR EACH ROW
  EXECUTE FUNCTION private.sync_subscription_failure_on_replacement();

DROP FUNCTION IF EXISTS public.service_record_or_get_first_payment_failure(uuid, text, bigint);
DROP FUNCTION IF EXISTS public.service_clear_payment_failure(uuid);

CREATE OR REPLACE FUNCTION public.service_record_or_get_first_payment_failure(
  p_uid uuid,
  p_stripe_subscription_id text,
  p_invoice_id text,
  p_event_created bigint,
  p_policy_grace_seconds integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_subscription_id, '')), '');
  v_inv text := NULLIF(pg_catalog.btrim(COALESCE(p_invoice_id, '')), '');
  v_sub_row private.subscriptions%ROWTYPE;
  v_has_sub_row boolean := false;
  v_existing private.subscription_invoice_failures%ROWTYPE;
  v_earliest bigint;
  v_latest bigint;
  v_summary_inv text;
  v_summary_earliest bigint;
  v_lifecycle text;
  v_reason text;
  v_tightened_deadline timestamptz;
BEGIN
  IF p_uid IS NULL OR v_sub IS NULL OR v_inv IS NULL OR p_event_created IS NULL OR p_event_created <= 0 THEN
    RAISE EXCEPTION 'invoice_failure_invalid_input: p_uid, p_stripe_subscription_id, p_invoice_id, and positive p_event_created are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('subscription_account:' || p_uid::text, 0)
  );

  SELECT * INTO v_sub_row
  FROM private.subscriptions s
  WHERE s.user_id = p_uid
  FOR UPDATE;
  v_has_sub_row := FOUND;

  SELECT l.lifecycle_status INTO v_lifecycle
  FROM private.subscription_lifecycle_state l
  WHERE l.stripe_subscription_id = v_sub;

  IF v_lifecycle = 'superseded' THEN
    RETURN pg_catalog.jsonb_build_object(
      'applicable', false,
      'reason', 'superseded_subscription',
      'first_failed_at', NULL
    );
  END IF;

  IF v_has_sub_row
     AND v_sub_row.stripe_subscription_id IS NOT NULL
     AND pg_catalog.btrim(v_sub_row.stripe_subscription_id) <> ''
     AND v_sub_row.stripe_subscription_id IS DISTINCT FROM v_sub THEN
    RETURN pg_catalog.jsonb_build_object(
      'applicable', false,
      'reason', 'subscription_mismatch',
      'first_failed_at', NULL
    );
  END IF;

  SELECT * INTO v_existing
  FROM private.subscription_invoice_failures f
  WHERE f.stripe_subscription_id = v_sub
    AND f.stripe_invoice_id = v_inv
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.account_id_snapshot IS DISTINCT FROM p_uid THEN
      RAISE EXCEPTION 'invoice_failure_ownership_conflict: invoice % on subscription % belongs to another account', v_inv, v_sub
        USING ERRCODE = 'unique_violation';
    END IF;

    v_earliest := LEAST(v_existing.first_failed_at, p_event_created);
    v_latest := GREATEST(v_existing.latest_failed_at, p_event_created);

    IF v_existing.cleared_at IS NOT NULL THEN
      IF v_earliest < v_existing.first_failed_at OR v_latest > v_existing.latest_failed_at THEN
        UPDATE private.subscription_invoice_failures
        SET first_failed_at = v_earliest,
            latest_failed_at = v_latest,
            updated_at = pg_catalog.now()
        WHERE stripe_subscription_id = v_sub
          AND stripe_invoice_id = v_inv;
      END IF;
      RETURN pg_catalog.jsonb_build_object(
        'applicable', false,
        'reason', 'invoice_already_cleared',
        'first_failed_at', v_earliest
      );
    END IF;

    IF p_event_created < v_existing.first_failed_at THEN
      v_reason := 'earlier_failure_preserved';
    ELSIF p_event_created = v_existing.first_failed_at THEN
      v_reason := 'duplicate_failure';
    ELSE
      v_reason := 'earliest_preserved';
    END IF;

    UPDATE private.subscription_invoice_failures
    SET first_failed_at = v_earliest,
        latest_failed_at = v_latest,
        updated_at = pg_catalog.now()
    WHERE stripe_subscription_id = v_sub
      AND stripe_invoice_id = v_inv;
  ELSE
    v_earliest := p_event_created;
    v_reason := 'recorded';
    INSERT INTO private.subscription_invoice_failures (
      stripe_subscription_id,
      stripe_invoice_id,
      user_id,
      account_id_snapshot,
      first_failed_at,
      latest_failed_at,
      cleared_at,
      cleared_event_created,
      updated_at
    )
    VALUES (
      v_sub,
      v_inv,
      CASE WHEN EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_uid) THEN p_uid ELSE NULL END,
      p_uid,
      p_event_created,
      p_event_created,
      NULL,
      NULL,
      pg_catalog.now()
    );
  END IF;

  IF v_has_sub_row AND v_sub_row.stripe_subscription_id = v_sub THEN
    -- Keep summary pointed at the earliest uncleared failure for this subscription.
    SELECT f.stripe_invoice_id, f.first_failed_at
    INTO v_summary_inv, v_summary_earliest
    FROM private.subscription_invoice_failures f
    WHERE f.stripe_subscription_id = v_sub
      AND f.account_id_snapshot = p_uid
      AND f.cleared_at IS NULL
    ORDER BY f.first_failed_at ASC, f.stripe_invoice_id ASC
    LIMIT 1;

    IF p_policy_grace_seconds IS NOT NULL
       AND p_policy_grace_seconds >= 0
       AND v_sub_row.status = 'in_grace_period'
       AND v_summary_earliest IS NOT NULL THEN
      v_tightened_deadline := pg_catalog.to_timestamp(v_summary_earliest + p_policy_grace_seconds);
      UPDATE private.subscriptions
      SET first_failed_invoice_id = v_summary_inv,
          first_payment_failure_at = v_summary_earliest,
          effective_expires_at = CASE
            WHEN effective_expires_at IS NULL THEN v_tightened_deadline
            ELSE LEAST(effective_expires_at, v_tightened_deadline)
          END
      WHERE user_id = p_uid;
    ELSE
      UPDATE private.subscriptions
      SET first_failed_invoice_id = v_summary_inv,
          first_payment_failure_at = v_summary_earliest
      WHERE user_id = p_uid;
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'applicable', true,
    'reason', v_reason,
    'first_failed_at', v_earliest
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.service_clear_payment_failure(
  p_uid uuid,
  p_stripe_subscription_id text,
  p_invoice_id text,
  p_event_created bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_subscription_id, '')), '');
  v_inv text := NULLIF(pg_catalog.btrim(COALESCE(p_invoice_id, '')), '');
  v_sub_row private.subscriptions%ROWTYPE;
  v_has_sub_row boolean := false;
  v_existing private.subscription_invoice_failures%ROWTYPE;
  v_next_inv text := NULL;
  v_next_ts bigint := NULL;
  v_fallback_ts bigint := GREATEST(1, COALESCE(p_event_created, EXTRACT(EPOCH FROM pg_catalog.now())::bigint));
BEGIN
  IF p_uid IS NULL OR v_sub IS NULL OR v_inv IS NULL THEN
    RAISE EXCEPTION 'invoice_failure_invalid_input: p_uid, p_stripe_subscription_id, and p_invoice_id are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('subscription_account:' || p_uid::text, 0)
  );

  SELECT * INTO v_sub_row
  FROM private.subscriptions s
  WHERE s.user_id = p_uid
  FOR UPDATE;
  v_has_sub_row := FOUND;

  SELECT * INTO v_existing
  FROM private.subscription_invoice_failures f
  WHERE f.stripe_subscription_id = v_sub
    AND f.stripe_invoice_id = v_inv
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.account_id_snapshot IS DISTINCT FROM p_uid THEN
      RAISE EXCEPTION 'invoice_failure_ownership_conflict: invoice % on subscription % belongs to another account', v_inv, v_sub
        USING ERRCODE = 'unique_violation';
    END IF;
    UPDATE private.subscription_invoice_failures
    SET cleared_at = COALESCE(cleared_at, pg_catalog.now()),
        cleared_event_created = COALESCE(cleared_event_created, p_event_created),
        updated_at = pg_catalog.now()
    WHERE stripe_subscription_id = v_sub
      AND stripe_invoice_id = v_inv;
  ELSE
    -- Insert cleared tombstone so a delayed out-of-order invoice.payment_failed cannot reopen grace.
    INSERT INTO private.subscription_invoice_failures (
      stripe_subscription_id,
      stripe_invoice_id,
      user_id,
      account_id_snapshot,
      first_failed_at,
      latest_failed_at,
      cleared_at,
      cleared_event_created,
      updated_at
    )
    VALUES (
      v_sub,
      v_inv,
      CASE WHEN EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_uid) THEN p_uid ELSE NULL END,
      p_uid,
      v_fallback_ts,
      v_fallback_ts,
      pg_catalog.now(),
      p_event_created,
      pg_catalog.now()
    );
  END IF;

  IF v_has_sub_row
     AND v_sub_row.stripe_subscription_id = v_sub
     AND v_sub_row.first_failed_invoice_id = v_inv THEN
    SELECT f.stripe_invoice_id, f.first_failed_at
    INTO v_next_inv, v_next_ts
    FROM private.subscription_invoice_failures f
    WHERE f.stripe_subscription_id = v_sub
      AND f.account_id_snapshot = p_uid
      AND f.cleared_at IS NULL
    ORDER BY f.first_failed_at ASC, f.stripe_invoice_id ASC
    LIMIT 1;

    UPDATE private.subscriptions
    SET first_failed_invoice_id = v_next_inv,
        first_payment_failure_at = v_next_ts
    WHERE user_id = p_uid;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'cleared', true,
    'stripe_subscription_id', v_sub,
    'stripe_invoice_id', v_inv
  );
END;
$$;

-- 4. Restrict all 0010 service_* RPCs strictly to service_role --------------
DO $$
DECLARE
  v_fn text;
  v_service_fns text[] := ARRAY[
    'public.service_get_pro_quota_usage(uuid, text, timestamptz, integer)',
    'public.service_reserve_pro_quota_lease(text, timestamptz, timestamptz, text, uuid, text, integer, integer)',
    'public.service_check_trial_redemption(text, text, text[])',
    'public.service_record_trial_redemption(uuid, text, text, text[], text, text)',
    'public.service_record_or_get_first_payment_failure(uuid, text, text, bigint, integer)',
    'public.service_clear_payment_failure(uuid, text, text, bigint)'
  ];
BEGIN
  FOREACH v_fn IN ARRAY v_service_fns LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || v_fn || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || v_fn || ' TO service_role';
  END LOOP;
END;
$$;
