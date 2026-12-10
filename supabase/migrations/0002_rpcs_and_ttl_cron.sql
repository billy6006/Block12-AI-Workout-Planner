-- Block12 Stage 2 RPCs (authenticated sync/quota + service_role private wrappers) & pg_cron cleanup

-- 1. Client-facing authenticated RPCs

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

  -- Verified comped emails get active Pro (same 3 plans/month cap on a UTC month window)
  IF v_effective_status IN ('none', 'expired') AND private.is_comped_user(v_uid) THEN
    v_effective_status := 'active';
    v_period_start := pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    v_period_end := v_period_start + interval '1 month';
    v_billing_hash := 'comped:' || pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(v_uid::text, 'UTF8')),
      'hex'
    );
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
    'remaining_plans', GREATEST(0, 3 - (v_committed + v_reserved)),
    'reserved_plans', v_reserved,
    'period_end', v_period_end,
    'cancel_at_period_end', v_cancel_at_period_end,
    'has_active_cloud_data', COALESCE(v_has_active_cloud_data, false),
    'active_plan_activated_at', v_active_plan_activated_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_profile(
  p_expected_sync_version integer,
  p_profile_data jsonb,
  p_active_plan_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_current integer;
  v_new integer;
BEGIN
  IF v_uid IS NULL OR NOT private.has_active_pro(v_uid) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'pro_lapsed');
  END IF;

  SELECT sync_version INTO v_current
  FROM public.user_profiles
  WHERE user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    IF p_expected_sync_version <> 0 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', 0);
    END IF;

    INSERT INTO public.user_profiles (user_id, active_plan_id, sync_version, profile_data, updated_at)
    VALUES (v_uid, p_active_plan_id, 1, p_profile_data, pg_catalog.now())
    ON CONFLICT (user_id) DO NOTHING
    RETURNING sync_version INTO v_new;

    IF v_new IS NULL THEN
      SELECT sync_version INTO v_current FROM public.user_profiles WHERE user_id = v_uid;
      RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', COALESCE(v_current, 1));
    END IF;

    RETURN pg_catalog.jsonb_build_object('status', 'ok', 'sync_version', v_new);
  END IF;

  IF v_current <> p_expected_sync_version THEN
    RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', v_current);
  END IF;

  v_new := v_current + 1;
  UPDATE public.user_profiles
  SET profile_data = p_profile_data,
      active_plan_id = p_active_plan_id,
      sync_version = v_new,
      updated_at = pg_catalog.now()
  WHERE user_id = v_uid;

  RETURN pg_catalog.jsonb_build_object('status', 'ok', 'sync_version', v_new);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_plan_upsert(
  p_plan_id uuid,
  p_origin text,
  p_status text,
  p_expected_sync_version integer,
  p_schema_version integer,
  p_plan_data jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_current integer;
  v_new integer;
BEGIN
  IF v_uid IS NULL OR NOT private.has_active_pro(v_uid) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'pro_lapsed');
  END IF;

  SELECT sync_version INTO v_current
  FROM public.plans
  WHERE id = p_plan_id AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    IF p_expected_sync_version <> 0 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', 0);
    END IF;

    INSERT INTO public.plans (id, user_id, origin, status, sync_version, schema_version, plan_data, created_at, updated_at)
    VALUES (p_plan_id, v_uid, p_origin, p_status, 1, p_schema_version, p_plan_data, pg_catalog.now(), pg_catalog.now())
    ON CONFLICT (id) DO NOTHING
    RETURNING sync_version INTO v_new;

    IF v_new IS NULL THEN
      SELECT sync_version INTO v_current FROM public.plans WHERE id = p_plan_id AND user_id = v_uid;
      RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', COALESCE(v_current, 1));
    END IF;

    RETURN pg_catalog.jsonb_build_object('status', 'ok', 'sync_version', v_new);
  END IF;

  IF v_current <> p_expected_sync_version THEN
    RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', v_current);
  END IF;

  v_new := v_current + 1;
  UPDATE public.plans
  SET origin = p_origin,
      status = p_status,
      sync_version = v_new,
      schema_version = p_schema_version,
      plan_data = p_plan_data,
      updated_at = pg_catalog.now()
  WHERE id = p_plan_id AND user_id = v_uid;

  RETURN pg_catalog.jsonb_build_object('status', 'ok', 'sync_version', v_new);
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_plan_activation(
  p_expected_profile_sync_version integer,
  p_profile_data jsonb,
  p_plan_id uuid,
  p_origin text,
  p_expected_plan_sync_version integer,
  p_schema_version integer,
  p_plan_data jsonb,
  p_pruned_plan_ids uuid[] DEFAULT ARRAY[]::uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_prof_current integer;
  v_prof_new integer;
  v_plan_current integer;
  v_plan_new integer;
BEGIN
  IF v_uid IS NULL OR NOT private.has_active_pro(v_uid) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'pro_lapsed');
  END IF;

  -- Check profile monotonic version first
  SELECT sync_version INTO v_prof_current
  FROM public.user_profiles
  WHERE user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    IF p_expected_profile_sync_version <> 0 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', 0);
    END IF;
    v_prof_current := 0;
  ELSIF v_prof_current <> p_expected_profile_sync_version THEN
    RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', v_prof_current);
  END IF;

  -- 1. Delete pruned archived plans first so 20-plan trigger never fires
  IF p_pruned_plan_ids IS NOT NULL AND pg_catalog.array_length(p_pruned_plan_ids, 1) > 0 THEN
    UPDATE public.user_profiles
    SET active_plan_id = NULL
    WHERE user_id = v_uid AND active_plan_id = ANY(p_pruned_plan_ids);

    DELETE FROM public.plans
    WHERE user_id = v_uid AND id = ANY(p_pruned_plan_ids);
  END IF;

  -- Archive previous active plans owned by this user
  UPDATE public.plans
  SET status = 'archived',
      sync_version = sync_version + 1,
      updated_at = pg_catalog.now()
  WHERE user_id = v_uid
    AND status = 'active'
    AND id <> p_plan_id;

  -- 2. Upsert active plan
  SELECT sync_version INTO v_plan_current
  FROM public.plans
  WHERE id = p_plan_id AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    IF p_expected_plan_sync_version <> 0 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', 0);
    END IF;
    INSERT INTO public.plans (id, user_id, origin, status, sync_version, schema_version, plan_data, created_at, updated_at)
    VALUES (p_plan_id, v_uid, p_origin, 'active', 1, p_schema_version, p_plan_data, pg_catalog.now(), pg_catalog.now())
    RETURNING sync_version INTO v_plan_new;
  ELSE
    IF v_plan_current <> p_expected_plan_sync_version THEN
      RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', v_plan_current);
    END IF;
    v_plan_new := v_plan_current + 1;
    UPDATE public.plans
    SET origin = p_origin,
        status = 'active',
        sync_version = v_plan_new,
        schema_version = p_schema_version,
        plan_data = p_plan_data,
        updated_at = pg_catalog.now()
    WHERE id = p_plan_id AND user_id = v_uid;
  END IF;

  -- 3. Upsert user_profiles pointing to active_plan_id
  IF v_prof_current = 0 THEN
    INSERT INTO public.user_profiles (user_id, active_plan_id, sync_version, profile_data, updated_at)
    VALUES (v_uid, p_plan_id, 1, p_profile_data, pg_catalog.now())
    ON CONFLICT (user_id) DO NOTHING
    RETURNING sync_version INTO v_prof_new;

    IF v_prof_new IS NULL THEN
      SELECT sync_version INTO v_prof_current FROM public.user_profiles WHERE user_id = v_uid;
      RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', COALESCE(v_prof_current, 1));
    END IF;
  ELSE
    v_prof_new := v_prof_current + 1;
    UPDATE public.user_profiles
    SET profile_data = p_profile_data,
        active_plan_id = p_plan_id,
        sync_version = v_prof_new,
        updated_at = pg_catalog.now()
    WHERE user_id = v_uid;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'profile_sync_version', v_prof_new,
    'plan_sync_version', v_plan_new
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_plan_delete(p_plan_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL OR NOT private.has_active_pro(v_uid) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'pro_lapsed');
  END IF;

  UPDATE public.user_profiles
  SET active_plan_id = NULL,
      sync_version = sync_version + 1,
      updated_at = pg_catalog.now()
  WHERE user_id = v_uid AND active_plan_id = p_plan_id;

  DELETE FROM public.plans
  WHERE id = p_plan_id AND user_id = v_uid;

  RETURN pg_catalog.jsonb_build_object('status', 'ok');
END;
$$;

REVOKE ALL ON FUNCTION public.get_pro_quota_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_pro_quota_status() TO authenticated;

REVOKE ALL ON FUNCTION public.sync_profile(integer, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_profile(integer, jsonb, uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.sync_plan_upsert(uuid, text, text, integer, integer, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_plan_upsert(uuid, text, text, integer, integer, jsonb) TO authenticated;

REVOKE ALL ON FUNCTION public.sync_plan_activation(integer, jsonb, uuid, text, integer, integer, jsonb, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_plan_activation(integer, jsonb, uuid, text, integer, integer, jsonb, uuid[]) TO authenticated;

REVOKE ALL ON FUNCTION public.sync_plan_delete(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_plan_delete(uuid) TO authenticated;


-- 2. service_role-only RPC wrappers for non-exposed private.* tables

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
  v_comped_hash text := 'comped:' || pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(p_uid::text, 'UTF8')),
    'hex'
  );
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
      'synced_at', v_sub.synced_at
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
      'last_event_created', 0,
      'synced_at', pg_catalog.now()
    );
  END IF;

  IF NOT v_has_sub THEN
    RETURN pg_catalog.jsonb_build_object('found', false, 'is_comped', false);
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
    'synced_at', v_sub.synced_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.service_upsert_subscription(
  p_uid uuid,
  p_stripe_customer_id text,
  p_stripe_subscription_id text,
  p_status text,
  p_cancel_at_period_end boolean,
  p_period_start timestamptz,
  p_period_end timestamptz,
  p_effective_expires_at timestamptz,
  p_billing_root_hash text,
  p_last_event_created bigint DEFAULT NULL,
  p_synced_at timestamptz DEFAULT pg_catalog.now()
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO private.subscriptions (
    user_id,
    stripe_customer_id,
    stripe_subscription_id,
    status,
    cancel_at_period_end,
    period_start,
    period_end,
    effective_expires_at,
    billing_root_hash,
    last_event_created,
    synced_at
  )
  VALUES (
    p_uid,
    p_stripe_customer_id,
    p_stripe_subscription_id,
    p_status,
    COALESCE(p_cancel_at_period_end, false),
    p_period_start,
    p_period_end,
    p_effective_expires_at,
    p_billing_root_hash,
    COALESCE(p_last_event_created, 0),
    p_synced_at
  )
  ON CONFLICT (user_id) DO UPDATE SET
    stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, private.subscriptions.stripe_customer_id),
    stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, private.subscriptions.stripe_subscription_id),
    status = EXCLUDED.status,
    cancel_at_period_end = EXCLUDED.cancel_at_period_end,
    period_start = COALESCE(EXCLUDED.period_start, private.subscriptions.period_start),
    period_end = COALESCE(EXCLUDED.period_end, private.subscriptions.period_end),
    effective_expires_at = COALESCE(EXCLUDED.effective_expires_at, private.subscriptions.effective_expires_at),
    billing_root_hash = COALESCE(EXCLUDED.billing_root_hash, private.subscriptions.billing_root_hash),
    last_event_created = GREATEST(private.subscriptions.last_event_created, COALESCE(EXCLUDED.last_event_created, 0)),
    synced_at = EXCLUDED.synced_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.service_resolve_user_by_stripe(
  p_stripe_customer_id text DEFAULT NULL,
  p_stripe_subscription_id text DEFAULT NULL
)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.user_id
  FROM private.subscriptions s
  WHERE (p_stripe_subscription_id IS NOT NULL AND s.stripe_subscription_id = p_stripe_subscription_id)
     OR (p_stripe_customer_id IS NOT NULL AND s.stripe_customer_id = p_stripe_customer_id)
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.service_apply_stripe_webhook(
  p_event_id text,
  p_event_type text,
  p_event_created bigint,
  p_uid uuid,
  p_stripe_customer_id text,
  p_stripe_subscription_id text,
  p_status text,
  p_cancel_at_period_end boolean,
  p_period_start timestamptz,
  p_period_end timestamptz,
  p_effective_expires_at timestamptz,
  p_billing_root_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_existing_event integer;
  v_last_created bigint;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('webhook:' || COALESCE(p_uid::text, p_event_id), 0)
  );

  SELECT 1 INTO v_existing_event
  FROM private.stripe_webhook_events
  WHERE event_id = p_event_id;

  IF FOUND THEN
    RETURN pg_catalog.jsonb_build_object('applied', false, 'reason', 'duplicate_event');
  END IF;

  INSERT INTO private.stripe_webhook_events (event_id, event_type, stripe_subscription_id, status_after)
  VALUES (p_event_id, p_event_type, p_stripe_subscription_id, p_status);

  IF p_uid IS NULL OR p_status IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('applied', false, 'reason', 'ignored');
  END IF;

  SELECT last_event_created INTO v_last_created
  FROM private.subscriptions
  WHERE user_id = p_uid
  FOR UPDATE;

  IF FOUND AND p_event_created < v_last_created THEN
    RETURN pg_catalog.jsonb_build_object('applied', false, 'reason', 'stale_event');
  END IF;

  PERFORM public.service_upsert_subscription(
    p_uid,
    p_stripe_customer_id,
    p_stripe_subscription_id,
    p_status,
    p_cancel_at_period_end,
    p_period_start,
    p_period_end,
    p_effective_expires_at,
    p_billing_root_hash,
    p_event_created,
    pg_catalog.now()
  );

  RETURN pg_catalog.jsonb_build_object('applied', true, 'status', p_status);
END;
$$;

CREATE OR REPLACE FUNCTION public.service_check_idempotency(
  p_idempotency_key text,
  p_uid uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payload jsonb;
BEGIN
  SELECT response_payload INTO v_payload
  FROM private.pro_generation_idempotency
  WHERE idempotency_key = p_idempotency_key
    AND user_id = p_uid
    AND expires_at > pg_catalog.now();

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('hit', false);
  END IF;

  RETURN pg_catalog.jsonb_build_object('hit', true, 'response_payload', v_payload);
END;
$$;

CREATE OR REPLACE FUNCTION public.service_save_idempotency(
  p_idempotency_key text,
  p_uid uuid,
  p_response_payload jsonb,
  p_ttl_seconds integer DEFAULT 900
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO private.pro_generation_idempotency (idempotency_key, user_id, response_payload, expires_at)
  VALUES (
    p_idempotency_key,
    p_uid,
    p_response_payload,
    pg_catalog.now() + pg_catalog.make_interval(secs => p_ttl_seconds)
  )
  ON CONFLICT (idempotency_key) DO UPDATE SET
    response_payload = EXCLUDED.response_payload,
    expires_at = EXCLUDED.expires_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.service_write_generation_audit(
  p_request_id text,
  p_billing_root_hash text,
  p_status text,
  p_error_code text DEFAULT NULL,
  p_stripe_status text DEFAULT NULL,
  p_quota_transition text DEFAULT NULL,
  p_gemini_finish_reason text DEFAULT NULL,
  p_thoughts_tokens integer DEFAULT NULL,
  p_output_tokens integer DEFAULT NULL,
  p_hop_latencies_ms jsonb DEFAULT NULL,
  p_schema_version integer DEFAULT 1
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO private.generation_audit (
    request_id,
    billing_root_hash,
    status,
    error_code,
    stripe_status,
    quota_transition,
    gemini_finish_reason,
    thoughts_tokens,
    output_tokens,
    hop_latencies_ms,
    schema_version
  )
  VALUES (
    p_request_id,
    p_billing_root_hash,
    p_status,
    p_error_code,
    p_stripe_status,
    p_quota_transition,
    p_gemini_finish_reason,
    p_thoughts_tokens,
    p_output_tokens,
    p_hop_latencies_ms,
    p_schema_version
  )
  ON CONFLICT (request_id) DO UPDATE SET
    status = EXCLUDED.status,
    error_code = EXCLUDED.error_code,
    quota_transition = EXCLUDED.quota_transition,
    gemini_finish_reason = EXCLUDED.gemini_finish_reason,
    thoughts_tokens = EXCLUDED.thoughts_tokens,
    output_tokens = EXCLUDED.output_tokens,
    hop_latencies_ms = EXCLUDED.hop_latencies_ms;
END;
$$;

CREATE OR REPLACE FUNCTION public.service_reserve_pro_quota_lease(
  p_billing_root_hash text,
  p_period_start timestamptz,
  p_period_end timestamptz,
  p_idempotency_key text,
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
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_billing_root_hash, 0)
  );

  SELECT * INTO v_existing
  FROM private.pro_quota_reservations
  WHERE idempotency_key = p_idempotency_key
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

  -- Check released failure throttles (max 5/hr, max 10/cycle)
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

  -- Check 3-plan quota count excluding current expired row if reclaiming in place
  SELECT COUNT(*) INTO v_active_count
  FROM private.pro_quota_reservations
  WHERE billing_root_hash = p_billing_root_hash
    AND period_start >= (p_period_start - interval '5 minutes')
    AND idempotency_key <> p_idempotency_key
    AND (status = 'committed' OR (status = 'reserved' AND lease_expires_at > pg_catalog.now()));

  IF v_active_count >= 3 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'quota_exhausted');
  END IF;

  INSERT INTO private.pro_quota_reservations (
    billing_root_hash,
    period_start,
    period_end,
    idempotency_key,
    status,
    lease_expires_at
  )
  VALUES (
    p_billing_root_hash,
    p_period_start,
    p_period_end,
    p_idempotency_key,
    'reserved',
    v_new_lease_expires
  )
  ON CONFLICT (idempotency_key) DO UPDATE SET
    billing_root_hash = EXCLUDED.billing_root_hash,
    period_start = EXCLUDED.period_start,
    period_end = EXCLUDED.period_end,
    status = 'reserved',
    lease_expires_at = EXCLUDED.lease_expires_at;

  RETURN pg_catalog.jsonb_build_object('status', 'reserved', 'lease_expires_at', v_new_lease_expires);
END;
$$;

CREATE OR REPLACE FUNCTION public.service_commit_pro_quota_lease(p_idempotency_key text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_rows integer := 0;
BEGIN
  UPDATE private.pro_quota_reservations
  SET status = 'committed'
  WHERE idempotency_key = p_idempotency_key
    AND status = 'reserved'
    AND lease_expires_at > pg_catalog.now();

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END;
$$;

CREATE OR REPLACE FUNCTION public.service_release_pro_quota_lease(p_idempotency_key text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_rows integer := 0;
BEGIN
  UPDATE private.pro_quota_reservations
  SET status = 'released'
  WHERE idempotency_key = p_idempotency_key
    AND status = 'reserved';

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END;
$$;

DO $$
DECLARE
  v_fn text;
  v_service_fns text[] := ARRAY[
    'public.service_get_subscription(uuid)',
    'public.service_upsert_subscription(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz)',
    'public.service_resolve_user_by_stripe(text, text)',
    'public.service_apply_stripe_webhook(text, text, bigint, uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text)',
    'public.service_check_idempotency(text, uuid)',
    'public.service_save_idempotency(text, uuid, jsonb, integer)',
    'public.service_write_generation_audit(text, text, text, text, text, text, text, integer, integer, jsonb, integer)',
    'public.service_reserve_pro_quota_lease(text, timestamptz, timestamptz, text, integer)',
    'public.service_commit_pro_quota_lease(text)',
    'public.service_release_pro_quota_lease(text)'
  ];
BEGIN
  FOREACH v_fn IN ARRAY v_service_fns LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || v_fn || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || v_fn || ' TO service_role';
  END LOOP;
END;
$$;

-- 3. Daily pg_cron TTL purge (when pg_cron extension is installed)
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
END;
$$;

REVOKE ALL ON FUNCTION private.run_ttl_cleanup() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.run_ttl_cleanup() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule(
      'block12_ttl_cleanup',
      '0 3 * * *',
      'SELECT private.run_ttl_cleanup();'
    );
  END IF;
END;
$$;
