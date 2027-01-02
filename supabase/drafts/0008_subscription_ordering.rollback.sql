-- ============================================================================
-- DRAFT ROLLBACK SCRIPT â€” DO NOT EXECUTE AGAINST PRODUCTION OR SHARED DBs.
-- Block12 B12-TRIAL-02C-2B: Reversible, non-destructive rollback for
-- supabase/drafts/0008_subscription_ordering.sql (UNEXECUTED â€” STATIC DRAFT)
--
-- IMPORTANT: This script owns its own BEGIN; ... COMMIT; transaction.
-- Invoke with: psql -X -v ON_ERROR_STOP=1 (NO --single-transaction wrapper).
--
-- Restores:
--   - Exact 0002 public.service_get_subscription(uuid)
--   - Exact 0007 public.service_upsert_subscription(...)
--   - Exact 0007 public.service_apply_stripe_webhook(...)
--   - Exact service_role-only grants
-- Drops:
--   - public.service_reconcile_subscription(...)
--   - private.apply_ordered_subscription_write(...)
-- Preserves non-destructively:
--   - private.subscription_lifecycle_state (dropped ONLY if 0 rows)
--   - Additive ordering columns on private.subscriptions (dropped ONLY if
--     zero rows hold non-default ordering/reconciliation state)
-- ============================================================================

BEGIN;

-- 1. Drop 0008-only RPC and internal helper.
DROP FUNCTION IF EXISTS public.service_reconcile_subscription(
  uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, bigint, boolean, text, timestamptz
);

DROP FUNCTION IF EXISTS private.apply_ordered_subscription_write(
  uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz, text, text, boolean, boolean, boolean, text, jsonb
);

-- 2. Restore exact 0002 public.service_get_subscription(uuid).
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

-- 3. Restore exact 0007 public.service_upsert_subscription(...).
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

-- 4. Restore exact 0007 public.service_apply_stripe_webhook(...).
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

-- 5. Restore service_role-only grants on public RPCs.
DO $$
DECLARE
  v_fn text;
  v_service_fns text[] := ARRAY[
    'public.service_get_subscription(uuid)',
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

-- 6. Non-destructive preservation of private.subscription_lifecycle_state.
DO $$
DECLARE
  v_cnt bigint := 0;
BEGIN
  IF pg_catalog.to_regclass('private.subscription_lifecycle_state') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE private.subscription_lifecycle_state IN ACCESS EXCLUSIVE MODE';
    SELECT pg_catalog.count(*) INTO v_cnt FROM private.subscription_lifecycle_state;
    IF v_cnt = 0 THEN
      DROP TRIGGER IF EXISTS trg_guard_subscription_lifecycle_immutability ON private.subscription_lifecycle_state;
      DROP TABLE private.subscription_lifecycle_state;
      DROP FUNCTION IF EXISTS private.guard_subscription_lifecycle_immutability();
    ELSE
      RAISE NOTICE 'rollback 0008: private.subscription_lifecycle_state (% row(s)) preserved intact with immutability trigger.', v_cnt;
    END IF;
  END IF;
END;
$$;

-- 7. Safe serialized handling of ALL SIX additive columns on private.subscriptions.
-- R2 Package C: Drop additive columns ONLY when private.subscriptions is completely empty
-- (0 rows). Any populated database — including a customer-only row with default
-- state_revision = 1 and all other additive fields default — preserves state_revision
-- so reapplication ALWAYS detects v_was_reapply = TRUE and invalidates pre-rollback tokens.
DO $$
DECLARE
  v_sub_rows bigint := 0;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'private' AND c.relname = 'subscriptions'
      AND a.attname = 'state_revision' AND NOT a.attisdropped
  ) THEN
    EXECUTE 'LOCK TABLE private.subscriptions IN ACCESS EXCLUSIVE MODE';
    SELECT pg_catalog.count(*) INTO v_sub_rows FROM private.subscriptions;
    IF v_sub_rows = 0 THEN
      ALTER TABLE private.subscriptions DROP CONSTRAINT IF EXISTS subscriptions_state_revision_positive_chk;
      ALTER TABLE private.subscriptions
        DROP COLUMN IF EXISTS state_revision,
        DROP COLUMN IF EXISTS current_subscription_bound_at,
        DROP COLUMN IF EXISTS last_applied_event_id,
        DROP COLUMN IF EXISTS last_applied_event_type,
        DROP COLUMN IF EXISTS needs_reconciliation,
        DROP COLUMN IF EXISTS reconciliation_reason,
        DROP COLUMN IF EXISTS last_event_payload_snapshot;
    ELSE
      RAISE NOTICE 'rollback 0008: additive ordering columns on private.subscriptions preserved (% row(s) present; ensures revision continuity across reapplication).', v_sub_rows;
    END IF;
  END IF;
END;
$$;

COMMIT;
