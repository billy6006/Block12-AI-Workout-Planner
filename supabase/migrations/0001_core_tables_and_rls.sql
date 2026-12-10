-- Block12 Stage 2 Core Schema, Constraints, Triggers, Comp Allowlist & Pro-Gated RLS

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO service_role;

-- 1. Public user-scoped tables
CREATE TABLE public.user_profiles (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  active_plan_id uuid NULL,
  sync_version integer NOT NULL DEFAULT 1 CHECK (sync_version >= 1),
  profile_data jsonb NOT NULL CHECK (octet_length(profile_data::text) <= 262144),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.plans (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  origin text NOT NULL CHECK (origin IN ('free_copy_paste', 'pro_ai')),
  status text NOT NULL CHECK (status IN ('active', 'archived')),
  sync_version integer NOT NULL DEFAULT 1 CHECK (sync_version >= 1),
  schema_version integer NOT NULL CHECK (schema_version >= 1),
  plan_data jsonb NOT NULL CHECK (octet_length(plan_data::text) <= 262144),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_plans_user_status ON public.plans(user_id, status, updated_at);

ALTER TABLE public.user_profiles
  ADD CONSTRAINT fk_active_plan
  FOREIGN KEY (active_plan_id) REFERENCES public.plans(id) ON DELETE SET NULL;

CREATE TABLE public.plan_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  plan_id uuid NULL,
  reason_code text NOT NULL CHECK (
    reason_code IN ('unsafe_exercise', 'broken_structure', 'wrong_equipment', 'other')
  ),
  note text NULL CHECK (note IS NULL OR char_length(note) <= 500),
  schema_version integer NOT NULL CHECK (schema_version >= 1),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_plan_reports_user_created ON public.plan_reports(user_id, created_at);

-- Enforce max 20 plans per user with advisory lock serialization
CREATE OR REPLACE FUNCTION public.enforce_max_plans_per_user()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_count integer;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('plans:' || NEW.user_id::text, 0)
  );
  SELECT count(*) INTO v_count
  FROM public.plans
  WHERE user_id = NEW.user_id;

  IF v_count >= 20 THEN
    RAISE EXCEPTION 'plan_limit_exceeded: maximum 20 plans allowed per user'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_enforce_max_plans_per_user
  BEFORE INSERT ON public.plans
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_max_plans_per_user();

-- Enforce max 10 plan_reports per user per 24h with advisory lock serialization
CREATE OR REPLACE FUNCTION public.enforce_plan_reports_rate_limit()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_count integer;
BEGIN
  IF NEW.user_id IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('reports:' || NEW.user_id::text, 0)
  );
  SELECT count(*) INTO v_count
  FROM public.plan_reports
  WHERE user_id = NEW.user_id
    AND created_at >= pg_catalog.now() - interval '24 hours';

  IF v_count >= 10 THEN
    RAISE EXCEPTION 'report_rate_limit_exceeded: maximum 10 reports per 24 hours'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_enforce_plan_reports_rate_limit
  BEFORE INSERT ON public.plan_reports
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_plan_reports_rate_limit();

-- 2. Non-exposed private backend tables
-- Dashboard-managed free-Pro allowlist (still capped at 3 AI plans/month)
CREATE TABLE private.comped_emails (
  email text PRIMARY KEY CHECK (email = lower(btrim(email))),
  note text NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE private.subscriptions (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  stripe_customer_id text NULL,
  stripe_subscription_id text NULL,
  status text NOT NULL CHECK (status IN ('active', 'in_grace_period', 'expired')),
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  period_start timestamptz NULL,
  period_end timestamptz NULL,
  effective_expires_at timestamptz NULL,
  billing_root_hash text NULL,
  last_event_created bigint NOT NULL DEFAULT 0,
  synced_at timestamptz NULL
);

CREATE INDEX idx_subscriptions_stripe_customer ON private.subscriptions(stripe_customer_id);
CREATE INDEX idx_subscriptions_stripe_subscription ON private.subscriptions(stripe_subscription_id);

CREATE TABLE private.pro_quota_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  billing_root_hash text NOT NULL,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('reserved', 'committed', 'released')),
  lease_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_pro_quota_reservations_cycle
  ON private.pro_quota_reservations(billing_root_hash, period_start);

CREATE TABLE private.pro_generation_idempotency (
  idempotency_key text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  response_payload jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX idx_pro_gen_idempotency_expires
  ON private.pro_generation_idempotency(expires_at);

CREATE TABLE private.generation_audit (
  request_id text PRIMARY KEY,
  billing_root_hash text NULL,
  status text NOT NULL,
  error_code text NULL,
  stripe_status text NULL,
  quota_transition text NULL,
  gemini_finish_reason text NULL,
  thoughts_tokens integer NULL,
  output_tokens integer NULL,
  hop_latencies_ms jsonb NULL,
  schema_version integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_generation_audit_created ON private.generation_audit(created_at);

CREATE TABLE private.stripe_webhook_events (
  event_id text PRIMARY KEY,
  event_type text NOT NULL,
  stripe_subscription_id text NULL,
  status_after text NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_stripe_webhook_events_received ON private.stripe_webhook_events(received_at);

-- 3. Pro entitlement helper functions
CREATE OR REPLACE FUNCTION private.is_comped_user(p_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM auth.users u
    JOIN private.comped_emails c
      ON c.email = pg_catalog.lower(pg_catalog.btrim(u.email))
    WHERE u.id = p_uid
      AND u.email IS NOT NULL
      AND u.email_confirmed_at IS NOT NULL
  );
$$;

CREATE OR REPLACE FUNCTION private.has_active_pro(p_uid uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT (
    EXISTS (
      SELECT 1
      FROM private.subscriptions s
      WHERE s.user_id = p_uid
        AND s.status IN ('active', 'in_grace_period')
        AND s.effective_expires_at > pg_catalog.now()
    )
    OR private.is_comped_user(p_uid)
  );
$$;

REVOKE ALL ON FUNCTION private.is_comped_user(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.has_active_pro(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.is_comped_user(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION private.has_active_pro(uuid) TO service_role, authenticated;

-- 4. Per-command Pro-gated RLS on public tables
ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plan_reports ENABLE ROW LEVEL SECURITY;

CREATE POLICY user_profiles_select_pro
  ON public.user_profiles
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id AND private.has_active_pro(auth.uid()));

CREATE POLICY user_profiles_insert_pro
  ON public.user_profiles
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id AND private.has_active_pro(auth.uid()));

CREATE POLICY user_profiles_update_pro
  ON public.user_profiles
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id AND private.has_active_pro(auth.uid()))
  WITH CHECK (auth.uid() = user_id AND private.has_active_pro(auth.uid()));

CREATE POLICY user_profiles_delete_pro
  ON public.user_profiles
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id AND private.has_active_pro(auth.uid()));

CREATE POLICY plans_select_pro
  ON public.plans
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id AND private.has_active_pro(auth.uid()));

CREATE POLICY plans_insert_pro
  ON public.plans
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id AND private.has_active_pro(auth.uid()));

CREATE POLICY plans_update_pro
  ON public.plans
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id AND private.has_active_pro(auth.uid()))
  WITH CHECK (auth.uid() = user_id AND private.has_active_pro(auth.uid()));

CREATE POLICY plans_delete_pro
  ON public.plans
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id AND private.has_active_pro(auth.uid()));

CREATE POLICY plan_reports_insert_pro
  ON public.plan_reports
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id AND private.has_active_pro(auth.uid()));
