-- ============================================================================
-- DRAFT ROLLBACK SCRIPT — DO NOT EXECUTE WITHOUT EXPLICIT APPROVAL.
-- Block12 B12-TRIAL-02C-2A-R1: Reversible rollback of
-- supabase/drafts/0007_subscription_ownership.sql
--
-- Safety guarantees:
--   - Runs inside a single BEGIN ... COMMIT transaction.
--   - Acquires ACCESS EXCLUSIVE locks on private.subscriptions,
--     private.stripe_webhook_events, and (when present)
--     private.subscription_ownership_links and
--     private.stripe_webhook_event_identities BEFORE inspecting counts.
--   - Restores the EXACT verbatim 0002 definitions and service_role-only
--     grants for service_resolve_user_by_stripe, service_upsert_subscription,
--     and service_apply_stripe_webhook.
--   - Drops trg_preserve_subscription_ownership_on_delete and 0007's non-guard
--     internal helper functions.
--   - Independently drops private.subscription_ownership_links and
--     private.stripe_webhook_event_identities (plus their immutability
--     triggers and guard functions) ONLY when empty (0 rows). When either
--     table contains ANY rows (> 0), it is PRESERVED intact with its
--     immutability trigger, guard function, and SELECT-only service_role grant
--     (and ON DELETE CASCADE to private.stripe_webhook_events for 90-day TTL).
--   - Never modifies private.subscriptions, private.stripe_webhook_events,
--     or any 0006 private.checkout_* table or row.
--
-- WARNING: Rolling back re-opens the 0002 resolver/upsert/webhook ownership
-- validation defects. Intended ONLY for controlled rollback testing or failed
-- upgrades.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_links_reg regclass := pg_catalog.to_regclass('private.subscription_ownership_links');
  v_idents_reg regclass := pg_catalog.to_regclass('private.stripe_webhook_event_identities');
BEGIN
  LOCK TABLE private.subscriptions IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE private.stripe_webhook_events IN ACCESS EXCLUSIVE MODE;
  IF v_links_reg IS NOT NULL THEN
    LOCK TABLE private.subscription_ownership_links IN ACCESS EXCLUSIVE MODE;
  END IF;
  IF v_idents_reg IS NOT NULL THEN
    LOCK TABLE private.stripe_webhook_event_identities IN ACCESS EXCLUSIVE MODE;
  END IF;
END;
$$;

DROP TRIGGER IF EXISTS trg_preserve_subscription_ownership_on_delete
  ON private.subscriptions;

-- Restore exact 0002 definitions of the three public RPCs.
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

DO $$
DECLARE
  v_fn text;
  v_service_fns text[] := ARRAY[
    'public.service_upsert_subscription(uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz)',
    'public.service_resolve_user_by_stripe(text, text)',
    'public.service_apply_stripe_webhook(text, text, bigint, uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text)'
  ];
BEGIN
  FOREACH v_fn IN ARRAY v_service_fns LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || v_fn || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || v_fn || ' TO service_role';
  END LOOP;
END;
$$;

-- Drop internal 0007 helpers that are no longer referenced by the restored 0002 RPCs.
DROP FUNCTION IF EXISTS private.apply_validated_subscription_upsert(
  uuid, text, text, text, boolean, timestamptz, timestamptz, timestamptz, text, bigint, timestamptz
);
DROP FUNCTION IF EXISTS private.validate_and_lock_subscription_write(uuid, text, text, boolean);
DROP FUNCTION IF EXISTS private.persist_subscription_ownership_link(uuid, text);
DROP FUNCTION IF EXISTS private.preserve_subscription_ownership_on_delete();

-- Independently preserve private.subscription_ownership_links and
-- private.stripe_webhook_event_identities if they contain any evidence rows;
-- drop cleanly only when empty.
DO $$
DECLARE
  v_links_reg regclass := pg_catalog.to_regclass('private.subscription_ownership_links');
  v_links_count bigint := 0;
  v_idents_reg regclass := pg_catalog.to_regclass('private.stripe_webhook_event_identities');
  v_idents_count bigint := 0;
BEGIN
  IF v_links_reg IS NOT NULL THEN
    SELECT pg_catalog.count(*) INTO v_links_count FROM private.subscription_ownership_links;
    IF v_links_count = 0 THEN
      DROP TRIGGER IF EXISTS trg_guard_subscription_ownership_link_immutability
        ON private.subscription_ownership_links;
      DROP FUNCTION IF EXISTS private.guard_subscription_ownership_link_immutability();
      DROP TABLE IF EXISTS private.subscription_ownership_links;
      RAISE NOTICE 'rollback 0007: empty private.subscription_ownership_links dropped.';
    ELSE
      RAISE NOTICE 'rollback 0007: private.subscription_ownership_links (% row(s)) preserved intact with immutability trigger.', v_links_count;
    END IF;
  END IF;

  IF v_idents_reg IS NOT NULL THEN
    SELECT pg_catalog.count(*) INTO v_idents_count FROM private.stripe_webhook_event_identities;
    IF v_idents_count = 0 THEN
      DROP TRIGGER IF EXISTS trg_guard_webhook_event_identity_immutability
        ON private.stripe_webhook_event_identities;
      DROP FUNCTION IF EXISTS private.guard_webhook_event_identity_immutability();
      DROP TABLE IF EXISTS private.stripe_webhook_event_identities;
      RAISE NOTICE 'rollback 0007: empty private.stripe_webhook_event_identities dropped.';
    ELSE
      RAISE NOTICE 'rollback 0007: private.stripe_webhook_event_identities (% row(s)) preserved intact with immutability trigger.', v_idents_count;
    END IF;
  END IF;
END;
$$;

COMMIT;
