-- ============================================================================
-- DRAFT ROLLBACK SCRIPT — DO NOT EXECUTE WITHOUT EXPLICIT APPROVAL.
-- Block12 B12-TRIAL-02C-1-R5: Lossless reversal of
-- supabase/drafts/0006_checkout_attempts.sql
--
-- Safety guarantees (R1-04 / R2-05 / R3):
--   - Runs inside a single BEGIN ... COMMIT transaction.
--   - Acquires ACCESS EXCLUSIVE locks on ALL present draft evidence tables in
--     a fixed order BEFORE performing ANY row-count check.
--   - Aborts unconditionally if ANY request-key mapping, checkout attempt, or
--     customer ownership link exists (no data-loss override flag).
--   - Handles an absent draft cleanly without errors (checks to_regclass).
--   - No CASCADE drops; strict reverse dependency order.
--
-- Preserves:
--   - private schema and all grants from migrations 0001-0005.
--   - public.user_profiles, public.plans, public.plan_reports.
--   - private.subscriptions, private.comped_emails, private.pro_quota_reservations,
--     private.pro_generation_idempotency, private.generation_audit,
--     private.stripe_webhook_events.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_keys_reg regclass := pg_catalog.to_regclass('private.checkout_attempt_request_keys');
  v_attempts_reg regclass := pg_catalog.to_regclass('private.checkout_attempts');
  v_links_reg regclass := pg_catalog.to_regclass('private.checkout_customer_links');
  v_keys_count bigint := 0;
  v_attempts_count bigint := 0;
  v_links_count bigint := 0;
BEGIN
  -- Phase 1: Acquire ALL present evidence-table locks BEFORE any count check.
  IF v_keys_reg IS NOT NULL THEN
    LOCK TABLE private.checkout_attempt_request_keys IN ACCESS EXCLUSIVE MODE;
  END IF;
  IF v_attempts_reg IS NOT NULL THEN
    LOCK TABLE private.checkout_attempts IN ACCESS EXCLUSIVE MODE;
  END IF;
  IF v_links_reg IS NOT NULL THEN
    LOCK TABLE private.checkout_customer_links IN ACCESS EXCLUSIVE MODE;
  END IF;

  -- Phase 2: Check emptiness only after all locks are held.
  IF v_keys_reg IS NOT NULL THEN
    SELECT pg_catalog.count(*) INTO v_keys_count FROM private.checkout_attempt_request_keys;
    IF v_keys_count > 0 THEN
      RAISE EXCEPTION
        'rollback 0006 aborted safely: private.checkout_attempt_request_keys contains % row(s); refusing destructive rollback.',
        v_keys_count;
    END IF;
  END IF;

  IF v_attempts_reg IS NOT NULL THEN
    SELECT pg_catalog.count(*) INTO v_attempts_count FROM private.checkout_attempts;
    IF v_attempts_count > 0 THEN
      RAISE EXCEPTION
        'rollback 0006 aborted safely: private.checkout_attempts contains % row(s); refusing destructive rollback.',
        v_attempts_count;
    END IF;
  END IF;

  IF v_links_reg IS NOT NULL THEN
    SELECT pg_catalog.count(*) INTO v_links_count FROM private.checkout_customer_links;
    IF v_links_count > 0 THEN
      RAISE EXCEPTION
        'rollback 0006 aborted safely: private.checkout_customer_links contains % row(s); refusing destructive rollback.',
        v_links_count;
    END IF;
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS public.service_transition_checkout_attempt(uuid, uuid, text, text, text, text);
DROP FUNCTION IF EXISTS public.service_complete_checkout_attempt(uuid, text, text, timestamptz, uuid, text);
DROP FUNCTION IF EXISTS public.service_bind_checkout_session(uuid, uuid, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.service_mark_checkout_dispatching(uuid, uuid, text);
DROP FUNCTION IF EXISTS public.service_get_open_checkout_attempt(uuid);
DROP FUNCTION IF EXISTS public.service_reserve_checkout_attempt(
  uuid, text, text, text, text, integer, text, integer, boolean, text, text, integer, uuid
);

DO $$
BEGIN
  IF pg_catalog.to_regclass('private.checkout_attempt_request_keys') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_guard_checkout_request_key_immutability
      ON private.checkout_attempt_request_keys;
  END IF;
  IF pg_catalog.to_regclass('private.checkout_attempts') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_guard_checkout_attempt_immutability
      ON private.checkout_attempts;
  END IF;
  IF pg_catalog.to_regclass('private.checkout_customer_links') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_guard_checkout_customer_link_immutability
      ON private.checkout_customer_links;
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS private.guard_checkout_request_key_immutability();
DROP FUNCTION IF EXISTS private.guard_checkout_attempt_immutability();
DROP FUNCTION IF EXISTS private.guard_checkout_customer_link_immutability();
DROP FUNCTION IF EXISTS private.format_checkout_attempt(private.checkout_attempts);
DROP FUNCTION IF EXISTS private.summarize_checkout_chain_reconciliation(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS private.persist_checkout_customer_link(uuid, text);
DROP FUNCTION IF EXISTS private.validate_and_lock_checkout_customer(uuid, text, text);
DROP FUNCTION IF EXISTS private.checkout_terms_fingerprint(
  uuid, text, text, text, integer, text, integer, text
);

DROP TABLE IF EXISTS private.checkout_attempt_request_keys;
DROP TABLE IF EXISTS private.checkout_attempts;
DROP TABLE IF EXISTS private.checkout_customer_links;

COMMIT;
