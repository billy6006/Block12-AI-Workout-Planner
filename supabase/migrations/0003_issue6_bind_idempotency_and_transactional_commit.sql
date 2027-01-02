-- ============================================================================
-- Migration 0003 — Issue #6: bind quota reservations and idempotency records
-- to the authenticated user + intake fingerprint; transactional commit+save.
--
-- WHAT CHANGES
--   1. private.pro_quota_reservations gains user_id + intake_fingerprint.
--      The global UNIQUE(idempotency_key) becomes UNIQUE(user_id, idempotency_key)
--      so two accounts can no longer collide on (or hijack) the same key.
--   2. private.pro_generation_idempotency gains intake_fingerprint and moves
--      from PRIMARY KEY(idempotency_key) to PRIMARY KEY(user_id, idempotency_key),
--      preventing cross-account key overwrite.
--   3. service_reserve_pro_quota_lease / service_release_pro_quota_lease are
--      recreated with ownership parameters (p_uid, p_intake_fingerprint).
--   4. service_commit_pro_quota_lease (standalone commit) and
--      service_save_idempotency (standalone result save) are DROPPED as
--      obsolete. They are replaced by the transactional
--      service_commit_lease_and_save_result, which commits the lease and saves
--      the cached result atomically, verifies ownership, and refuses to
--      backfill a committed reservation whose cached result is missing or
--      expired (safe replay_expired outcome).
--   5. service_check_idempotency additionally returns intake_fingerprint.
--
-- DATA PRESERVATION
--   - Existing reservation rows are backfilled with user_id using, in order:
--       (a) the idempotency table (same idempotency_key),
--       (b) private.subscriptions.billing_root_hash,
--       (c) the deterministic comped hash 'comped:'||sha256(uid).
--   - Rows that cannot be attributed to any account are NEVER deleted. The
--     migration ABORTS with an explicit, actionable error instead. Each
--     migration file runs in a single transaction, so an abort leaves the
--     database exactly as it was before this migration. An operator must
--     attribute the rows manually (e.g. insert the missing ownership mapping)
--     or deliberately clear stale reservations, then re-run. This migration
--     destroys no existing data.
--   - The fingerprint columns stay NULLABLE: legacy rows simply can never be
--     committed or replayed again (fail-safe: they resolve to
--     replay_expired / intake_changed instead of leaking another intake's
--     result).
--
-- ROLLBACK STRATEGY
--   Preferred: restore the database from a backup taken before this
--   migration. This migration deletes no data (it only adds nullable columns,
--   backfills ownership, tightens keys and replaces functions), so a rollback
--   is a pure schema reversal.
--   Manual down-procedure (reverse of the up-steps, run in a transaction):
--     1. DROP FUNCTION IF EXISTS public.service_commit_lease_and_save_result(text, uuid, text, jsonb, integer);
--     2. DROP FUNCTION IF EXISTS public.service_reserve_pro_quota_lease(text, timestamptz, timestamptz, text, uuid, text, integer);
--     3. DROP FUNCTION IF EXISTS public.service_release_pro_quota_lease(text, uuid);
--     4. Recreate the 0002 definitions of service_check_idempotency(text, uuid),
--        service_reserve_pro_quota_lease(text, timestamptz, timestamptz, text, integer),
--        service_release_pro_quota_lease(text), service_commit_pro_quota_lease(text),
--        and service_save_idempotency(text, uuid, jsonb, integer) verbatim from
--        0002_rpcs_and_ttl_cron.sql (including their REVOKE/GRANT block).
--     5. ALTER TABLE private.pro_generation_idempotency
--          DROP CONSTRAINT pro_generation_idempotency_pkey;
--        ALTER TABLE private.pro_generation_idempotency
--          ADD PRIMARY KEY (idempotency_key);
--        (Only valid while no two users share an idempotency_key; the old
--         global uniqueness guarantee makes this safe for pre-existing data.)
--     6. ALTER TABLE private.pro_quota_reservations
--          DROP CONSTRAINT pro_quota_reservations_user_key;
--        ALTER TABLE private.pro_quota_reservations
--          ADD CONSTRAINT pro_quota_reservations_idempotency_key UNIQUE (idempotency_key);
--     7. ALTER TABLE private.pro_quota_reservations DROP COLUMN user_id, DROP COLUMN intake_fingerprint;
--        ALTER TABLE private.pro_generation_idempotency DROP COLUMN intake_fingerprint;
--   Note: rolling back re-opens the cross-account key collision vulnerability;
--   rollback is intended for failed upgrades, not for normal operation.
-- ============================================================================

-- 1. New columns ------------------------------------------------------------
ALTER TABLE private.pro_quota_reservations
  ADD COLUMN IF NOT EXISTS user_id uuid NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS intake_fingerprint text NULL;

ALTER TABLE private.pro_generation_idempotency
  ADD COLUMN IF NOT EXISTS intake_fingerprint text NULL;

-- 2. Best-effort ownership backfill -----------------------------------------

-- (a) Via the idempotency table (same idempotency key -> same user).
UPDATE private.pro_quota_reservations r
SET user_id = i.user_id
FROM private.pro_generation_idempotency i
WHERE r.user_id IS NULL
  AND i.idempotency_key = r.idempotency_key;

-- (b) Via the subscription's billing root hash.
UPDATE private.pro_quota_reservations r
SET user_id = s.user_id
FROM private.subscriptions s
WHERE r.user_id IS NULL
  AND r.billing_root_hash IS NOT NULL
  AND s.billing_root_hash = r.billing_root_hash;

-- (c) Comp users use the deterministic hash 'comped:'||sha256(uid::text).
UPDATE private.pro_quota_reservations r
SET user_id = u.id
FROM auth.users u
WHERE r.user_id IS NULL
  AND r.billing_root_hash = 'comped:' || pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(u.id::text, 'UTF8')),
    'hex'
  );

-- Rows that still cannot be attributed are NEVER deleted (see header: DATA
-- PRESERVATION). Abort the migration with an explicit, actionable error
-- instead; the surrounding transaction guarantees no partial application.
DO $$
DECLARE
  v_orphans integer;
BEGIN
  SELECT pg_catalog.count(*) INTO v_orphans
  FROM private.pro_quota_reservations
  WHERE user_id IS NULL;

  IF v_orphans > 0 THEN
    RAISE EXCEPTION
      'migration 0003 aborted safely: % pro_quota_reservations row(s) could not be attributed to a user; no data was deleted. Attribute the rows manually or clear stale reservations deliberately, then re-run.',
      v_orphans;
  END IF;
END;
$$;

ALTER TABLE private.pro_quota_reservations
  ALTER COLUMN user_id SET NOT NULL;

-- 3. Composite keys -----------------------------------------------------------
-- Old global UNIQUE(idempotency_key) (auto-named *_key by Postgres).
ALTER TABLE private.pro_quota_reservations
  DROP CONSTRAINT IF EXISTS pro_quota_reservations_idempotency_key_key;

ALTER TABLE private.pro_quota_reservations
  ADD CONSTRAINT pro_quota_reservations_user_key
  UNIQUE (user_id, idempotency_key);

ALTER TABLE private.pro_generation_idempotency
  DROP CONSTRAINT IF EXISTS pro_generation_idempotency_pkey;

ALTER TABLE private.pro_generation_idempotency
  ADD CONSTRAINT pro_generation_idempotency_pkey
  PRIMARY KEY (user_id, idempotency_key);

-- 4. Function replacement ----------------------------------------------------
-- The 0002 signatures differ from the new ones, so DROP first to avoid
-- leaving overloads (an overload with the old signature would keep the
-- unscoped, vulnerable behaviour callable).
DROP FUNCTION IF EXISTS public.service_reserve_pro_quota_lease(text, timestamptz, timestamptz, text, integer);
DROP FUNCTION IF EXISTS public.service_commit_pro_quota_lease(text);
DROP FUNCTION IF EXISTS public.service_release_pro_quota_lease(text);
DROP FUNCTION IF EXISTS public.service_save_idempotency(text, uuid, jsonb, integer);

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
  v_fingerprint text;
BEGIN
  SELECT response_payload, intake_fingerprint INTO v_payload, v_fingerprint
  FROM private.pro_generation_idempotency
  WHERE idempotency_key = p_idempotency_key
    AND user_id = p_uid
    AND expires_at > pg_catalog.now();

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('hit', false);
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'hit', true,
    'response_payload', v_payload,
    'intake_fingerprint', v_fingerprint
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
    -- Otherwise: reserved but lease expired -> fall through and reclaim in place.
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

  -- Check 3-plan quota count, excluding this exact (user, key) row when
  -- reclaiming in place.
  SELECT COUNT(*) INTO v_active_count
  FROM private.pro_quota_reservations
  WHERE billing_root_hash = p_billing_root_hash
    AND period_start >= (p_period_start - interval '5 minutes')
    AND NOT (user_id = p_uid AND idempotency_key = p_idempotency_key)
    AND (status = 'committed' OR (status = 'reserved' AND lease_expires_at > pg_catalog.now()));

  IF v_active_count >= 3 THEN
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

CREATE OR REPLACE FUNCTION public.service_release_pro_quota_lease(
  p_idempotency_key text,
  p_uid uuid
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_rows integer := 0;
BEGIN
  IF p_uid IS NULL THEN
    RAISE EXCEPTION 'service_release_pro_quota_lease requires p_uid'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  UPDATE private.pro_quota_reservations
  SET status = 'released'
  WHERE user_id = p_uid
    AND idempotency_key = p_idempotency_key
    AND status = 'reserved';

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END;
$$;

-- Transactional commit + result save. Replaces the obsolete standalone
-- service_commit_pro_quota_lease + service_save_idempotency pair so a lease
-- can never be committed without its cached result being persisted (and vice
-- versa). All lookups are scoped to (p_uid, key): another account can neither
-- commit nor replay this reservation.
CREATE OR REPLACE FUNCTION public.service_commit_lease_and_save_result(
  p_idempotency_key text,
  p_uid uuid,
  p_intake_fingerprint text,
  p_response_payload jsonb,
  p_ttl_seconds integer DEFAULT 900
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_reservation private.pro_quota_reservations%ROWTYPE;
  v_cached private.pro_generation_idempotency%ROWTYPE;
BEGIN
  IF p_uid IS NULL THEN
    RAISE EXCEPTION 'service_commit_lease_and_save_result requires p_uid'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_response_payload IS NULL THEN
    RAISE EXCEPTION 'service_commit_lease_and_save_result requires p_response_payload'
      USING ERRCODE = 'not_null_violation';
  END IF;

  SELECT * INTO v_reservation
  FROM private.pro_quota_reservations
  WHERE user_id = p_uid
    AND idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF NOT FOUND THEN
    -- No lease ever existed for this (user, key), or it was removed by TTL
    -- cleanup. No credit was consumed; the client treats this as definitive.
    RETURN pg_catalog.jsonb_build_object('status', 'lease_expired');
  END IF;

  IF v_reservation.status = 'committed' THEN
    SELECT * INTO v_cached
    FROM private.pro_generation_idempotency
    WHERE user_id = p_uid
      AND idempotency_key = p_idempotency_key
      AND expires_at > pg_catalog.now();

    IF NOT FOUND THEN
      -- NEVER backfill: a committed reservation with a missing or expired
      -- cached result must not silently re-commit new content. The handler
      -- surfaces this as replay_expired.
      RETURN pg_catalog.jsonb_build_object('status', 'replay_expired');
    END IF;

    IF v_cached.intake_fingerprint IS DISTINCT FROM p_intake_fingerprint THEN
      RETURN pg_catalog.jsonb_build_object('status', 'intake_mismatch');
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'status', 'replay',
      'response_payload', v_cached.response_payload
    );
  END IF;

  IF v_reservation.status = 'released' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'key_already_released');
  END IF;

  -- status = 'reserved'
  IF v_reservation.lease_expires_at <= pg_catalog.now() THEN
    RETURN pg_catalog.jsonb_build_object('status', 'lease_expired');
  END IF;

  IF v_reservation.intake_fingerprint IS DISTINCT FROM p_intake_fingerprint THEN
    -- A newer request with different intake answers has reclaimed (or is
    -- about to reclaim) this key. Do NOT commit stale content and do NOT
    -- release: the expired/mismatched lease restores the credit via TTL,
    -- preventing a stale response from overwriting a newer request.
    RETURN pg_catalog.jsonb_build_object('status', 'intake_mismatch');
  END IF;

  UPDATE private.pro_quota_reservations
  SET status = 'committed'
  WHERE user_id = p_uid
    AND idempotency_key = p_idempotency_key
    AND status = 'reserved';

  INSERT INTO private.pro_generation_idempotency (
    user_id,
    idempotency_key,
    intake_fingerprint,
    response_payload,
    expires_at
  )
  VALUES (
    p_uid,
    p_idempotency_key,
    p_intake_fingerprint,
    p_response_payload,
    pg_catalog.now() + pg_catalog.make_interval(secs => p_ttl_seconds)
  )
  ON CONFLICT (user_id, idempotency_key) DO UPDATE SET
    intake_fingerprint = EXCLUDED.intake_fingerprint,
    response_payload = EXCLUDED.response_payload,
    expires_at = EXCLUDED.expires_at;

  RETURN pg_catalog.jsonb_build_object('status', 'committed');
END;
$$;

-- 5. Privileged access --------------------------------------------------------
-- Mirror the 0002 pattern: no execution rights for PUBLIC/anon/authenticated;
-- service_role only. Dropped 0002 functions lost their grants with the
-- functions themselves.
DO $$
DECLARE
  v_fn text;
  v_service_fns text[] := ARRAY[
    'public.service_check_idempotency(text, uuid)',
    'public.service_reserve_pro_quota_lease(text, timestamptz, timestamptz, text, uuid, text, integer)',
    'public.service_release_pro_quota_lease(text, uuid)',
    'public.service_commit_lease_and_save_result(text, uuid, text, jsonb, integer)'
  ];
BEGIN
  FOREACH v_fn IN ARRAY v_service_fns LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || v_fn || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || v_fn || ' TO service_role';
  END LOOP;
END;
$$;