-- ============================================================================
-- DRAFT CANDIDATE ONLY — DO NOT PLACE IN supabase/migrations/ OR EXECUTE YET.
-- Block12 B12-TRIAL-02C-2A-R1: Subscription Ownership Consistency & Coordination
-- with the Verified 0006 Checkout Customer Ownership Foundation.
--
-- Prerequisites:
--   - Migrations 0001-0005 applied unchanged.
--   - supabase/drafts/0006_checkout_attempts.sql applied unchanged.
--
-- What this draft changes:
--   1. Adds private.subscription_ownership_links (immutable account ownership
--      ledger for Stripe subscription IDs, mirroring 0006's
--      private.checkout_customer_links) with SELECT-only grant to service_role
--      and an immutability trigger.
--   2. Adds private.stripe_webhook_event_identities (immutable receipt ledger
--      for new webhook deliveries, FK ON DELETE CASCADE to
--      private.stripe_webhook_events for 90-day TTL retention) with
--      SELECT-only grant to service_role and an immutability trigger.
--   3. Adds BEFORE DELETE trigger on private.subscriptions to preserve
--      unambiguous ownership evidence in private.checkout_customer_links and
--      private.subscription_ownership_links with user_id = NULL when an
--      account is deleted (preserving account_id_snapshot).
--   4. Adds 6 private.* internal helpers (ALL revoked from PUBLIC, anon,
--      authenticated, and service_role):
--        - private.guard_subscription_ownership_link_immutability()
--        - private.guard_webhook_event_identity_immutability()
--        - private.preserve_subscription_ownership_on_delete()
--        - private.persist_subscription_ownership_link(uuid, text)
--        - private.validate_and_lock_subscription_write(uuid, text, text, boolean)
--        - private.apply_validated_subscription_upsert(...)
--   5. Replaces 3 existing public RPCs (EXACT 0002 signatures, parameter names,
--      defaults, return types, SECURITY DEFINER, search_path = '', and
--      service_role-only grants):
--        - public.service_resolve_user_by_stripe(text, text) -> uuid
--        - public.service_upsert_subscription(...) -> void
--        - public.service_apply_stripe_webhook(...) -> jsonb
--
-- Canonical lock order in 0007 (see 0007_subscription_ownership.md for exact
-- per-function paths including 0006 and auth.users deletion cascades):
--   Level 1: 'stripe_webhook_event:' || event_id      (webhook RPC only)
--   Level 2: 'checkout_attempt:'     || user_id       (matches 0006)
--   Level 3: 'checkout_customer:'    || cus_id ASC    (matches 0006)
--   Level 4: 'stripe_subscription:'  || sub_id ASC
--   Level 5a: auth.users row FOR KEY SHARE (WHERE id = p_uid)
--   Level 5b: private.subscriptions row FOR UPDATE (WHERE user_id = p_uid)
--
-- Explicit non-goals (separate later work):
--   - Does NOT modify migrations 0001-0005 or the four 0006 draft files.
--   - Does NOT change event ordering, same-customer subscription replacement
--     authority, stale reconciliation, refund scoping, first-failure grace,
--     trial redemption, quotas, or Edge Function code.
--   - Does NOT grant Pro access from a checkout_customer_links row alone.
--   - Does NOT automatically pick a winner for conflicting historical records.
-- ============================================================================

-- Prerequisite check: abort cleanly if 0001-0005 or 0006 objects are missing.
DO $$
BEGIN
  IF pg_catalog.to_regclass('private.subscriptions') IS NULL
     OR pg_catalog.to_regclass('private.stripe_webhook_events') IS NULL
     OR pg_catalog.to_regclass('private.checkout_customer_links') IS NULL
     OR pg_catalog.to_regclass('private.checkout_attempts') IS NULL
     OR pg_catalog.to_regprocedure('private.validate_and_lock_checkout_customer(uuid, text, text)') IS NULL
     OR pg_catalog.to_regprocedure('private.persist_checkout_customer_link(uuid, text)') IS NULL THEN
    RAISE EXCEPTION
      'draft 0007 aborted safely: required objects from migrations 0001-0005 or draft 0006 are missing.';
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS private.subscription_ownership_links (
  stripe_subscription_id text PRIMARY KEY CHECK (
    pg_catalog.char_length(pg_catalog.btrim(stripe_subscription_id)) > 0
    AND stripe_subscription_id = pg_catalog.btrim(stripe_subscription_id)
  ),
  user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  account_id_snapshot uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_sub_ownership_link_account_snapshot CHECK (
    user_id IS NULL OR user_id = account_id_snapshot
  )
);

CREATE INDEX IF NOT EXISTS idx_subscription_ownership_links_account
  ON private.subscription_ownership_links (account_id_snapshot);

REVOKE ALL ON TABLE private.subscription_ownership_links FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE private.subscription_ownership_links TO service_role;

CREATE OR REPLACE FUNCTION private.guard_subscription_ownership_link_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.stripe_subscription_id IS DISTINCT FROM OLD.stripe_subscription_id
     OR NEW.account_id_snapshot IS DISTINCT FROM OLD.account_id_snapshot
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'subscription_ownership_link_immutable: subscription ownership links cannot be altered'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.user_id IS NULL AND NEW.user_id IS NOT NULL THEN
    RAISE EXCEPTION 'subscription_ownership_link_user_reassign: deleted account linkage cannot be reassigned'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.user_id IS NOT NULL AND NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'subscription_ownership_link_user_reassign: subscription ownership cannot be transferred'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_subscription_ownership_link_immutability()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_subscription_ownership_link_immutability
  ON private.subscription_ownership_links;
CREATE TRIGGER trg_guard_subscription_ownership_link_immutability
  BEFORE UPDATE ON private.subscription_ownership_links
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_subscription_ownership_link_immutability();

-- Immutable receipt identity ledger for new webhook deliveries (Package B).
-- FK ON DELETE CASCADE preserves existing 90-day TTL cleanup in run_ttl_cleanup().
CREATE TABLE IF NOT EXISTS private.stripe_webhook_event_identities (
  event_id text PRIMARY KEY
    REFERENCES private.stripe_webhook_events(event_id) ON DELETE CASCADE
    CHECK (
      pg_catalog.char_length(pg_catalog.btrim(event_id)) > 0
      AND event_id = pg_catalog.btrim(event_id)
    ),
  event_created bigint NOT NULL CHECK (event_created >= 0),
  stripe_customer_id text NULL CHECK (
    stripe_customer_id IS NULL
    OR (
      pg_catalog.char_length(pg_catalog.btrim(stripe_customer_id)) > 0
      AND stripe_customer_id = pg_catalog.btrim(stripe_customer_id)
    )
  ),
  stripe_subscription_id text NULL CHECK (
    stripe_subscription_id IS NULL
    OR (
      pg_catalog.char_length(pg_catalog.btrim(stripe_subscription_id)) > 0
      AND stripe_subscription_id = pg_catalog.btrim(stripe_subscription_id)
    )
  ),
  account_id_snapshot uuid NULL,
  recorded_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

REVOKE ALL ON TABLE private.stripe_webhook_event_identities FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE private.stripe_webhook_event_identities TO service_role;

CREATE OR REPLACE FUNCTION private.guard_webhook_event_identity_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'webhook_event_identity_immutable: recorded webhook event identity evidence cannot be altered'
    USING ERRCODE = 'check_violation';
END;
$$;

REVOKE ALL ON FUNCTION private.guard_webhook_event_identity_immutability()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_webhook_event_identity_immutability
  ON private.stripe_webhook_event_identities;
CREATE TRIGGER trg_guard_webhook_event_identity_immutability
  BEFORE UPDATE ON private.stripe_webhook_event_identities
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_webhook_event_identity_immutability();

-- Preserve unambiguous ownership evidence even for pre-0007 legacy accounts
-- whose private.subscriptions row is removed by auth.users ON DELETE CASCADE.
CREATE OR REPLACE FUNCTION private.preserve_subscription_ownership_on_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_still_live boolean;
  v_sub_id text;
  v_cus_id text;
BEGIN
  v_still_live := EXISTS (
    SELECT 1 FROM auth.users u WHERE u.id = OLD.user_id
  );

  v_sub_id := NULLIF(pg_catalog.btrim(COALESCE(OLD.stripe_subscription_id, '')), '');
  IF v_sub_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM private.subscriptions s
      WHERE s.stripe_subscription_id = v_sub_id
        AND s.user_id IS DISTINCT FROM OLD.user_id
    ) THEN
      INSERT INTO private.subscription_ownership_links (
        stripe_subscription_id, user_id, account_id_snapshot, created_at
      )
      VALUES (
        v_sub_id,
        CASE WHEN v_still_live THEN OLD.user_id ELSE NULL END,
        OLD.user_id,
        pg_catalog.clock_timestamp()
      )
      ON CONFLICT (stripe_subscription_id) DO NOTHING;
    END IF;
  END IF;

  v_cus_id := NULLIF(pg_catalog.btrim(COALESCE(OLD.stripe_customer_id, '')), '');
  IF v_cus_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM private.subscriptions s
      WHERE s.stripe_customer_id = v_cus_id
        AND s.user_id IS DISTINCT FROM OLD.user_id
    ) AND NOT EXISTS (
      SELECT 1
      FROM private.checkout_attempts a
      WHERE a.stripe_customer_id = v_cus_id
        AND a.account_id_snapshot IS DISTINCT FROM OLD.user_id
    ) THEN
      INSERT INTO private.checkout_customer_links (
        stripe_customer_id, user_id, account_id_snapshot, created_at
      )
      VALUES (
        v_cus_id,
        CASE WHEN v_still_live THEN OLD.user_id ELSE NULL END,
        OLD.user_id,
        pg_catalog.clock_timestamp()
      )
      ON CONFLICT (stripe_customer_id) DO NOTHING;
    END IF;
  END IF;

  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION private.preserve_subscription_ownership_on_delete()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_preserve_subscription_ownership_on_delete
  ON private.subscriptions;
CREATE TRIGGER trg_preserve_subscription_ownership_on_delete
  BEFORE DELETE ON private.subscriptions
  FOR EACH ROW
  EXECUTE FUNCTION private.preserve_subscription_ownership_on_delete();

-- Mirrors 0006's private.persist_checkout_customer_link for Stripe subscription IDs.
CREATE OR REPLACE FUNCTION private.persist_subscription_ownership_link(
  p_uid uuid,
  p_subscription_id text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link_account uuid;
BEGIN
  IF p_subscription_id IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO private.subscription_ownership_links (
    stripe_subscription_id, user_id, account_id_snapshot, created_at
  )
  VALUES (
    p_subscription_id, p_uid, p_uid, pg_catalog.clock_timestamp()
  )
  ON CONFLICT (stripe_subscription_id) DO NOTHING;

  SELECT l.account_id_snapshot INTO v_link_account
  FROM private.subscription_ownership_links l
  WHERE l.stripe_subscription_id = p_subscription_id;

  IF v_link_account IS DISTINCT FROM p_uid THEN
    RAISE EXCEPTION 'subscription_ownership_subscription_conflict: stripe_subscription_id owned by another account'
      USING ERRCODE = 'unique_violation';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.persist_subscription_ownership_link(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- Acquires canonical Locks 2..5 and performs ZERO-WRITE ownership validation.
-- Raises SQLSTATE errors on any ambiguity, mismatch, deleted owner, or conflict.
CREATE OR REPLACE FUNCTION private.validate_and_lock_subscription_write(
  p_uid uuid,
  p_stripe_customer_id text,
  p_stripe_subscription_id text,
  p_require_uid boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cus text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), '');
  v_sub text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_subscription_id, '')), '');
  v_stored_cus text := NULL;
  v_stored_sub text := NULL;
  v_has_sub_row boolean := FALSE;
  v_last_created bigint := 0;
  v_lock_id text;
  v_cus_owner_count integer := 0;
  v_cus_owner uuid := NULL;
  v_sub_owner_count integer := 0;
  v_sub_owner uuid := NULL;
  v_acct_cus_count integer := 0;
  v_acct_cus text := NULL;
  v_target_cus_count integer := 0;
  v_target_cus text := NULL;
  v_chk_res jsonb;
BEGIN
  IF p_require_uid AND p_uid IS NULL THEN
    RAISE EXCEPTION 'subscription_ownership_invalid_account: p_uid is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Level 2: Per-account lock (matches 0006).
  IF p_uid IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('checkout_attempt:' || p_uid::text, 0)
    );
  END IF;

  -- Level 3: Customer locks in deterministic ascending order (matches 0006).
  FOR v_lock_id IN
    SELECT DISTINCT cus_id
    FROM (
      SELECT v_cus AS cus_id WHERE v_cus IS NOT NULL
      UNION
      SELECT NULLIF(pg_catalog.btrim(COALESCE(s.stripe_customer_id, '')), '') AS cus_id
      FROM private.subscriptions s
      WHERE p_uid IS NOT NULL AND s.user_id = p_uid
      UNION
      SELECT l.stripe_customer_id AS cus_id
      FROM private.checkout_customer_links l
      WHERE p_uid IS NOT NULL AND l.account_id_snapshot = p_uid
      UNION
      SELECT a.stripe_customer_id AS cus_id
      FROM private.checkout_attempts a
      WHERE p_uid IS NOT NULL AND a.account_id_snapshot = p_uid AND a.stripe_customer_id IS NOT NULL
    ) all_cus
    WHERE cus_id IS NOT NULL
    ORDER BY cus_id ASC
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('checkout_customer:' || v_lock_id, 0)
    );
  END LOOP;

  -- Level 4: Subscription locks in deterministic ascending order.
  FOR v_lock_id IN
    SELECT DISTINCT sub_id
    FROM (
      SELECT v_sub AS sub_id WHERE v_sub IS NOT NULL
      UNION
      SELECT NULLIF(pg_catalog.btrim(COALESCE(s.stripe_subscription_id, '')), '') AS sub_id
      FROM private.subscriptions s
      WHERE p_uid IS NOT NULL AND s.user_id = p_uid
    ) all_sub
    WHERE sub_id IS NOT NULL
    ORDER BY sub_id ASC
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('stripe_subscription:' || v_lock_id, 0)
    );
  END LOOP;

  -- Level 5a: Lock parent auth.users row FOR KEY SHARE before child subscriptions
  -- row lock so lock order aligns with DELETE FROM auth.users ON DELETE CASCADE.
  IF p_uid IS NOT NULL THEN
    PERFORM 1 FROM auth.users u WHERE u.id = p_uid FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'subscription_ownership_deleted_account: account % does not exist', p_uid
        USING ERRCODE = 'foreign_key_violation';
    END IF;
  END IF;

  -- Level 5b: Subscription row lock for target account.
  IF p_uid IS NOT NULL THEN
    SELECT NULLIF(pg_catalog.btrim(COALESCE(s.stripe_customer_id, '')), ''),
           NULLIF(pg_catalog.btrim(COALESCE(s.stripe_subscription_id, '')), ''),
           s.last_event_created
    INTO v_stored_cus, v_stored_sub, v_last_created
    FROM private.subscriptions s
    WHERE s.user_id = p_uid
    FOR UPDATE;
    v_has_sub_row := FOUND;
  END IF;

  -- Step 1a: Check ambiguity on supplied or stored customer ID.
  IF v_cus IS NOT NULL THEN
    SELECT pg_catalog.count(DISTINCT owner_id), pg_catalog.min(owner_id::text)::uuid
    INTO v_cus_owner_count, v_cus_owner
    FROM (
      SELECT s.user_id AS owner_id
      FROM private.subscriptions s
      WHERE s.stripe_customer_id = v_cus
      UNION
      SELECT l.account_id_snapshot AS owner_id
      FROM private.checkout_customer_links l
      WHERE l.stripe_customer_id = v_cus
      UNION
      SELECT a.account_id_snapshot AS owner_id
      FROM private.checkout_attempts a
      WHERE a.stripe_customer_id = v_cus
    ) cus_owners;

    IF v_cus_owner_count > 1 THEN
      RAISE EXCEPTION 'subscription_ownership_ambiguous_customer: multiple accounts reference stripe_customer_id %', v_cus
        USING ERRCODE = 'unique_violation';
    END IF;
  END IF;

  IF p_uid IS NOT NULL AND v_stored_cus IS NOT NULL AND v_stored_cus IS DISTINCT FROM v_cus THEN
    PERFORM 1
    FROM (
      SELECT s.user_id AS owner_id FROM private.subscriptions s WHERE s.stripe_customer_id = v_stored_cus
      UNION
      SELECT l.account_id_snapshot AS owner_id FROM private.checkout_customer_links l WHERE l.stripe_customer_id = v_stored_cus
      UNION
      SELECT a.account_id_snapshot AS owner_id FROM private.checkout_attempts a WHERE a.stripe_customer_id = v_stored_cus
    ) stored_cus_owners
    HAVING pg_catalog.count(DISTINCT owner_id) > 1;
    IF FOUND THEN
      RAISE EXCEPTION 'subscription_ownership_ambiguous_customer: multiple accounts reference stored stripe_customer_id %', v_stored_cus
        USING ERRCODE = 'unique_violation';
    END IF;
  END IF;

  -- Step 1b: Check account does not already hold multiple distinct customer IDs.
  IF p_uid IS NOT NULL THEN
    SELECT pg_catalog.count(DISTINCT cus_id), pg_catalog.min(cus_id)
    INTO v_acct_cus_count, v_acct_cus
    FROM (
      SELECT v_stored_cus AS cus_id WHERE v_stored_cus IS NOT NULL
      UNION
      SELECT l.stripe_customer_id AS cus_id FROM private.checkout_customer_links l WHERE l.account_id_snapshot = p_uid
      UNION
      SELECT a.stripe_customer_id AS cus_id FROM private.checkout_attempts a WHERE a.account_id_snapshot = p_uid AND a.stripe_customer_id IS NOT NULL
    ) acct_customers;

    IF v_acct_cus_count > 1 THEN
      RAISE EXCEPTION 'subscription_ownership_ambiguous_customer: account % references multiple stripe_customer_ids', p_uid
        USING ERRCODE = 'unique_violation';
    END IF;
  END IF;

  -- Step 1c: Check ambiguity on supplied or stored subscription ID.
  IF v_sub IS NOT NULL THEN
    SELECT pg_catalog.count(DISTINCT owner_id), pg_catalog.min(owner_id::text)::uuid
    INTO v_sub_owner_count, v_sub_owner
    FROM (
      SELECT s.user_id AS owner_id
      FROM private.subscriptions s
      WHERE s.stripe_subscription_id = v_sub
      UNION
      SELECT l.account_id_snapshot AS owner_id
      FROM private.subscription_ownership_links l
      WHERE l.stripe_subscription_id = v_sub
    ) sub_owners;

    IF v_sub_owner_count > 1 THEN
      RAISE EXCEPTION 'subscription_ownership_ambiguous_subscription: multiple accounts reference stripe_subscription_id %', v_sub
        USING ERRCODE = 'unique_violation';
    END IF;
  END IF;

  IF p_uid IS NOT NULL AND v_stored_sub IS NOT NULL AND v_stored_sub IS DISTINCT FROM v_sub THEN
    PERFORM 1
    FROM (
      SELECT s.user_id AS owner_id FROM private.subscriptions s WHERE s.stripe_subscription_id = v_stored_sub
      UNION
      SELECT l.account_id_snapshot AS owner_id FROM private.subscription_ownership_links l WHERE l.stripe_subscription_id = v_stored_sub
    ) stored_sub_owners
    HAVING pg_catalog.count(DISTINCT owner_id) > 1;
    IF FOUND THEN
      RAISE EXCEPTION 'subscription_ownership_ambiguous_subscription: multiple accounts reference stored stripe_subscription_id %', v_stored_sub
        USING ERRCODE = 'unique_violation';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM (
        SELECT s.user_id AS owner_id FROM private.subscriptions s WHERE s.stripe_subscription_id = v_stored_sub
        UNION
        SELECT l.account_id_snapshot AS owner_id FROM private.subscription_ownership_links l WHERE l.stripe_subscription_id = v_stored_sub
      ) stored_sub_owners
      WHERE owner_id IS DISTINCT FROM p_uid
    ) THEN
      RAISE EXCEPTION 'subscription_ownership_subscription_conflict: stored stripe_subscription_id % owned by another account', v_stored_sub
        USING ERRCODE = 'unique_violation';
    END IF;
  END IF;

  -- Step 2: Cross-identifier mismatch when both IDs have known owners.
  IF v_cus_owner IS NOT NULL AND v_sub_owner IS NOT NULL AND v_cus_owner IS DISTINCT FROM v_sub_owner THEN
    RAISE EXCEPTION 'subscription_ownership_identifier_mismatch: customer and subscription belong to different accounts'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Step 3: Deleted-account checks (target p_uid, customer owner, subscription owner).
  IF p_uid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_uid) THEN
    RAISE EXCEPTION 'subscription_ownership_deleted_account: account % does not exist', p_uid
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_cus_owner IS NOT NULL AND NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = v_cus_owner) THEN
    RAISE EXCEPTION 'subscription_ownership_deleted_account: stripe_customer_id % belongs to a deleted account', v_cus
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF v_sub_owner IS NOT NULL AND NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = v_sub_owner) THEN
    RAISE EXCEPTION 'subscription_ownership_deleted_account: stripe_subscription_id % belongs to a deleted account', v_sub
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  -- Step 4: Target-account ownership & customer consistency.
  IF p_uid IS NOT NULL THEN
    IF v_cus_owner IS NOT NULL AND v_cus_owner IS DISTINCT FROM p_uid THEN
      RAISE EXCEPTION 'subscription_ownership_customer_conflict: stripe_customer_id % owned by another account', v_cus
        USING ERRCODE = 'unique_violation';
    END IF;

    IF v_acct_cus IS NOT NULL AND v_cus IS NOT NULL AND v_cus IS DISTINCT FROM v_acct_cus THEN
      RAISE EXCEPTION 'subscription_ownership_customer_mismatch: stripe_customer_id % does not match account customer %', v_cus, v_acct_cus
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_sub_owner IS NOT NULL AND v_sub_owner IS DISTINCT FROM p_uid THEN
      RAISE EXCEPTION 'subscription_ownership_subscription_conflict: stripe_subscription_id % owned by another account', v_sub
        USING ERRCODE = 'unique_violation';
    END IF;

    -- Reuse 0006's read-only validation helper under the already-held locks.
    v_chk_res := private.validate_and_lock_checkout_customer(p_uid, v_cus, NULL);
    IF v_chk_res->>'outcome' = 'customer_mismatch' THEN
      RAISE EXCEPTION 'subscription_ownership_customer_mismatch: 0006 customer validation rejected mismatch'
        USING ERRCODE = 'check_violation';
    ELSIF v_chk_res->>'outcome' = 'customer_ownership_conflict' THEN
      RAISE EXCEPTION 'subscription_ownership_customer_conflict: 0006 customer validation rejected conflict'
        USING ERRCODE = 'unique_violation';
    ELSIF v_chk_res->>'outcome' IS DISTINCT FROM 'ok' THEN
      RAISE EXCEPTION 'subscription_ownership_customer_conflict: unexpected 0006 outcome %', v_chk_res->>'outcome'
        USING ERRCODE = 'unique_violation';
    END IF;
  ELSE
    -- When p_uid IS NULL and v_sub_owner is known, reject an unseen mismatched customer ID.
    IF v_sub_owner IS NOT NULL AND v_cus IS NOT NULL THEN
      SELECT pg_catalog.count(DISTINCT cus_id), pg_catalog.min(cus_id)
      INTO v_target_cus_count, v_target_cus
      FROM (
        SELECT NULLIF(pg_catalog.btrim(COALESCE(s.stripe_customer_id, '')), '') AS cus_id
        FROM private.subscriptions s
        WHERE s.user_id = v_sub_owner
        UNION
        SELECT l.stripe_customer_id AS cus_id
        FROM private.checkout_customer_links l
        WHERE l.account_id_snapshot = v_sub_owner
        UNION
        SELECT a.stripe_customer_id AS cus_id
        FROM private.checkout_attempts a
        WHERE a.account_id_snapshot = v_sub_owner AND a.stripe_customer_id IS NOT NULL
      ) owner_cus
      WHERE cus_id IS NOT NULL;

      IF v_target_cus_count > 1 THEN
        RAISE EXCEPTION 'subscription_ownership_ambiguous_customer: owner % references multiple stripe_customer_ids', v_sub_owner
          USING ERRCODE = 'unique_violation';
      END IF;
      IF v_target_cus IS NOT NULL AND v_cus IS DISTINCT FROM v_target_cus THEN
        RAISE EXCEPTION 'subscription_ownership_customer_mismatch: stripe_customer_id % does not match subscription owner customer %', v_cus, v_target_cus
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'has_sub_row', v_has_sub_row,
    'last_event_created', COALESCE(v_last_created, 0),
    'stored_customer_id', v_stored_cus,
    'stored_subscription_id', v_stored_sub,
    'cus_owner', v_cus_owner,
    'sub_owner', v_sub_owner
  );
END;
$$;

REVOKE ALL ON FUNCTION private.validate_and_lock_subscription_write(uuid, text, text, boolean)
  FROM PUBLIC, anon, authenticated, service_role;

-- Internal atomic writer called ONLY after validate_and_lock_subscription_write succeeds.
CREATE OR REPLACE FUNCTION private.apply_validated_subscription_upsert(
  p_uid uuid,
  p_stripe_customer_id text,
  p_stripe_subscription_id text,
  p_status text,
  p_cancel_at_period_end boolean,
  p_period_start timestamptz,
  p_period_end timestamptz,
  p_effective_expires_at timestamptz,
  p_billing_root_hash text,
  p_last_event_created bigint,
  p_synced_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cus text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), '');
  v_sub text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_subscription_id, '')), '');
  v_stored_cus text := NULL;
  v_stored_sub text := NULL;
  v_lock_id text;
BEGIN
  SELECT NULLIF(pg_catalog.btrim(COALESCE(s.stripe_customer_id, '')), ''),
         NULLIF(pg_catalog.btrim(COALESCE(s.stripe_subscription_id, '')), '')
  INTO v_stored_cus, v_stored_sub
  FROM private.subscriptions s
  WHERE s.user_id = p_uid;

  -- Package A: Persist BOTH stored and supplied customer/subscription IDs in
  -- deterministic ASC order matching the held advisory locks so a first-write
  -- replacement of a legacy subscription never drops historical ownership.
  FOR v_lock_id IN
    SELECT DISTINCT cus_id
    FROM (
      SELECT v_stored_cus AS cus_id WHERE v_stored_cus IS NOT NULL
      UNION
      SELECT v_cus AS cus_id WHERE v_cus IS NOT NULL
    ) cus_to_persist
    ORDER BY cus_id ASC
  LOOP
    PERFORM private.persist_checkout_customer_link(p_uid, v_lock_id);
  END LOOP;

  FOR v_lock_id IN
    SELECT DISTINCT sub_id
    FROM (
      SELECT v_stored_sub AS sub_id WHERE v_stored_sub IS NOT NULL
      UNION
      SELECT v_sub AS sub_id WHERE v_sub IS NOT NULL
    ) sub_to_persist
    ORDER BY sub_id ASC
  LOOP
    PERFORM private.persist_subscription_ownership_link(p_uid, v_lock_id);
  END LOOP;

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
    v_cus,
    v_sub,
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

REVOKE ALL ON FUNCTION private.apply_validated_subscription_upsert(
  uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz
) FROM PUBLIC, anon, authenticated, service_role;

-- Public RPC 1: Unambiguous live-owner resolver (exact 0002 signature).
CREATE OR REPLACE FUNCTION public.service_resolve_user_by_stripe(
  p_stripe_customer_id text DEFAULT NULL,
  p_stripe_subscription_id text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cus text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), '');
  v_sub text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_subscription_id, '')), '');
  v_cus_count integer := 0;
  v_cus_owner uuid := NULL;
  v_sub_count integer := 0;
  v_sub_owner uuid := NULL;
  v_owner uuid := NULL;
  v_owner_cus_count integer := 0;
  v_owner_cus text := NULL;
BEGIN
  IF v_cus IS NULL AND v_sub IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_cus IS NOT NULL THEN
    SELECT pg_catalog.count(DISTINCT owner_id), pg_catalog.min(owner_id::text)::uuid
    INTO v_cus_count, v_cus_owner
    FROM (
      SELECT s.user_id AS owner_id FROM private.subscriptions s WHERE s.stripe_customer_id = v_cus
      UNION
      SELECT l.account_id_snapshot AS owner_id FROM private.checkout_customer_links l WHERE l.stripe_customer_id = v_cus
      UNION
      SELECT a.account_id_snapshot AS owner_id FROM private.checkout_attempts a WHERE a.stripe_customer_id = v_cus
    ) cus_owners;

    IF v_cus_count > 1 THEN
      RAISE EXCEPTION 'subscription_ownership_ambiguous_customer: multiple accounts reference stripe_customer_id %', v_cus
        USING ERRCODE = 'unique_violation';
    END IF;
  END IF;

  IF v_sub IS NOT NULL THEN
    SELECT pg_catalog.count(DISTINCT owner_id), pg_catalog.min(owner_id::text)::uuid
    INTO v_sub_count, v_sub_owner
    FROM (
      SELECT s.user_id AS owner_id FROM private.subscriptions s WHERE s.stripe_subscription_id = v_sub
      UNION
      SELECT l.account_id_snapshot AS owner_id FROM private.subscription_ownership_links l WHERE l.stripe_subscription_id = v_sub
    ) sub_owners;

    IF v_sub_count > 1 THEN
      RAISE EXCEPTION 'subscription_ownership_ambiguous_subscription: multiple accounts reference stripe_subscription_id %', v_sub
        USING ERRCODE = 'unique_violation';
    END IF;
  END IF;

  IF v_cus_owner IS NOT NULL AND v_sub_owner IS NOT NULL AND v_cus_owner IS DISTINCT FROM v_sub_owner THEN
    RAISE EXCEPTION 'subscription_ownership_identifier_mismatch: customer and subscription belong to different accounts'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Unseen customer paired with a known subscription whose owner already binds another customer.
  IF v_cus IS NOT NULL AND v_cus_owner IS NULL AND v_sub_owner IS NOT NULL THEN
    SELECT pg_catalog.count(DISTINCT cus_id), pg_catalog.min(cus_id)
    INTO v_owner_cus_count, v_owner_cus
    FROM (
      SELECT NULLIF(pg_catalog.btrim(COALESCE(s.stripe_customer_id, '')), '') AS cus_id
      FROM private.subscriptions s
      WHERE s.user_id = v_sub_owner
      UNION
      SELECT l.stripe_customer_id AS cus_id
      FROM private.checkout_customer_links l
      WHERE l.account_id_snapshot = v_sub_owner
      UNION
      SELECT a.stripe_customer_id AS cus_id
      FROM private.checkout_attempts a
      WHERE a.account_id_snapshot = v_sub_owner AND a.stripe_customer_id IS NOT NULL
    ) owner_customers
    WHERE cus_id IS NOT NULL;

    IF v_owner_cus_count > 1 THEN
      RAISE EXCEPTION 'subscription_ownership_ambiguous_customer: owner % references multiple stripe_customer_ids', v_sub_owner
        USING ERRCODE = 'unique_violation';
    END IF;
    IF v_owner_cus IS NOT NULL AND v_cus IS DISTINCT FROM v_owner_cus THEN
      RAISE EXCEPTION 'subscription_ownership_customer_mismatch: stripe_customer_id % does not match subscription owner customer %', v_cus, v_owner_cus
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  v_owner := COALESCE(v_cus_owner, v_sub_owner);
  IF v_owner IS NULL THEN
    RETURN NULL;
  END IF;

  -- Return NULL when the sole unambiguous owner has been deleted from auth.users.
  IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = v_owner) THEN
    RETURN NULL;
  END IF;

  RETURN v_owner;
END;
$$;

-- Public RPC 2: Validated atomic subscription upsert (exact 0002 signature).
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
  IF p_uid IS NULL THEN
    RAISE EXCEPTION 'subscription_ownership_invalid_account: p_uid is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('active', 'in_grace_period', 'expired') THEN
    RAISE EXCEPTION 'subscription_ownership_invalid_status: invalid status %', p_status
      USING ERRCODE = 'check_violation';
  END IF;

  PERFORM private.validate_and_lock_subscription_write(
    p_uid, p_stripe_customer_id, p_stripe_subscription_id, TRUE
  );

  PERFORM private.apply_validated_subscription_upsert(
    p_uid,
    p_stripe_customer_id,
    p_stripe_subscription_id,
    p_status,
    p_cancel_at_period_end,
    p_period_start,
    p_period_end,
    p_effective_expires_at,
    p_billing_root_hash,
    p_last_event_created,
    p_synced_at
  );
END;
$$;

-- Public RPC 3: Validated atomic Stripe webhook applicator (exact 0002 signature).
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
  v_event_id text := NULLIF(pg_catalog.btrim(COALESCE(p_event_id, '')), '');
  v_event_type text := NULLIF(pg_catalog.btrim(COALESCE(p_event_type, '')), '');
  v_cus text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), '');
  v_sub text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_subscription_id, '')), '');
  v_existing_event private.stripe_webhook_events%ROWTYPE;
  v_identity private.stripe_webhook_event_identities%ROWTYPE;
  v_has_identity boolean := FALSE;
  v_val jsonb;
  v_has_sub_row boolean;
  v_last_created bigint;
  v_cus_owner uuid;
  v_sub_owner uuid;
  v_receipt_account uuid;
  v_dup_cus_count integer := 0;
  v_dup_cus_owner uuid := NULL;
  v_dup_sub_count integer := 0;
  v_dup_sub_owner uuid := NULL;
  v_dup_acct_cus_count integer := 0;
  v_dup_acct_cus text := NULL;
BEGIN
  IF v_event_id IS NULL THEN
    RAISE EXCEPTION 'subscription_webhook_invalid_event: p_event_id is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF v_event_type IS NULL THEN
    RAISE EXCEPTION 'subscription_webhook_invalid_event: p_event_type is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_event_created IS NULL OR p_event_created < 0 THEN
    RAISE EXCEPTION 'subscription_webhook_invalid_event: p_event_created must be non-negative'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_status IS NOT NULL AND p_status NOT IN ('active', 'in_grace_period', 'expired') THEN
    RAISE EXCEPTION 'subscription_ownership_invalid_status: invalid status %', p_status
      USING ERRCODE = 'check_violation';
  END IF;

  -- Level 1: Serialize deliveries of the same Stripe event ID.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('stripe_webhook_event:' || v_event_id, 0)
  );

  SELECT * INTO v_existing_event
  FROM private.stripe_webhook_events e
  WHERE e.event_id = v_event_id;

  IF FOUND THEN
    IF v_existing_event.event_type IS DISTINCT FROM v_event_type
       OR v_existing_event.stripe_subscription_id IS DISTINCT FROM v_sub THEN
      RAISE EXCEPTION 'subscription_webhook_event_conflict: event % redelivered with conflicting metadata', v_event_id
        USING ERRCODE = 'check_violation';
    END IF;

    -- Package B: Compare replay against immutable receipt identity evidence when present.
    -- Legacy pre-0007 receipts (NOT FOUND) are validated against current ownership only
    -- without inventing original ownership evidence.
    SELECT * INTO v_identity
    FROM private.stripe_webhook_event_identities i
    WHERE i.event_id = v_event_id;
    v_has_identity := FOUND;

    IF v_has_identity THEN
      IF v_identity.event_created IS DISTINCT FROM p_event_created
         OR v_identity.stripe_customer_id IS DISTINCT FROM v_cus
         OR v_identity.stripe_subscription_id IS DISTINCT FROM v_sub THEN
        RAISE EXCEPTION 'subscription_webhook_event_conflict: event % redelivered with conflicting immutable identity', v_event_id
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    -- Validate ownership consistency on duplicate redelivery without blocking
    -- matching redeliveries for accounts that were legitimately deleted later.
    IF v_cus IS NOT NULL THEN
      SELECT pg_catalog.count(DISTINCT owner_id), pg_catalog.min(owner_id::text)::uuid
      INTO v_dup_cus_count, v_dup_cus_owner
      FROM (
        SELECT s.user_id AS owner_id FROM private.subscriptions s WHERE s.stripe_customer_id = v_cus
        UNION
        SELECT l.account_id_snapshot AS owner_id FROM private.checkout_customer_links l WHERE l.stripe_customer_id = v_cus
        UNION
        SELECT a.account_id_snapshot AS owner_id FROM private.checkout_attempts a WHERE a.stripe_customer_id = v_cus
      ) c_own;
      IF v_dup_cus_count > 1 THEN
        RAISE EXCEPTION 'subscription_ownership_ambiguous_customer: multiple accounts reference stripe_customer_id %', v_cus
          USING ERRCODE = 'unique_violation';
      END IF;
    END IF;

    IF v_sub IS NOT NULL THEN
      SELECT pg_catalog.count(DISTINCT owner_id), pg_catalog.min(owner_id::text)::uuid
      INTO v_dup_sub_count, v_dup_sub_owner
      FROM (
        SELECT s.user_id AS owner_id FROM private.subscriptions s WHERE s.stripe_subscription_id = v_sub
        UNION
        SELECT l.account_id_snapshot AS owner_id FROM private.subscription_ownership_links l WHERE l.stripe_subscription_id = v_sub
      ) s_own;
      IF v_dup_sub_count > 1 THEN
        RAISE EXCEPTION 'subscription_ownership_ambiguous_subscription: multiple accounts reference stripe_subscription_id %', v_sub
          USING ERRCODE = 'unique_violation';
      END IF;
    END IF;

    IF v_dup_cus_owner IS NOT NULL AND v_dup_sub_owner IS NOT NULL AND v_dup_cus_owner IS DISTINCT FROM v_dup_sub_owner THEN
      RAISE EXCEPTION 'subscription_ownership_identifier_mismatch: duplicate delivery customer and subscription owners differ'
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_has_identity THEN
      IF v_identity.account_id_snapshot IS NOT NULL THEN
        IF p_uid IS NOT NULL AND p_uid IS DISTINCT FROM v_identity.account_id_snapshot THEN
          IF v_cus IS NOT NULL THEN
            RAISE EXCEPTION 'subscription_ownership_customer_conflict: duplicate delivery account differs from recorded receipt owner'
              USING ERRCODE = 'unique_violation';
          END IF;
          RAISE EXCEPTION 'subscription_ownership_subscription_conflict: duplicate delivery account differs from recorded receipt owner'
            USING ERRCODE = 'unique_violation';
        END IF;
      ELSIF p_uid IS NOT NULL THEN
        IF v_dup_cus_owner IS DISTINCT FROM p_uid AND v_dup_sub_owner IS DISTINCT FROM p_uid THEN
          RAISE EXCEPTION 'subscription_webhook_event_conflict: ignored event % redelivered with unassociated account %', v_event_id, p_uid
            USING ERRCODE = 'check_violation';
        END IF;
      END IF;
    END IF;

    IF p_uid IS NOT NULL THEN
      IF v_dup_cus_owner IS NOT NULL AND v_dup_cus_owner IS DISTINCT FROM p_uid THEN
        RAISE EXCEPTION 'subscription_ownership_customer_conflict: duplicate delivery stripe_customer_id owned by another account'
          USING ERRCODE = 'unique_violation';
      END IF;
      IF v_dup_sub_owner IS NOT NULL AND v_dup_sub_owner IS DISTINCT FROM p_uid THEN
        RAISE EXCEPTION 'subscription_ownership_subscription_conflict: duplicate delivery stripe_subscription_id owned by another account'
          USING ERRCODE = 'unique_violation';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_uid)
         AND v_dup_cus_owner IS DISTINCT FROM p_uid
         AND v_dup_sub_owner IS DISTINCT FROM p_uid THEN
        RAISE EXCEPTION 'subscription_ownership_deleted_account: duplicate delivery references unknown account %', p_uid
          USING ERRCODE = 'foreign_key_violation';
      END IF;
      IF v_cus IS NOT NULL THEN
        SELECT pg_catalog.count(DISTINCT cus_id), pg_catalog.min(cus_id)
        INTO v_dup_acct_cus_count, v_dup_acct_cus
        FROM (
          SELECT NULLIF(pg_catalog.btrim(COALESCE(s.stripe_customer_id, '')), '') AS cus_id
          FROM private.subscriptions s WHERE s.user_id = p_uid
          UNION
          SELECT l.stripe_customer_id AS cus_id
          FROM private.checkout_customer_links l WHERE l.account_id_snapshot = p_uid
          UNION
          SELECT a.stripe_customer_id AS cus_id
          FROM private.checkout_attempts a WHERE a.account_id_snapshot = p_uid AND a.stripe_customer_id IS NOT NULL
        ) a_cus
        WHERE cus_id IS NOT NULL;
        IF v_dup_acct_cus_count > 1 THEN
          RAISE EXCEPTION 'subscription_ownership_ambiguous_customer: account % references multiple stripe_customer_ids', p_uid
            USING ERRCODE = 'unique_violation';
        END IF;
        IF v_dup_acct_cus IS NOT NULL AND v_cus IS DISTINCT FROM v_dup_acct_cus THEN
          RAISE EXCEPTION 'subscription_ownership_customer_mismatch: duplicate delivery customer mismatch for account %', p_uid
            USING ERRCODE = 'check_violation';
        END IF;
      END IF;
    END IF;

    RETURN pg_catalog.jsonb_build_object('applied', false, 'reason', 'duplicate_event');
  END IF;

  -- New event: acquire Levels 2..5 and validate ALL ownership BEFORE inserting the event row.
  v_val := private.validate_and_lock_subscription_write(p_uid, v_cus, v_sub, FALSE);
  v_has_sub_row := COALESCE((v_val->>'has_sub_row')::boolean, FALSE);
  v_last_created := COALESCE((v_val->>'last_event_created')::bigint, 0);
  v_cus_owner := NULLIF(v_val->>'cus_owner', '')::uuid;
  v_sub_owner := NULLIF(v_val->>'sub_owner', '')::uuid;
  v_receipt_account := COALESCE(p_uid, v_cus_owner, v_sub_owner);

  -- Prevent an actionable event referencing a known live owner from being consumed as ignored.
  IF p_uid IS NULL AND p_status IS NOT NULL AND (v_cus_owner IS NOT NULL OR v_sub_owner IS NOT NULL) THEN
    RAISE EXCEPTION 'subscription_ownership_unresolved_owner: event references a live account but p_uid is NULL'
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_uid IS NULL OR p_status IS NULL THEN
    INSERT INTO private.stripe_webhook_events (event_id, event_type, stripe_subscription_id, status_after)
    VALUES (v_event_id, v_event_type, v_sub, p_status);
    INSERT INTO private.stripe_webhook_event_identities (
      event_id, event_created, stripe_customer_id, stripe_subscription_id, account_id_snapshot
    )
    VALUES (v_event_id, p_event_created, v_cus, v_sub, v_receipt_account);
    RETURN pg_catalog.jsonb_build_object('applied', false, 'reason', 'ignored');
  END IF;

  IF v_has_sub_row AND p_event_created < v_last_created THEN
    INSERT INTO private.stripe_webhook_events (event_id, event_type, stripe_subscription_id, status_after)
    VALUES (v_event_id, v_event_type, v_sub, p_status);
    INSERT INTO private.stripe_webhook_event_identities (
      event_id, event_created, stripe_customer_id, stripe_subscription_id, account_id_snapshot
    )
    VALUES (v_event_id, p_event_created, v_cus, v_sub, v_receipt_account);
    RETURN pg_catalog.jsonb_build_object('applied', false, 'reason', 'stale_event');
  END IF;

  INSERT INTO private.stripe_webhook_events (event_id, event_type, stripe_subscription_id, status_after)
  VALUES (v_event_id, v_event_type, v_sub, p_status);
  INSERT INTO private.stripe_webhook_event_identities (
    event_id, event_created, stripe_customer_id, stripe_subscription_id, account_id_snapshot
  )
  VALUES (v_event_id, p_event_created, v_cus, v_sub, v_receipt_account);

  PERFORM private.apply_validated_subscription_upsert(
    p_uid,
    v_cus,
    v_sub,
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

DO $$
DECLARE
  v_fn text;
  v_service_fns text[] := ARRAY[
    'public.service_resolve_user_by_stripe(text, text)',
    'public.service_upsert_subscription(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz)',
    'public.service_apply_stripe_webhook(text, text, bigint, uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text)'
  ];
BEGIN
  FOREACH v_fn IN ARRAY v_service_fns LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || v_fn || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || v_fn || ' TO service_role';
  END LOOP;
END;
$$;
