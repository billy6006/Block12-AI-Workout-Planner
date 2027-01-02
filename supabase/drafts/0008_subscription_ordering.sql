-- ============================================================================
-- DRAFT CANDIDATE — DO NOT EXECUTE OR MOVE TO supabase/migrations/.
-- Block12 B12-TRIAL-02C-2B-R5: Subscription Event Ordering & Reconciliation (0008)
--
-- Prerequisites (later, in an approved disposable PostgreSQL 15+ DB only):
--   - Migrations 0001-0005 applied unchanged.
--   - supabase/drafts/0006_checkout_attempts.sql applied unchanged.
--   - supabase/drafts/0007_subscription_ownership.sql applied unchanged.
--
-- Core guarantees (R1):
--   1. Finding 1 — Stale provider evidence rejected even when expected_revision
--      matches current state_revision (40001 subscription_ordering_stale_evidence).
--      Negative watermarks rejected (22023). NULL watermark allowed ONLY for
--      fresh provider API reads without an event timestamp.
--   2. Finding 2 — Legacy service_upsert_subscription allows ONLY initial
--      customer bootstrap (preserving explicit NULL synced_at) or genuine
--      idempotent no-ops. Material changes to existing managed rows (including
--      watermark=0 reconciled rows or pending ambiguity) raise 40001.
--   3. Finding 3 — Expired-account webhook auto-replacement shortcut removed.
--      ALL replacements require explicit p_allow_subscription_replacement = TRUE
--      via service_reconcile_subscription with complete new-subscription data
--      (zero predecessor date/expiry/billing_root_hash bleed).
--   4. Finding 4 (R3) — Strict symmetric same-second ambiguity (no NULL wildcard):
--      BOTH arrival orders yield status = 'expired', OR'd cancel_at_period_end,
--      synced_at = NULL, needs_reconciliation = TRUE, and state_revision bumped.
--      Active/grace recovery requires complete account-bound evidence regardless
--      of prior stored subscription ID.
--   5. Finding 5 — Partial unique index enforces at most one 'current' lifecycle
--      row per live account. Reapplication detects prior state_revision column,
--      locks tables, fails closed on inconsistent superseded-is-live state,
--      reconciles 0007 A->B transitions, and bumps state_revision to invalidate
--      pre-rollback tokens.
--   6. Exact 0002/0007 signatures & lock hierarchy preserved.
-- ============================================================================

-- 0. Detect reapplication BEFORE adding additive columns, and serialize writers.
LOCK TABLE private.subscriptions IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  v_was_reapply boolean := FALSE;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'private'
      AND c.relname = 'subscriptions'
      AND a.attname = 'state_revision'
      AND NOT a.attisdropped
  ) INTO v_was_reapply;

  IF v_was_reapply THEN
    PERFORM pg_catalog.set_config('block12.ordering_reapply', 'true', TRUE);
  ELSE
    PERFORM pg_catalog.set_config('block12.ordering_reapply', 'false', TRUE);
  END IF;
END;
$$;

-- 1. Additive ordering & reconciliation columns on private.subscriptions.
ALTER TABLE private.subscriptions
  ADD COLUMN IF NOT EXISTS state_revision bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS current_subscription_bound_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_applied_event_id text,
  ADD COLUMN IF NOT EXISTS last_applied_event_type text,
  ADD COLUMN IF NOT EXISTS needs_reconciliation boolean NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS reconciliation_reason text,
  ADD COLUMN IF NOT EXISTS last_event_payload_snapshot jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'private'
      AND t.relname = 'subscriptions'
      AND c.conname = 'subscriptions_state_revision_positive_chk'
  ) THEN
    ALTER TABLE private.subscriptions
      ADD CONSTRAINT subscriptions_state_revision_positive_chk
      CHECK (state_revision >= 1);
  END IF;
END;
$$;

-- 2. Immutable-lineage lifecycle ledger separating current vs superseded subs.
CREATE TABLE IF NOT EXISTS private.subscription_lifecycle_state (
  stripe_subscription_id text PRIMARY KEY,
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  account_id_snapshot uuid NOT NULL,
  lifecycle_status text NOT NULL CHECK (lifecycle_status IN ('current', 'superseded')),
  superseded_by_subscription_id text,
  bound_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  superseded_at timestamptz,
  CONSTRAINT subscription_lifecycle_superseded_fields_chk CHECK (
    (lifecycle_status = 'current' AND superseded_by_subscription_id IS NULL AND superseded_at IS NULL)
    OR (lifecycle_status = 'superseded' AND superseded_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_subscription_lifecycle_account
  ON private.subscription_lifecycle_state (account_id_snapshot, lifecycle_status);

-- Enforce at most ONE 'current' lifecycle row per live account.
CREATE UNIQUE INDEX IF NOT EXISTS uq_subscription_lifecycle_one_current_per_account
  ON private.subscription_lifecycle_state (account_id_snapshot)
  WHERE lifecycle_status = 'current' AND user_id IS NOT NULL;

REVOKE ALL ON TABLE private.subscription_lifecycle_state FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE private.subscription_lifecycle_state TO service_role;

CREATE OR REPLACE FUNCTION private.guard_subscription_lifecycle_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.stripe_subscription_id IS DISTINCT FROM OLD.stripe_subscription_id
     OR NEW.account_id_snapshot IS DISTINCT FROM OLD.account_id_snapshot
     OR NEW.bound_at IS DISTINCT FROM OLD.bound_at THEN
    RAISE EXCEPTION 'subscription_lifecycle_immutable: identity fields cannot be modified'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.user_id IS NULL AND NEW.user_id IS NOT NULL THEN
    RAISE EXCEPTION 'subscription_lifecycle_immutable: deleted account reference cannot be reassigned'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.user_id IS NOT NULL AND NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'subscription_lifecycle_immutable: account ownership cannot be transferred'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.lifecycle_status = 'superseded' AND NEW.lifecycle_status IS DISTINCT FROM 'superseded' THEN
    RAISE EXCEPTION 'subscription_lifecycle_immutable: superseded subscription cannot revert to current'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.superseded_by_subscription_id IS NOT NULL
     AND NEW.superseded_by_subscription_id IS DISTINCT FROM OLD.superseded_by_subscription_id THEN
    RAISE EXCEPTION 'subscription_lifecycle_immutable: superseded_by_subscription_id cannot be modified'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.superseded_at IS NOT NULL
     AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at THEN
    RAISE EXCEPTION 'subscription_lifecycle_immutable: superseded_at cannot be modified'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_subscription_lifecycle_immutability()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_subscription_lifecycle_immutability ON private.subscription_lifecycle_state;
CREATE TRIGGER trg_guard_subscription_lifecycle_immutability
  BEFORE UPDATE ON private.subscription_lifecycle_state
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_subscription_lifecycle_immutability();

-- Finding 5: Serialized backfill & reapplication reconciliation.
LOCK TABLE private.subscription_lifecycle_state IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  v_conflict_sub text;
  v_conflict_uid uuid;
BEGIN
  -- Fail closed if an intervening 0007 write returned a live account to a superseded ID.
  SELECT NULLIF(pg_catalog.btrim(s.stripe_subscription_id), ''), s.user_id
  INTO v_conflict_sub, v_conflict_uid
  FROM private.subscriptions s
  JOIN private.subscription_lifecycle_state x
    ON x.stripe_subscription_id = NULLIF(pg_catalog.btrim(s.stripe_subscription_id), '')
  WHERE x.lifecycle_status = 'superseded'
  LIMIT 1;

  IF v_conflict_sub IS NOT NULL THEN
    RAISE EXCEPTION 'subscription_ordering_reapply_inconsistent_lifecycle: live account % references previously superseded subscription %', v_conflict_uid, v_conflict_sub
      USING ERRCODE = 'check_violation';
  END IF;

  -- Package C (R2/R4): If an intervening 0007 write moved a live account from A -> B,
  -- reset A's binding timestamp, last-applied event evidence, and unmerged payload snapshot
  -- BEFORE transitioning A -> 'superseded' so A's metadata is never exposed as evidence for B.
  UPDATE private.subscriptions s
  SET current_subscription_bound_at = pg_catalog.now(),
      last_applied_event_id = NULL,
      last_applied_event_type = NULL,
      last_event_payload_snapshot = NULL
  FROM private.subscription_lifecycle_state x
  WHERE x.account_id_snapshot = s.user_id
    AND x.lifecycle_status = 'current'
    AND NULLIF(pg_catalog.btrim(COALESCE(s.stripe_subscription_id, '')), '') IS NOT NULL
    AND x.stripe_subscription_id IS DISTINCT FROM NULLIF(pg_catalog.btrim(s.stripe_subscription_id), '');

  -- If an intervening 0007 write moved a live account from A -> B, mark old current A superseded BEFORE inserting B.
  UPDATE private.subscription_lifecycle_state x
  SET lifecycle_status = 'superseded',
      superseded_by_subscription_id = NULLIF(pg_catalog.btrim(s.stripe_subscription_id), ''),
      superseded_at = pg_catalog.now()
  FROM private.subscriptions s
  WHERE x.account_id_snapshot = s.user_id
    AND x.lifecycle_status = 'current'
    AND NULLIF(pg_catalog.btrim(COALESCE(s.stripe_subscription_id, '')), '') IS NOT NULL
    AND x.stripe_subscription_id IS DISTINCT FROM NULLIF(pg_catalog.btrim(s.stripe_subscription_id), '');

  -- Ensure every live subscription has a matching 'current' row.
  INSERT INTO private.subscription_lifecycle_state (
    stripe_subscription_id, user_id, account_id_snapshot, lifecycle_status, bound_at
  )
  SELECT
    NULLIF(pg_catalog.btrim(s.stripe_subscription_id), ''),
    s.user_id,
    s.user_id,
    'current',
    COALESCE(s.synced_at, pg_catalog.now())
  FROM private.subscriptions s
  WHERE NULLIF(pg_catalog.btrim(COALESCE(s.stripe_subscription_id, '')), '') IS NOT NULL
  ON CONFLICT (stripe_subscription_id) DO NOTHING;

  -- Backfill any non-current historical ownership links as 'superseded'.
  INSERT INTO private.subscription_lifecycle_state (
    stripe_subscription_id,
    user_id,
    account_id_snapshot,
    lifecycle_status,
    superseded_by_subscription_id,
    bound_at,
    superseded_at
  )
  SELECT
    l.stripe_subscription_id,
    l.user_id,
    l.account_id_snapshot,
    'superseded',
    NULLIF(pg_catalog.btrim(COALESCE(s.stripe_subscription_id, '')), ''),
    l.created_at,
    pg_catalog.now()
  FROM private.subscription_ownership_links l
  LEFT JOIN private.subscriptions s
    ON s.user_id = l.account_id_snapshot
   AND NULLIF(pg_catalog.btrim(COALESCE(s.stripe_subscription_id, '')), '') IS DISTINCT FROM l.stripe_subscription_id
  WHERE NOT EXISTS (
    SELECT 1
    FROM private.subscription_lifecycle_state x
    WHERE x.stripe_subscription_id = l.stripe_subscription_id
  )
  ON CONFLICT (stripe_subscription_id) DO NOTHING;

  UPDATE private.subscriptions
  SET current_subscription_bound_at = COALESCE(current_subscription_bound_at, synced_at, pg_catalog.now())
  WHERE NULLIF(pg_catalog.btrim(COALESCE(stripe_subscription_id, '')), '') IS NOT NULL
    AND current_subscription_bound_at IS NULL;

  -- On reapplication after rollback, reassert fail-closed protection on any unresolved
  -- rows (in case restored 0007 re-activated a disputed account), invalidate pre-rollback
  -- revision tokens, and clear unverifiable snapshots/event metadata on ALL rows
  -- (including unchanged subscription IDs and equal event timestamps).
  IF pg_catalog.current_setting('block12.ordering_reapply', TRUE) = 'true' THEN
    UPDATE private.subscriptions
    SET status = 'expired',
        synced_at = NULL,
        reconciliation_reason = COALESCE(reconciliation_reason, 'reapply_unresolved')
    WHERE needs_reconciliation = TRUE;

    UPDATE private.subscriptions
    SET state_revision = state_revision + 1,
        last_event_payload_snapshot = NULL,
        last_applied_event_id = NULL,
        last_applied_event_type = NULL;
  END IF;
END;
$$;

-- 3. Internal atomic writer coordinating 0007 links, lifecycle ledger, and CAS revision.
CREATE OR REPLACE FUNCTION private.apply_ordered_subscription_write(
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
  p_synced_at timestamptz,
  p_event_id text,
  p_event_type text,
  p_is_replacement boolean,
  p_clear_reconciliation boolean,
  p_mark_needs_reconciliation boolean DEFAULT FALSE,
  p_reconciliation_reason text DEFAULT NULL,
  p_event_payload_snapshot jsonb DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_cus text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), '');
  v_sub text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_subscription_id, '')), '');
  v_stored_cus text := NULL;
  v_stored_sub text := NULL;
  v_now timestamptz := pg_catalog.now();
  v_lock_id text;
  v_new_rev bigint;
BEGIN
  -- R2 Package A: Deterministic order-independent fail-closed same-second ambiguity path.
  -- ALL material conflicts (active/active, active/grace, active/expired, hash-only, cancel-flag-only)
  -- yield status = 'expired', OR'd cancel_at_period_end, synced_at = NULL (never appears verified),
  -- needs_reconciliation = TRUE, and state_revision bumped so neither arrival order grants Pro
  -- from disputed data (independent comped users remain unaffected via private.is_comped_user).
  IF p_mark_needs_reconciliation THEN
    UPDATE private.subscriptions
    SET status = 'expired',
        cancel_at_period_end = private.subscriptions.cancel_at_period_end OR COALESCE(p_cancel_at_period_end, false),
        needs_reconciliation = TRUE,
        reconciliation_reason = COALESCE(p_reconciliation_reason, 'same_second_ambiguous'),
        state_revision = private.subscriptions.state_revision + 1,
        synced_at = NULL
    WHERE user_id = p_uid
    RETURNING state_revision INTO v_new_rev;
    RETURN v_new_rev;
  END IF;

  SELECT NULLIF(pg_catalog.btrim(COALESCE(s.stripe_customer_id, '')), ''),
         NULLIF(pg_catalog.btrim(COALESCE(s.stripe_subscription_id, '')), '')
  INTO v_stored_cus, v_stored_sub
  FROM private.subscriptions s
  WHERE s.user_id = p_uid;

  -- Preserve 0007 deterministic ASC link persistence for both stored and supplied IDs.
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

  -- Maintain lifecycle ledger: mark superseded subscription BEFORE inserting new current row
  -- so partial unique index uq_subscription_lifecycle_one_current_per_account is always satisfied.
  IF p_is_replacement AND v_stored_sub IS NOT NULL AND v_sub IS NOT NULL AND v_stored_sub IS DISTINCT FROM v_sub THEN
    INSERT INTO private.subscription_lifecycle_state (
      stripe_subscription_id, user_id, account_id_snapshot, lifecycle_status,
      superseded_by_subscription_id, bound_at, superseded_at
    )
    VALUES (
      v_stored_sub, p_uid, p_uid, 'superseded', v_sub, v_now, v_now
    )
    ON CONFLICT (stripe_subscription_id) DO UPDATE SET
      lifecycle_status = 'superseded',
      superseded_by_subscription_id = COALESCE(private.subscription_lifecycle_state.superseded_by_subscription_id, EXCLUDED.superseded_by_subscription_id),
      superseded_at = COALESCE(private.subscription_lifecycle_state.superseded_at, EXCLUDED.superseded_at);
  END IF;

  IF v_sub IS NOT NULL THEN
    INSERT INTO private.subscription_lifecycle_state (
      stripe_subscription_id, user_id, account_id_snapshot, lifecycle_status, bound_at
    )
    VALUES (
      v_sub, p_uid, p_uid, 'current', v_now
    )
    ON CONFLICT (stripe_subscription_id) DO NOTHING;
  END IF;

  -- Preserve explicit NULL p_synced_at on INSERT (bootstrap checkout contract).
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
    synced_at,
    state_revision,
    current_subscription_bound_at,
    last_applied_event_id,
    last_applied_event_type,
    needs_reconciliation,
    reconciliation_reason,
    last_event_payload_snapshot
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
    p_synced_at,
    1,
    CASE WHEN v_sub IS NOT NULL THEN v_now ELSE NULL END,
    p_event_id,
    p_event_type,
    FALSE,
    NULL,
    p_event_payload_snapshot
  )
  ON CONFLICT (user_id) DO UPDATE SET
    stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, private.subscriptions.stripe_customer_id),
    stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, private.subscriptions.stripe_subscription_id),
    status = EXCLUDED.status,
    cancel_at_period_end = EXCLUDED.cancel_at_period_end,
    -- R2 Packages A & B: Never copy predecessor dates, expiry, or billing root onto a
    -- replacement subscription OR when clearing an unresolved needs_reconciliation state!
    period_start = CASE
      WHEN p_is_replacement OR (p_clear_reconciliation AND private.subscriptions.needs_reconciliation)
        THEN EXCLUDED.period_start
      ELSE COALESCE(EXCLUDED.period_start, private.subscriptions.period_start)
    END,
    period_end = CASE
      WHEN p_is_replacement OR (p_clear_reconciliation AND private.subscriptions.needs_reconciliation)
        THEN EXCLUDED.period_end
      ELSE COALESCE(EXCLUDED.period_end, private.subscriptions.period_end)
    END,
    effective_expires_at = CASE
      WHEN p_is_replacement OR (p_clear_reconciliation AND private.subscriptions.needs_reconciliation)
        THEN EXCLUDED.effective_expires_at
      ELSE COALESCE(EXCLUDED.effective_expires_at, private.subscriptions.effective_expires_at)
    END,
    billing_root_hash = CASE
      WHEN p_is_replacement OR (p_clear_reconciliation AND private.subscriptions.needs_reconciliation)
        THEN EXCLUDED.billing_root_hash
      ELSE COALESCE(EXCLUDED.billing_root_hash, private.subscriptions.billing_root_hash)
    END,
    last_event_created = GREATEST(private.subscriptions.last_event_created, COALESCE(EXCLUDED.last_event_created, 0)),
    synced_at = EXCLUDED.synced_at,
    state_revision = private.subscriptions.state_revision + 1,
    current_subscription_bound_at = CASE
      WHEN EXCLUDED.stripe_subscription_id IS NOT NULL
           AND EXCLUDED.stripe_subscription_id IS DISTINCT FROM private.subscriptions.stripe_subscription_id
        THEN v_now
      ELSE COALESCE(private.subscriptions.current_subscription_bound_at, EXCLUDED.current_subscription_bound_at)
    END,
    last_applied_event_id = COALESCE(EXCLUDED.last_applied_event_id, private.subscriptions.last_applied_event_id),
    last_applied_event_type = COALESCE(EXCLUDED.last_applied_event_type, private.subscriptions.last_applied_event_type),
    needs_reconciliation = CASE
      WHEN p_clear_reconciliation THEN FALSE
      ELSE private.subscriptions.needs_reconciliation
    END,
    reconciliation_reason = CASE
      WHEN p_clear_reconciliation THEN NULL
      ELSE private.subscriptions.reconciliation_reason
    END,
    -- R4: Store exact unmerged incoming webhook snapshot (NULL on reconcile/replacement/bootstrap).
    last_event_payload_snapshot = CASE
      WHEN p_is_replacement THEN NULL
      ELSE p_event_payload_snapshot
    END
  RETURNING state_revision INTO v_new_rev;

  RETURN v_new_rev;
END;
$$;

REVOKE ALL ON FUNCTION private.apply_ordered_subscription_write(
  uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz, text, text, boolean, boolean, boolean, text, jsonb
) FROM PUBLIC, anon, authenticated, service_role;

-- 4. Updated service_get_subscription(uuid) exposing state_revision & reconciliation metadata.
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

-- 5. Non-overloaded CAS reconciliation RPC (R1 Findings 1 & 3).
CREATE OR REPLACE FUNCTION public.service_reconcile_subscription(
  p_uid uuid,
  p_stripe_customer_id text,
  p_stripe_subscription_id text,
  p_status text,
  p_cancel_at_period_end boolean,
  p_period_start timestamptz,
  p_period_end timestamptz,
  p_effective_expires_at timestamptz,
  p_billing_root_hash text,
  p_expected_revision bigint,
  p_provider_event_created bigint DEFAULT NULL,
  p_allow_subscription_replacement boolean DEFAULT FALSE,
  p_source text DEFAULT 'reconcile',
  p_synced_at timestamptz DEFAULT pg_catalog.now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_subscription_id, '')), '');
  v_hash text := NULLIF(pg_catalog.btrim(COALESCE(p_billing_root_hash, '')), '');
  v_val jsonb;
  v_has_sub_row boolean;
  v_stored_sub text;
  v_last_created bigint := 0;
  v_cur_rev bigint := 0;
  v_cur_life text := NULL;
  v_is_replacement boolean := FALSE;
  v_new_rev bigint;
BEGIN
  IF p_uid IS NULL THEN
    RAISE EXCEPTION 'subscription_ownership_invalid_account: p_uid is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('active', 'in_grace_period', 'expired') THEN
    RAISE EXCEPTION 'subscription_ownership_invalid_status: invalid status %', p_status
      USING ERRCODE = 'check_violation';
  END IF;

  IF p_expected_revision IS NULL OR p_expected_revision < 0 THEN
    RAISE EXCEPTION 'subscription_ordering_revision_required: non-negative p_expected_revision is required'
      USING ERRCODE = 'serialization_failure';
  END IF;

  IF p_provider_event_created IS NOT NULL AND p_provider_event_created < 0 THEN
    RAISE EXCEPTION 'subscription_ordering_invalid_watermark: p_provider_event_created must be non-negative'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  v_val := private.validate_and_lock_subscription_write(
    p_uid, p_stripe_customer_id, p_stripe_subscription_id, TRUE
  );
  v_has_sub_row := COALESCE((v_val->>'has_sub_row')::boolean, FALSE);
  v_stored_sub := NULLIF(v_val->>'stored_subscription_id', '');
  v_last_created := COALESCE((v_val->>'last_event_created')::bigint, 0);

  IF v_has_sub_row THEN
    SELECT s.state_revision INTO v_cur_rev
    FROM private.subscriptions s
    WHERE s.user_id = p_uid;
  ELSE
    v_cur_rev := 0;
  END IF;

  -- Atomic CAS check under already-held row & advisory locks.
  IF v_cur_rev IS DISTINCT FROM p_expected_revision THEN
    RAISE EXCEPTION 'subscription_ordering_stale_revision: expected revision % but current revision is %', p_expected_revision, v_cur_rev
      USING ERRCODE = 'serialization_failure';
  END IF;

  -- Finding 1: Reject stale supplied provider evidence even when expected_revision matches!
  -- NULL p_provider_event_created is permitted ONLY for fresh Stripe API reads without an event timestamp.
  IF v_has_sub_row AND p_provider_event_created IS NOT NULL AND p_provider_event_created < v_last_created THEN
    RAISE EXCEPTION 'subscription_ordering_stale_evidence: supplied provider watermark % is older than current %', p_provider_event_created, v_last_created
      USING ERRCODE = 'serialization_failure';
  END IF;

  -- Reject reinstating a previously superseded historical subscription.
  IF v_sub IS NOT NULL THEN
    SELECT x.lifecycle_status INTO v_cur_life
    FROM private.subscription_lifecycle_state x
    WHERE x.stripe_subscription_id = v_sub;
    IF v_cur_life = 'superseded' THEN
      RAISE EXCEPTION 'subscription_ordering_historical_subscription: cannot reinstate superseded subscription %', v_sub
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  -- R3 Package B: Clearing an unresolved needs_reconciliation marker requires complete,
  -- identity-matched authoritative evidence regardless of whether a prior subscription ID
  -- was stored (never reuse disputed stored fields; customer-only checkout stays allowed).
  IF v_has_sub_row AND (SELECT s.needs_reconciliation FROM private.subscriptions s WHERE s.user_id = p_uid) THEN
    IF p_status IN ('active', 'in_grace_period') THEN
      IF v_sub IS NULL THEN
        RAISE EXCEPTION 'subscription_ordering_incomplete_recovery: active/grace recovery requires stripe_subscription_id'
          USING ERRCODE = 'check_violation';
      END IF;
      IF v_hash IS NULL THEN
        RAISE EXCEPTION 'subscription_ordering_incomplete_recovery: active/grace recovery requires non-empty billing_root_hash'
          USING ERRCODE = 'check_violation';
      END IF;
      IF p_period_start IS NULL OR p_period_end IS NULL OR p_effective_expires_at IS NULL THEN
        RAISE EXCEPTION 'subscription_ordering_incomplete_recovery: active/grace recovery requires period_start, period_end, and effective_expires_at'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF v_stored_sub IS NOT NULL THEN
      IF v_sub IS NULL THEN
        RAISE EXCEPTION 'subscription_ordering_incomplete_recovery: clearing reconciliation on subscription-bearing row requires stripe_subscription_id'
          USING ERRCODE = 'check_violation';
      END IF;
      IF v_hash IS NULL THEN
        RAISE EXCEPTION 'subscription_ordering_incomplete_recovery: clearing reconciliation requires non-empty billing_root_hash'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  -- Replacing an existing current subscription requires explicit authority AND a complete new snapshot.
  IF v_has_sub_row AND v_stored_sub IS NOT NULL AND v_sub IS NOT NULL AND v_sub IS DISTINCT FROM v_stored_sub THEN
    IF COALESCE(p_allow_subscription_replacement, FALSE) IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'subscription_ordering_replacement_requires_authority: replacing % with % requires p_allow_subscription_replacement = TRUE', v_stored_sub, v_sub
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_hash IS NULL THEN
      RAISE EXCEPTION 'subscription_ordering_incomplete_replacement: replacement requires non-empty billing_root_hash'
        USING ERRCODE = 'check_violation';
    END IF;
    IF p_status IN ('active', 'in_grace_period')
       AND (p_period_start IS NULL OR p_period_end IS NULL OR p_effective_expires_at IS NULL) THEN
      RAISE EXCEPTION 'subscription_ordering_incomplete_replacement: active/grace replacement requires period_start, period_end, and effective_expires_at'
        USING ERRCODE = 'check_violation';
    END IF;
    v_is_replacement := TRUE;
  END IF;

  v_new_rev := private.apply_ordered_subscription_write(
    p_uid,
    p_stripe_customer_id,
    p_stripe_subscription_id,
    p_status,
    p_cancel_at_period_end,
    p_period_start,
    p_period_end,
    p_effective_expires_at,
    v_hash,
    p_provider_event_created,
    COALESCE(p_synced_at, pg_catalog.now()),
    NULL,
    COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_source, '')), ''), 'reconcile'),
    v_is_replacement,
    TRUE,
    FALSE,
    NULL
  );

  RETURN pg_catalog.jsonb_build_object(
    'applied', true,
    'status', p_status,
    'state_revision', v_new_rev,
    'stripe_subscription_id', COALESCE(v_sub, v_stored_sub),
    'needs_reconciliation', false
  );
END;
$$;

-- 6. Hardened public.service_upsert_subscription (R1 Finding 2: no legacy bypass).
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
DECLARE
  v_cus text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), '');
  v_sub text := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_subscription_id, '')), '');
  v_val jsonb;
  v_has_sub_row boolean;
  v_stored_sub text;
  v_cur_sub private.subscriptions%ROWTYPE;
  v_cur_life text := NULL;
BEGIN
  IF p_uid IS NULL THEN
    RAISE EXCEPTION 'subscription_ownership_invalid_account: p_uid is required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('active', 'in_grace_period', 'expired') THEN
    RAISE EXCEPTION 'subscription_ownership_invalid_status: invalid status %', p_status
      USING ERRCODE = 'check_violation';
  END IF;

  v_val := private.validate_and_lock_subscription_write(
    p_uid, p_stripe_customer_id, p_stripe_subscription_id, TRUE
  );
  v_has_sub_row := COALESCE((v_val->>'has_sub_row')::boolean, FALSE);
  v_stored_sub := NULLIF(v_val->>'stored_subscription_id', '');

  IF v_sub IS NOT NULL THEN
    SELECT x.lifecycle_status INTO v_cur_life
    FROM private.subscription_lifecycle_state x
    WHERE x.stripe_subscription_id = v_sub;
    IF v_cur_life = 'superseded' THEN
      RAISE EXCEPTION 'subscription_ordering_historical_subscription: cannot reinstate superseded subscription %', v_sub
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  IF v_has_sub_row THEN
    SELECT * INTO v_cur_sub
    FROM private.subscriptions s
    WHERE s.user_id = p_uid;

    IF v_stored_sub IS NOT NULL AND v_sub IS NOT NULL AND v_sub IS DISTINCT FROM v_stored_sub THEN
      RAISE EXCEPTION 'subscription_ordering_replacement_requires_authority: replacing % with % requires service_reconcile_subscription', v_stored_sub, v_sub
        USING ERRCODE = 'check_violation';
    END IF;

    -- Finding 2: Allow ONLY a genuine idempotent no-op on an existing non-ambiguous row.
    -- Reject ALL material writes (unversioned, same-ts, claimed-later, watermark=0 reconciled,
    -- or pending ambiguity) and direct caller to versioned service_reconcile_subscription.
    IF v_cur_sub.needs_reconciliation = FALSE
       AND (v_cus IS NULL OR v_cur_sub.stripe_customer_id IS NOT DISTINCT FROM v_cus)
       AND (v_sub IS NULL OR v_cur_sub.stripe_subscription_id IS NOT DISTINCT FROM v_sub)
       AND v_cur_sub.status IS NOT DISTINCT FROM p_status
       AND v_cur_sub.cancel_at_period_end IS NOT DISTINCT FROM COALESCE(p_cancel_at_period_end, false)
       AND (p_period_start IS NULL OR v_cur_sub.period_start IS NOT DISTINCT FROM p_period_start)
       AND (p_period_end IS NULL OR v_cur_sub.period_end IS NOT DISTINCT FROM p_period_end)
       AND (p_effective_expires_at IS NULL OR v_cur_sub.effective_expires_at IS NOT DISTINCT FROM p_effective_expires_at)
       AND (p_billing_root_hash IS NULL OR v_cur_sub.billing_root_hash IS NOT DISTINCT FROM p_billing_root_hash) THEN
      RETURN;
    END IF;

    RAISE EXCEPTION 'subscription_ordering_revision_required: material updates to existing subscription require service_reconcile_subscription'
      USING ERRCODE = 'serialization_failure';
  END IF;

  -- Safe initial customer/subscription bootstrap (preserves explicit NULL p_synced_at).
  PERFORM private.apply_ordered_subscription_write(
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
    p_synced_at,
    NULL,
    'legacy_bootstrap',
    FALSE,
    FALSE,
    FALSE,
    NULL
  );
END;
$$;

-- 7. Hardened public.service_apply_stripe_webhook (R1 Findings 3 & 4).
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
  v_stored_sub text;
  v_cus_owner uuid;
  v_sub_owner uuid;
  v_receipt_account uuid;
  v_cur_sub private.subscriptions%ROWTYPE;
  v_cur_life text := NULL;
  v_new_rev bigint;
  -- R5: Canonicalize all three timestamptz values to UTC microsecond ISO-8601 strings
  -- so same-second snapshot equality is independent of caller session TimeZone (NULL stays NULL).
  v_incoming_snap jsonb := pg_catalog.jsonb_build_object(
    'stripe_subscription_id', v_sub,
    'status', p_status,
    'cancel_at_period_end', COALESCE(p_cancel_at_period_end, false),
    'period_start', pg_catalog.to_char(pg_catalog.timezone('UTC', p_period_start), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'period_end', pg_catalog.to_char(pg_catalog.timezone('UTC', p_period_end), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'effective_expires_at', pg_catalog.to_char(pg_catalog.timezone('UTC', p_effective_expires_at), 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'billing_root_hash', NULLIF(pg_catalog.btrim(COALESCE(p_billing_root_hash, '')), '')
  );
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

  -- R2 Package A: Reject zero/negative/null webhook timestamps so positive-watermark tie
  -- handling cannot be bypassed (stored zero bootstrap watermarks remain valid).
  IF p_event_created IS NULL OR p_event_created <= 0 THEN
    RAISE EXCEPTION 'subscription_webhook_invalid_event: p_event_created must be strictly positive'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_status IS NOT NULL AND p_status NOT IN ('active', 'in_grace_period', 'expired') THEN
    RAISE EXCEPTION 'subscription_ownership_invalid_status: invalid status %', p_status
      USING ERRCODE = 'check_violation';
  END IF;

  -- Level 1: Serialize deliveries of the same Stripe event ID (preserved from 0007).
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

  -- New event: acquire Levels 2..5 in exact 0007 lock order.
  v_val := private.validate_and_lock_subscription_write(p_uid, v_cus, v_sub, FALSE);
  v_has_sub_row := COALESCE((v_val->>'has_sub_row')::boolean, FALSE);
  v_last_created := COALESCE((v_val->>'last_event_created')::bigint, 0);
  v_stored_sub := NULLIF(v_val->>'stored_subscription_id', '');
  v_cus_owner := NULLIF(v_val->>'cus_owner', '')::uuid;
  v_sub_owner := NULLIF(v_val->>'sub_owner', '')::uuid;
  v_receipt_account := COALESCE(p_uid, v_cus_owner, v_sub_owner);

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

  IF v_has_sub_row THEN
    SELECT * INTO v_cur_sub
    FROM private.subscriptions s
    WHERE s.user_id = p_uid;
  END IF;

  -- Package A (1): Historical superseded subscription events are ALWAYS ignored
  -- regardless of event_created timestamp.
  IF v_sub IS NOT NULL THEN
    SELECT x.lifecycle_status INTO v_cur_life
    FROM private.subscription_lifecycle_state x
    WHERE x.stripe_subscription_id = v_sub;
    IF v_cur_life = 'superseded' THEN
      INSERT INTO private.stripe_webhook_events (event_id, event_type, stripe_subscription_id, status_after)
      VALUES (v_event_id, v_event_type, v_sub, p_status);
      INSERT INTO private.stripe_webhook_event_identities (
        event_id, event_created, stripe_customer_id, stripe_subscription_id, account_id_snapshot
      )
      VALUES (v_event_id, p_event_created, v_cus, v_sub, v_receipt_account);
      RETURN pg_catalog.jsonb_build_object(
        'applied', false,
        'reason', 'historical_subscription_ignored',
        'current_subscription_id', v_stored_sub
      );
    END IF;
  END IF;

  -- Finding 3: ALL unseen subscription replacements require explicit authority via
  -- service_reconcile_subscription (no expired-account webhook auto-replacement shortcut).
  -- Event remains unconsumed and retryable.
  IF v_has_sub_row AND v_stored_sub IS NOT NULL AND v_sub IS NOT NULL AND v_sub IS DISTINCT FROM v_stored_sub THEN
    RAISE EXCEPTION 'subscription_ordering_replacement_requires_authority: webhook % cannot replace current subscription % with %', v_event_type, v_stored_sub, v_sub
      USING ERRCODE = 'check_violation';
  END IF;

  -- Stale event strictly older than watermark.
  IF v_has_sub_row AND p_event_created < v_last_created THEN
    INSERT INTO private.stripe_webhook_events (event_id, event_type, stripe_subscription_id, status_after)
    VALUES (v_event_id, v_event_type, v_sub, p_status);
    INSERT INTO private.stripe_webhook_event_identities (
      event_id, event_created, stripe_customer_id, stripe_subscription_id, account_id_snapshot
    )
    VALUES (v_event_id, p_event_created, v_cus, v_sub, v_receipt_account);
    RETURN pg_catalog.jsonb_build_object('applied', false, 'reason', 'stale_event');
  END IF;

  -- R4: Compare unmerged incoming event snapshot against stored unmerged snapshot from
  -- the first event at this timestamp (never compare against COALESCE-merged row when
  -- snapshot exists). Fall back to strict materialized columns only when snapshot is NULL
  -- (legacy/reconciled/post-rollback rows).
  IF v_has_sub_row AND v_last_created > 0 AND p_event_created = v_last_created THEN
    IF (
      v_cur_sub.last_event_payload_snapshot IS NOT NULL
      AND v_cur_sub.last_event_payload_snapshot IS NOT DISTINCT FROM v_incoming_snap
    ) OR (
      v_cur_sub.last_event_payload_snapshot IS NULL
      AND v_cur_sub.status IS NOT DISTINCT FROM p_status
      AND v_cur_sub.cancel_at_period_end IS NOT DISTINCT FROM COALESCE(p_cancel_at_period_end, false)
      AND v_cur_sub.period_start IS NOT DISTINCT FROM p_period_start
      AND v_cur_sub.period_end IS NOT DISTINCT FROM p_period_end
      AND v_cur_sub.effective_expires_at IS NOT DISTINCT FROM p_effective_expires_at
      AND NULLIF(pg_catalog.btrim(COALESCE(v_cur_sub.billing_root_hash, '')), '') IS NOT DISTINCT FROM NULLIF(pg_catalog.btrim(COALESCE(p_billing_root_hash, '')), '')
      AND NULLIF(pg_catalog.btrim(COALESCE(v_cur_sub.stripe_subscription_id, '')), '') IS NOT DISTINCT FROM v_sub
    ) THEN
      INSERT INTO private.stripe_webhook_events (event_id, event_type, stripe_subscription_id, status_after)
      VALUES (v_event_id, v_event_type, v_sub, p_status);
      INSERT INTO private.stripe_webhook_event_identities (
        event_id, event_created, stripe_customer_id, stripe_subscription_id, account_id_snapshot
      )
      VALUES (v_event_id, p_event_created, v_cus, v_sub, v_receipt_account);
      RETURN pg_catalog.jsonb_build_object('applied', false, 'reason', 'same_second_noop');
    END IF;

    INSERT INTO private.stripe_webhook_events (event_id, event_type, stripe_subscription_id, status_after)
    VALUES (v_event_id, v_event_type, v_sub, p_status);
    INSERT INTO private.stripe_webhook_event_identities (
      event_id, event_created, stripe_customer_id, stripe_subscription_id, account_id_snapshot
    )
    VALUES (v_event_id, p_event_created, v_cus, v_sub, v_receipt_account);

    v_new_rev := private.apply_ordered_subscription_write(
      p_uid, v_cus, v_sub, p_status, p_cancel_at_period_end,
      p_period_start, p_period_end, p_effective_expires_at, p_billing_root_hash,
      p_event_created, NULL, v_event_id, v_event_type,
      FALSE, FALSE, TRUE, 'same_second_ambiguous'
    );

    RETURN pg_catalog.jsonb_build_object(
      'applied', false,
      'reason', 'same_second_reconciliation_required',
      'needs_reconciliation', true,
      'state_revision', v_new_rev
    );
  END IF;

  -- R3 Package B: A newer webhook clearing needs_reconciliation MUST carry complete,
  -- identity-matched evidence regardless of prior stored sub ID (event remains unconsumed).
  IF v_has_sub_row AND v_cur_sub.needs_reconciliation = TRUE THEN
    IF p_status IN ('active', 'in_grace_period') THEN
      IF v_sub IS NULL THEN
        RAISE EXCEPTION 'subscription_ordering_incomplete_recovery: newer active/grace event missing stripe_subscription_id cannot clear reconciliation'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NULLIF(pg_catalog.btrim(COALESCE(p_billing_root_hash, '')), '') IS NULL THEN
        RAISE EXCEPTION 'subscription_ordering_incomplete_recovery: newer active/grace event missing billing_root_hash cannot clear reconciliation'
          USING ERRCODE = 'check_violation';
      END IF;
      IF p_period_start IS NULL OR p_period_end IS NULL OR p_effective_expires_at IS NULL THEN
        RAISE EXCEPTION 'subscription_ordering_incomplete_recovery: newer active/grace event missing dates or expiry cannot clear reconciliation'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF v_stored_sub IS NOT NULL THEN
      IF v_sub IS NULL THEN
        RAISE EXCEPTION 'subscription_ordering_incomplete_recovery: newer event missing stripe_subscription_id cannot clear reconciliation'
          USING ERRCODE = 'check_violation';
      END IF;
      IF NULLIF(pg_catalog.btrim(COALESCE(p_billing_root_hash, '')), '') IS NULL THEN
        RAISE EXCEPTION 'subscription_ordering_incomplete_recovery: newer event missing billing_root_hash cannot clear reconciliation'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  INSERT INTO private.stripe_webhook_events (event_id, event_type, stripe_subscription_id, status_after)
  VALUES (v_event_id, v_event_type, v_sub, p_status);
  INSERT INTO private.stripe_webhook_event_identities (
    event_id, event_created, stripe_customer_id, stripe_subscription_id, account_id_snapshot
  )
  VALUES (v_event_id, p_event_created, v_cus, v_sub, v_receipt_account);

  v_new_rev := private.apply_ordered_subscription_write(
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
    pg_catalog.now(),
    v_event_id,
    v_event_type,
    FALSE,
    TRUE,
    FALSE,
    NULL,
    v_incoming_snap
  );

  RETURN pg_catalog.jsonb_build_object(
    'applied', true,
    'status', p_status,
    'state_revision', v_new_rev
  );
END;
$$;

-- 8. Explicit grants matching 0007 (service_role only on public RPCs).
DO $$
DECLARE
  v_fn text;
  v_service_fns text[] := ARRAY[
    'public.service_get_subscription(uuid)',
    'public.service_resolve_user_by_stripe(text, text)',
    'public.service_upsert_subscription(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz)',
    'public.service_apply_stripe_webhook(text, text, bigint, uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text)',
    'public.service_reconcile_subscription(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, bigint, boolean, text, timestamptz)'
  ];
BEGIN
  FOREACH v_fn IN ARRAY v_service_fns LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || v_fn || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || v_fn || ' TO service_role';
  END LOOP;
END;
$$;
