-- ============================================================================
-- Migration 0005 — Enforce same-owner active_plan_id on user_profiles and
-- public.sync_profile.
--
-- WHAT CHANGES
--   1. Adds UNIQUE (id, user_id) (plans_id_user_id_key) on public.plans.
--   2. Replaces single-column fk_active_plan on public.user_profiles with
--      PostgreSQL 15+ composite:
--        FOREIGN KEY (active_plan_id, user_id)
--        REFERENCES public.plans(id, user_id)
--        ON DELETE SET NULL (active_plan_id)
--      Default MATCH SIMPLE allows (NULL, user_id) while requiring every
--      non-null active_plan_id to belong to the same user_id. Nulling only
--      active_plan_id preserves the user_id primary key and uses
--      user_profiles_pkey (user_id) instead of scanning user_profiles.
--   3. Replaces public.sync_profile(integer, jsonb, uuid) with the exact same
--      signature, return shape, SECURITY DEFINER, SET search_path = '', and
--      authenticated-only grants to:
--        (a) reject NULL p_expected_sync_version cleanly as stale_version,
--        (b) check optimistic sync_version before validating p_active_plan_id
--            so stale offline devices still recover via cloud snapshot, and
--        (c) validate non-null p_active_plan_id ownership for v_uid, raising
--            SQLSTATE 23503 (foreign_key_violation, HTTP 409) identically for
--            foreign and nonexistent plan UUIDs. This eliminates the
--            cross-account UUID existence oracle without returning 42501
--            (HTTP 403), which src/services/syncOutbox.ts treats as
--            paused_pro_lapsed.
--
-- DATA PRESERVATION
--   - Before altering constraints, this migration checks for any existing
--     public.user_profiles row whose non-null active_plan_id is not owned by
--     user_id. If any mismatch exists, it ABORTS safely with an actionable
--     error and modifies no data.
--
-- ROLLBACK STRATEGY
--   Note: rolling back re-opens the cross-account active_plan_id defect;
--   rollback is intended only for failed upgrades.
--   Manual down-procedure (run in a single transaction):
--     1. Recreate public.sync_profile(integer, jsonb, uuid) verbatim from
--        0002_rpcs_and_ttl_cron.sql (including REVOKE/GRANT).
--     2. ALTER TABLE public.user_profiles DROP CONSTRAINT IF EXISTS fk_active_plan;
--     3. ALTER TABLE public.user_profiles
--          ADD CONSTRAINT fk_active_plan
--          FOREIGN KEY (active_plan_id) REFERENCES public.plans(id) ON DELETE SET NULL;
--     4. ALTER TABLE public.plans DROP CONSTRAINT IF EXISTS plans_id_user_id_key;
-- ============================================================================

DO $$
DECLARE
  v_mismatches integer;
BEGIN
  SELECT pg_catalog.count(*) INTO v_mismatches
  FROM public.user_profiles up
  LEFT JOIN public.plans p
    ON p.id = up.active_plan_id
   AND p.user_id = up.user_id
  WHERE up.active_plan_id IS NOT NULL
    AND p.id IS NULL;

  IF v_mismatches > 0 THEN
    RAISE EXCEPTION
      'migration 0005 aborted safely: % user_profiles row(s) reference an active_plan_id not owned by user_id; no data was modified. Clear or repair mismatched active_plan_id values deliberately, then re-run.',
      v_mismatches;
  END IF;
END;
$$;

ALTER TABLE public.plans
  ADD CONSTRAINT plans_id_user_id_key
  UNIQUE (id, user_id);

ALTER TABLE public.user_profiles
  DROP CONSTRAINT IF EXISTS fk_active_plan;

ALTER TABLE public.user_profiles
  ADD CONSTRAINT fk_active_plan
  FOREIGN KEY (active_plan_id, user_id)
  REFERENCES public.plans(id, user_id)
  ON DELETE SET NULL (active_plan_id);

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
  v_has_profile boolean := false;
BEGIN
  IF v_uid IS NULL OR NOT private.has_active_pro(v_uid) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'pro_lapsed');
  END IF;

  SELECT sync_version INTO v_current
  FROM public.user_profiles
  WHERE user_id = v_uid
  FOR UPDATE;
  v_has_profile := FOUND;

  IF p_expected_sync_version IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'stale_version',
      'server_sync_version', COALESCE(v_current, 0)
    );
  END IF;

  IF NOT v_has_profile THEN
    IF p_expected_sync_version IS DISTINCT FROM 0 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', 0);
    END IF;
  ELSIF v_current IS DISTINCT FROM p_expected_sync_version THEN
    RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', v_current);
  END IF;

  IF p_active_plan_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.plans p
    WHERE p.id = p_active_plan_id
      AND p.user_id = v_uid
  ) THEN
    RAISE EXCEPTION 'active_plan_id must reference a plan owned by the authenticated user'
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF NOT v_has_profile THEN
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

REVOKE ALL ON FUNCTION public.sync_profile(integer, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_profile(integer, jsonb, uuid) TO authenticated;
