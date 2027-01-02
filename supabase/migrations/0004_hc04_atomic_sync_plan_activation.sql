-- ============================================================================
-- Migration 0004 — HC-04: make public.sync_plan_activation atomic on conflicts.
--
-- WHAT CHANGES
--   Replaces public.sync_plan_activation (exact same 8-parameter signature,
--   return shape, grants, account isolation, Pro check, and 20-plan trigger
--   interaction as migration 0002).
--
-- ATOMICITY GUARANTEE
--   1. Serializes concurrent activations for the same user with a transaction-
--      scoped advisory lock.
--   2. Locks and checks both user_profiles and target plan sync_version BEFORE
--      deleting pruned plans, archiving other active plans, or writing rows.
--   3. Wraps all mutations in a PL/pgSQL subtransaction (BEGIN ... EXCEPTION)
--      so any conflict discovered after a write (e.g., concurrent first-insert
--      race with sync_plan_upsert or sync_profile) rolls back ALL prior
--      deletes, archives, plan inserts/updates, and version counter changes
--      before returning status = 'stale_version'.
--   4. Excludes p_plan_id from p_pruned_plan_ids so a caller cannot prune the
--      target plan it is activating.
--
-- ROLLBACK STRATEGY
--   Pure function replacement; no schema or data changes. To roll back,
--   recreate public.sync_plan_activation verbatim from
--   0002_rpcs_and_ttl_cron.sql (including REVOKE/GRANT).
-- ============================================================================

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
  v_conflict_version integer := 0;
BEGIN
  IF v_uid IS NULL OR NOT private.has_active_pro(v_uid) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'pro_lapsed');
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('sync_plan_activation:' || v_uid::text, 0)
  );

  SELECT sync_version INTO v_prof_current
  FROM public.user_profiles
  WHERE user_id = v_uid
  FOR UPDATE;

  IF p_expected_profile_sync_version IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'stale_version',
      'server_sync_version', COALESCE(v_prof_current, 0)
    );
  END IF;

  IF NOT FOUND THEN
    IF p_expected_profile_sync_version IS DISTINCT FROM 0 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', 0);
    END IF;
    v_prof_current := 0;
  ELSIF v_prof_current IS DISTINCT FROM p_expected_profile_sync_version THEN
    RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', v_prof_current);
  END IF;

  SELECT sync_version INTO v_plan_current
  FROM public.plans
  WHERE id = p_plan_id AND user_id = v_uid
  FOR UPDATE;

  IF p_expected_plan_sync_version IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'stale_version',
      'server_sync_version', COALESCE(v_plan_current, 0)
    );
  END IF;

  IF NOT FOUND THEN
    IF p_expected_plan_sync_version IS DISTINCT FROM 0 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', 0);
    END IF;
    v_plan_current := 0;
  ELSIF v_plan_current IS DISTINCT FROM p_expected_plan_sync_version THEN
    RETURN pg_catalog.jsonb_build_object('status', 'stale_version', 'server_sync_version', v_plan_current);
  END IF;

  -- Subtransaction ensures any post-write conflict rolls back every delete,
  -- archive, plan write, and version counter update before returning.
  BEGIN
    IF p_pruned_plan_ids IS NOT NULL AND pg_catalog.array_length(p_pruned_plan_ids, 1) > 0 THEN
      UPDATE public.user_profiles
      SET active_plan_id = NULL
      WHERE user_id = v_uid
        AND active_plan_id = ANY(p_pruned_plan_ids)
        AND active_plan_id <> p_plan_id;

      DELETE FROM public.plans
      WHERE user_id = v_uid
        AND id = ANY(p_pruned_plan_ids)
        AND id <> p_plan_id;
    END IF;

    UPDATE public.plans
    SET status = 'archived',
        sync_version = sync_version + 1,
        updated_at = pg_catalog.now()
    WHERE user_id = v_uid
      AND status = 'active'
      AND id <> p_plan_id;

    IF v_plan_current = 0 THEN
      INSERT INTO public.plans (
        id, user_id, origin, status, sync_version, schema_version, plan_data, created_at, updated_at
      )
      VALUES (
        p_plan_id, v_uid, p_origin, 'active', 1, p_schema_version, p_plan_data, pg_catalog.now(), pg_catalog.now()
      )
      ON CONFLICT (id) DO NOTHING
      RETURNING sync_version INTO v_plan_new;

      IF v_plan_new IS NULL THEN
        SELECT sync_version INTO v_conflict_version
        FROM public.plans
        WHERE id = p_plan_id AND user_id = v_uid;
        v_conflict_version := COALESCE(v_conflict_version, 1);
        RAISE EXCEPTION 'sync_plan_activation_conflict' USING ERRCODE = 'P0099';
      END IF;
    ELSE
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

    IF v_prof_current = 0 THEN
      INSERT INTO public.user_profiles (
        user_id, active_plan_id, sync_version, profile_data, updated_at
      )
      VALUES (v_uid, p_plan_id, 1, p_profile_data, pg_catalog.now())
      ON CONFLICT (user_id) DO NOTHING
      RETURNING sync_version INTO v_prof_new;

      IF v_prof_new IS NULL THEN
        SELECT sync_version INTO v_conflict_version
        FROM public.user_profiles
        WHERE user_id = v_uid;
        v_conflict_version := COALESCE(v_conflict_version, 1);
        RAISE EXCEPTION 'sync_plan_activation_conflict' USING ERRCODE = 'P0099';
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
  EXCEPTION
    WHEN SQLSTATE 'P0099' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'stale_version',
        'server_sync_version', v_conflict_version
      );
  END;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'profile_sync_version', v_prof_new,
    'plan_sync_version', v_plan_new
  );
END;
$$;

REVOKE ALL ON FUNCTION public.sync_plan_activation(integer, jsonb, uuid, text, integer, integer, jsonb, uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_plan_activation(integer, jsonb, uuid, text, integer, integer, jsonb, uuid[]) TO authenticated;
