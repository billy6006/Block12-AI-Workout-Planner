-- ============================================================================
-- DRAFT CANDIDATE ONLY — DO NOT PLACE IN supabase/migrations/ OR EXECUTE YET.
-- Block12 B12-TRIAL-02C-1-R5: Checkout Attempts, Durable Request-Key Mappings,
-- Serialized Customer Ownership Claims, Unambiguous Replacement Chains,
-- Multi-Attempt Reconciliation Summaries, Completed-Chain Protection, and
-- Zero-Write Rejected Reservations.
--
-- Addresses Section 123 (R5) static review findings:
--   R5-01: Added private.summarize_checkout_chain_reconciliation(uuid, uuid, uuid)
--          so 3+ attempt chains report ALL duplicate_completed_attempts and ALL
--          unresolved_dispatched_attempts symmetrically on both initial completion
--          and already_completed replays (never hiding duplicates behind a single
--          stored pointer that later resolved).
--   R5-02: Rejected new replacements in any chain that already contains a completed
--          attempt (replaced_chain_already_completed) in both reserve and dispatch.
--   R5-03: Deferred reservation_expired updates in service_reserve_checkout_attempt
--          until all replacement and customer validations pass, inside the accepted
--          BEGIN ... EXCEPTION subtransaction, so rejected calls leave all 3 tables
--          completely untouched (including timestamps).
--   R5-04: Removed duplicate reconciliation_conflicting_attempt_id key from
--          private.format_checkout_attempt.
--
-- Addresses Section 121 (R4) static review findings:
--   R4-01: Add immutable replaces_attempt_id (with uq_checkout_attempts_one_successor
--          and chk_checkout_replaces_not_self) on private.checkout_attempts to
--          distinguish explicit replacement chains from unrelated fresh checkouts.
--   R4-02: Walk the entire account-owned replacement chain (ancestors and descendants,
--          excluding self, ordered deterministically by id FOR UPDATE) during
--          service_complete_checkout_attempt so BOTH completion orders (G1 before G2
--          and G2 before G1, plus intermediate failed/expired links) detect duplicate
--          completions symmetrically and return the exact reconciliation_status
--          (never hardcoded to 'unresolved').
--   R4-03: Preserve zero-write rejection for invalid/cross-account/non-replaceable/
--          already-replaced p_replaces_attempt_id values before any customer link write.
--
-- Addresses all Section 107 static review findings:
--   R3-01: Split customer validation/locking from link persistence; persist a
--          new link ONLY when the operation is accepted and writes the customer
--          onto the attempt (inside any EXCEPTION subtransaction so caught
--          conflicts roll back cleanly). Revoke ALL private.* helpers from
--          PUBLIC, anon, authenticated, AND service_role.
--   R3-02: Refresh v_now := pg_catalog.clock_timestamp() AFTER user lock,
--          attempt row lock, and customer advisory lock immediately before
--          deadline evaluation or TTL calculation. Restore 60-second minimum
--          reservation TTL.
--   R3-03: Persist reconciliation_conflicting_attempt_id on late completion so
--          lost responses and repeated webhook deliveries recover actionable
--          conflict details (none/unresolved/resolved/duplicate_completed)
--          including delayed replacement session binds, without linking future
--          unrelated attempts.
--   Lock order: Two-phase resolution in service_complete_checkout_attempt
--          resolves identifiers read-only before locking ONLY the agreed owned
--          attempt row, preventing opposite-order cross-account row locking.
--
-- Explicit non-goals:
--   - Does NOT modify migrations 0001-0005 or existing subscription writers.
--   - Does NOT grant entitlement, alter private.subscriptions, or redeem trials.
--   - Does NOT hardcode pricing, billing cadence, AI quotas, grace, or TTLs.
--   - Does NOT store card numbers, CVVs, secrets, tokens, or Checkout URLs.
-- ============================================================================

CREATE TABLE IF NOT EXISTS private.checkout_customer_links (
  stripe_customer_id text PRIMARY KEY CHECK (
    pg_catalog.char_length(pg_catalog.btrim(stripe_customer_id)) > 0
    AND stripe_customer_id = pg_catalog.btrim(stripe_customer_id)
  ),
  user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  account_id_snapshot uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_checkout_customer_link_account_snapshot CHECK (
    user_id IS NULL OR user_id = account_id_snapshot
  )
);

CREATE INDEX IF NOT EXISTS idx_checkout_customer_links_account
  ON private.checkout_customer_links (account_id_snapshot);

CREATE TABLE IF NOT EXISTS private.checkout_attempts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  account_id_snapshot uuid NOT NULL,
  idempotency_key text NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(idempotency_key)) BETWEEN 8 AND 128
    AND idempotency_key = pg_catalog.btrim(idempotency_key)
  ),
  provider_idempotency_key text NOT NULL UNIQUE CHECK (
    pg_catalog.char_length(pg_catalog.btrim(provider_idempotency_key)) BETWEEN 16 AND 128
    AND provider_idempotency_key = pg_catalog.btrim(provider_idempotency_key)
  ),
  offer_type text NOT NULL CHECK (
    offer_type IN ('trial_14d_to_paid', 'immediate_paid')
  ),
  stripe_customer_id text NULL CHECK (
    stripe_customer_id IS NULL
    OR (
      pg_catalog.char_length(pg_catalog.btrim(stripe_customer_id)) > 0
      AND stripe_customer_id = pg_catalog.btrim(stripe_customer_id)
    )
  ),
  stripe_checkout_session_id text NULL CHECK (
    stripe_checkout_session_id IS NULL
    OR (
      pg_catalog.char_length(pg_catalog.btrim(stripe_checkout_session_id)) > 0
      AND stripe_checkout_session_id = pg_catalog.btrim(stripe_checkout_session_id)
    )
  ),
  stripe_price_id text NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(stripe_price_id)) > 0
    AND stripe_price_id = pg_catalog.btrim(stripe_price_id)
  ),
  currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  recurring_amount_minor integer NOT NULL CHECK (recurring_amount_minor > 0),
  billing_interval text NOT NULL CHECK (billing_interval IN ('month', 'year')),
  trial_days integer NOT NULL CHECK (
    (offer_type = 'trial_14d_to_paid' AND trial_days = 14)
    OR (offer_type = 'immediate_paid' AND trial_days = 0)
  ),
  consent_accepted boolean NOT NULL CHECK (consent_accepted IS TRUE),
  consent_terms_version text NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(consent_terms_version)) BETWEEN 1 AND 64
    AND consent_terms_version = pg_catalog.btrim(consent_terms_version)
  ),
  consented_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  terms_fingerprint text NOT NULL CHECK (
    pg_catalog.char_length(terms_fingerprint) = 64
    AND terms_fingerprint ~ '^[0-9a-f]{64}$'
  ),
  status text NOT NULL CHECK (
    status IN (
      'reserved',
      'provider_dispatching',
      'provider_uncertain',
      'session_created',
      'locally_abandoned',
      'reservation_expired',
      'creation_failed',
      'provider_expired',
      'provider_canceled',
      'superseded_by_completion',
      'completed'
    )
  ),
  replaces_attempt_id uuid NULL
    REFERENCES private.checkout_attempts(id) ON DELETE RESTRICT,
  reconciliation_conflicting_attempt_id uuid NULL
    REFERENCES private.checkout_attempts(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  dispatch_started_at timestamptz NULL,
  session_bound_at timestamptz NULL,
  expires_at timestamptz NOT NULL,
  completed_at timestamptz NULL,
  closed_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_checkout_expires_after_created CHECK (expires_at > created_at),
  CONSTRAINT chk_checkout_account_snapshot CHECK (
    user_id IS NULL OR user_id = account_id_snapshot
  ),
  CONSTRAINT chk_checkout_replaces_not_self CHECK (
    replaces_attempt_id IS NULL OR replaces_attempt_id <> id
  ),
  CONSTRAINT chk_checkout_reconciliation_only_completed CHECK (
    reconciliation_conflicting_attempt_id IS NULL
    OR (status = 'completed' AND reconciliation_conflicting_attempt_id <> id)
  ),
  CONSTRAINT chk_checkout_session_state CHECK (
    (
      status = 'reserved'
      AND dispatch_started_at IS NULL
      AND stripe_checkout_session_id IS NULL
      AND session_bound_at IS NULL
      AND completed_at IS NULL
      AND closed_at IS NULL
    )
    OR (
      status IN ('provider_dispatching', 'provider_uncertain')
      AND dispatch_started_at IS NOT NULL
      AND stripe_checkout_session_id IS NULL
      AND session_bound_at IS NULL
      AND completed_at IS NULL
      AND closed_at IS NULL
    )
    OR (
      status IN ('session_created', 'locally_abandoned')
      AND stripe_checkout_session_id IS NOT NULL
      AND session_bound_at IS NOT NULL
      AND completed_at IS NULL
      AND closed_at IS NULL
    )
    OR (
      status = 'completed'
      AND stripe_checkout_session_id IS NOT NULL
      AND session_bound_at IS NOT NULL
      AND completed_at IS NOT NULL
      AND closed_at IS NULL
    )
    OR (
      status = 'superseded_by_completion'
      AND dispatch_started_at IS NULL
      AND stripe_checkout_session_id IS NULL
      AND session_bound_at IS NULL
      AND completed_at IS NULL
      AND closed_at IS NOT NULL
    )
    OR (
      status IN ('reservation_expired', 'creation_failed', 'provider_expired', 'provider_canceled')
      AND completed_at IS NULL
      AND closed_at IS NOT NULL
      AND (
        (stripe_checkout_session_id IS NULL AND session_bound_at IS NULL)
        OR (stripe_checkout_session_id IS NOT NULL AND session_bound_at IS NOT NULL)
      )
    )
  ),
  CONSTRAINT uq_checkout_attempts_user_idem UNIQUE (user_id, idempotency_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_checkout_attempts_stripe_session
  ON private.checkout_attempts (stripe_checkout_session_id)
  WHERE stripe_checkout_session_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_checkout_attempts_one_blocking_per_user
  ON private.checkout_attempts (user_id)
  WHERE user_id IS NOT NULL
    AND status IN (
      'reserved',
      'provider_dispatching',
      'provider_uncertain',
      'session_created',
      'locally_abandoned'
    );

CREATE UNIQUE INDEX IF NOT EXISTS uq_checkout_attempts_one_successor
  ON private.checkout_attempts (replaces_attempt_id)
  WHERE replaces_attempt_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_checkout_attempts_stripe_customer
  ON private.checkout_attempts (stripe_customer_id)
  WHERE stripe_customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_checkout_attempts_user_created
  ON private.checkout_attempts (user_id, created_at DESC)
  WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_checkout_attempts_open_expires
  ON private.checkout_attempts (expires_at)
  WHERE status = 'reserved';

CREATE TABLE IF NOT EXISTS private.checkout_attempt_request_keys (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  attempt_id uuid NOT NULL REFERENCES private.checkout_attempts(id) ON DELETE RESTRICT,
  user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  account_id_snapshot uuid NOT NULL,
  idempotency_key text NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(idempotency_key)) BETWEEN 8 AND 128
    AND idempotency_key = pg_catalog.btrim(idempotency_key)
  ),
  terms_fingerprint text NOT NULL CHECK (
    pg_catalog.char_length(terms_fingerprint) = 64
    AND terms_fingerprint ~ '^[0-9a-f]{64}$'
  ),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_checkout_req_key_account_snapshot CHECK (
    user_id IS NULL OR user_id = account_id_snapshot
  ),
  CONSTRAINT uq_checkout_req_keys_user_idem UNIQUE (user_id, idempotency_key),
  CONSTRAINT uq_checkout_req_keys_snapshot_idem UNIQUE (account_id_snapshot, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_checkout_req_keys_attempt
  ON private.checkout_attempt_request_keys (attempt_id);

-- Close direct write bypass: service_role may SELECT only; all mutations go through RPCs.
REVOKE ALL ON TABLE private.checkout_customer_links FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE private.checkout_customer_links TO service_role;

REVOKE ALL ON TABLE private.checkout_attempts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE private.checkout_attempts TO service_role;

REVOKE ALL ON TABLE private.checkout_attempt_request_keys FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE private.checkout_attempt_request_keys TO service_role;

CREATE OR REPLACE FUNCTION private.checkout_terms_fingerprint(
  p_account_id uuid,
  p_offer_type text,
  p_stripe_price_id text,
  p_currency text,
  p_recurring_amount_minor integer,
  p_billing_interval text,
  p_trial_days integer,
  p_consent_terms_version text
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        pg_catalog.jsonb_build_array(
          p_account_id::text,
          p_offer_type,
          p_stripe_price_id,
          p_currency,
          p_recurring_amount_minor,
          p_billing_interval,
          p_trial_days,
          p_consent_terms_version
        )::text,
        'UTF8'
      )
    ),
    'hex'
  );
$$;

REVOKE ALL ON FUNCTION private.checkout_terms_fingerprint(
  uuid, text, text, text, integer, text, integer, text
) FROM PUBLIC, anon, authenticated, service_role;

-- R3-01: Read-only validation and customer-scoped advisory locking. Performs ZERO writes.
CREATE OR REPLACE FUNCTION private.validate_and_lock_checkout_customer(
  p_uid uuid,
  p_supplied_customer_id text,
  p_attempt_customer_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub_customer text;
  v_effective_customer text;
  v_link_account uuid;
BEGIN
  IF p_attempt_customer_id IS NOT NULL
     AND p_supplied_customer_id IS NOT NULL
     AND p_attempt_customer_id IS DISTINCT FROM p_supplied_customer_id THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'customer_mismatch');
  END IF;

  SELECT s.stripe_customer_id INTO v_sub_customer
  FROM private.subscriptions s
  WHERE s.user_id = p_uid;

  v_effective_customer := COALESCE(p_supplied_customer_id, p_attempt_customer_id, v_sub_customer);
  IF v_effective_customer IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'ok', 'effective_customer_id', NULL);
  END IF;

  IF v_sub_customer IS NOT NULL AND v_sub_customer IS DISTINCT FROM v_effective_customer THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'customer_mismatch');
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('checkout_customer:' || v_effective_customer, 0)
  );

  IF EXISTS (
    SELECT 1
    FROM private.subscriptions s
    WHERE s.stripe_customer_id = v_effective_customer
      AND s.user_id IS DISTINCT FROM p_uid
  ) THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'customer_ownership_conflict');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM private.checkout_attempts a
    WHERE a.stripe_customer_id = v_effective_customer
      AND a.account_id_snapshot IS DISTINCT FROM p_uid
  ) THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'customer_ownership_conflict');
  END IF;

  SELECT l.account_id_snapshot INTO v_link_account
  FROM private.checkout_customer_links l
  WHERE l.stripe_customer_id = v_effective_customer;

  IF FOUND AND v_link_account IS DISTINCT FROM p_uid THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'customer_ownership_conflict');
  END IF;

  RETURN pg_catalog.jsonb_build_object('outcome', 'ok', 'effective_customer_id', v_effective_customer);
END;
$$;

REVOKE ALL ON FUNCTION private.validate_and_lock_checkout_customer(uuid, text, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- R3-01: Internal mutator called ONLY inside an accepted write path after validation.
CREATE OR REPLACE FUNCTION private.persist_checkout_customer_link(
  p_uid uuid,
  p_customer_id text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link_account uuid;
BEGIN
  IF p_customer_id IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO private.checkout_customer_links (
    stripe_customer_id, user_id, account_id_snapshot, created_at
  )
  VALUES (
    p_customer_id, p_uid, p_uid, pg_catalog.clock_timestamp()
  )
  ON CONFLICT (stripe_customer_id) DO NOTHING;

  SELECT l.account_id_snapshot INTO v_link_account
  FROM private.checkout_customer_links l
  WHERE l.stripe_customer_id = p_customer_id;

  IF v_link_account IS DISTINCT FROM p_uid THEN
    RAISE EXCEPTION 'customer_ownership_conflict: stripe_customer_id owned by another account'
      USING ERRCODE = 'unique_violation';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.persist_checkout_customer_link(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.format_checkout_attempt(
  p_row private.checkout_attempts
)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'id', p_row.id,
    'status', p_row.status,
    'offer_type', p_row.offer_type,
    'stripe_customer_id', p_row.stripe_customer_id,
    'stripe_checkout_session_id', p_row.stripe_checkout_session_id,
    'stripe_price_id', p_row.stripe_price_id,
    'currency', p_row.currency,
    'recurring_amount_minor', p_row.recurring_amount_minor,
    'billing_interval', p_row.billing_interval,
    'trial_days', p_row.trial_days,
    'consent_terms_version', p_row.consent_terms_version,
    'consented_at', p_row.consented_at,
    'terms_fingerprint', p_row.terms_fingerprint,
    'provider_idempotency_key', p_row.provider_idempotency_key,
    'replaces_attempt_id', p_row.replaces_attempt_id,
    'reconciliation_conflicting_attempt_id', p_row.reconciliation_conflicting_attempt_id,
    'completed_at', p_row.completed_at,
    'closed_at', p_row.closed_at
  );
$$;

REVOKE ALL ON FUNCTION private.format_checkout_attempt(private.checkout_attempts)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.summarize_checkout_chain_reconciliation(
  p_uid uuid,
  p_attempt_id uuid,
  p_stored_conflict_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_dups jsonb := '[]'::jsonb;
  v_unresolved jsonb := '[]'::jsonb;
  v_primary_id uuid := NULL;
  v_primary_status text := NULL;
  v_primary_session text := NULL;
  v_status text := 'none';
  v_required boolean := FALSE;
  v_stored private.checkout_attempts%ROWTYPE;
BEGIN
  WITH RECURSIVE ancestors(id, replaces_attempt_id) AS (
    SELECT a.id, a.replaces_attempt_id
    FROM private.checkout_attempts a
    WHERE a.id = p_attempt_id
      AND a.user_id = p_uid
    UNION
    SELECT p.id, p.replaces_attempt_id
    FROM private.checkout_attempts p
    JOIN ancestors c ON c.replaces_attempt_id = p.id
    WHERE p.user_id = p_uid
  ),
  chain_root AS (
    SELECT an.id
    FROM ancestors an
    WHERE an.replaces_attempt_id IS NULL
       OR NOT EXISTS (
         SELECT 1
         FROM private.checkout_attempts rp
         WHERE rp.id = an.replaces_attempt_id
           AND rp.user_id = p_uid
       )
    LIMIT 1
  ),
  chain(id) AS (
    SELECT r.id
    FROM chain_root r
    UNION
    SELECT d.id
    FROM private.checkout_attempts d
    JOIN chain c ON d.replaces_attempt_id = c.id
    WHERE d.user_id = p_uid
  ),
  other_rows AS (
    SELECT a.*
    FROM private.checkout_attempts a
    JOIN chain c ON c.id = a.id
    WHERE a.user_id = p_uid
      AND a.id <> p_attempt_id
  )
  SELECT
    COALESCE(
      (
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'attempt_id', o.id,
            'status', o.status,
            'stripe_checkout_session_id', o.stripe_checkout_session_id,
            'completed_at', o.completed_at
          )
          ORDER BY o.completed_at ASC NULLS LAST, o.created_at ASC, o.id ASC
        )
        FROM other_rows o
        WHERE o.status = 'completed'
      ),
      '[]'::jsonb
    ),
    COALESCE(
      (
        SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'attempt_id', o.id,
            'status', o.status,
            'stripe_checkout_session_id', o.stripe_checkout_session_id
          )
          ORDER BY o.created_at ASC, o.id ASC
        )
        FROM other_rows o
        WHERE o.status IN (
          'provider_dispatching',
          'provider_uncertain',
          'session_created',
          'locally_abandoned'
        )
      ),
      '[]'::jsonb
    )
  INTO v_dups, v_unresolved;

  IF pg_catalog.jsonb_array_length(v_dups) > 0 THEN
    v_status := 'duplicate_completed';
    v_required := TRUE;
    v_primary_id := (v_dups->0->>'attempt_id')::uuid;
    v_primary_status := v_dups->0->>'status';
    v_primary_session := v_dups->0->>'stripe_checkout_session_id';
  ELSIF pg_catalog.jsonb_array_length(v_unresolved) > 0 THEN
    v_status := 'unresolved';
    v_required := TRUE;
    v_primary_id := (v_unresolved->0->>'attempt_id')::uuid;
    v_primary_status := v_unresolved->0->>'status';
    v_primary_session := v_unresolved->0->>'stripe_checkout_session_id';
  ELSIF p_stored_conflict_id IS NOT NULL THEN
    SELECT * INTO v_stored
    FROM private.checkout_attempts a
    WHERE a.id = p_stored_conflict_id
      AND a.user_id = p_uid;
    IF FOUND THEN
      v_status := 'resolved';
      v_required := FALSE;
      v_primary_id := v_stored.id;
      v_primary_status := v_stored.status;
      v_primary_session := v_stored.stripe_checkout_session_id;
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'reconciliation_required', v_required,
    'reconciliation_status', v_status,
    'conflicting_attempt_id', v_primary_id,
    'conflicting_attempt_status', v_primary_status,
    'conflicting_session_id', v_primary_session,
    'duplicate_completed_attempts', v_dups,
    'unresolved_dispatched_attempts', v_unresolved
  );
END;
$$;

REVOKE ALL ON FUNCTION private.summarize_checkout_chain_reconciliation(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.guard_checkout_customer_link_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.stripe_customer_id IS DISTINCT FROM OLD.stripe_customer_id
     OR NEW.account_id_snapshot IS DISTINCT FROM OLD.account_id_snapshot
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'checkout_customer_link_immutable: customer ownership links cannot be altered'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.user_id IS NULL AND NEW.user_id IS NOT NULL THEN
    RAISE EXCEPTION 'checkout_customer_link_user_reassign: deleted account linkage cannot be reassigned'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.user_id IS NOT NULL AND NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'checkout_customer_link_user_reassign: customer ownership cannot be transferred'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_checkout_customer_link_immutability()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_checkout_customer_link_immutability ON private.checkout_customer_links;
CREATE TRIGGER trg_guard_checkout_customer_link_immutability
  BEFORE UPDATE ON private.checkout_customer_links
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_checkout_customer_link_immutability();

CREATE OR REPLACE FUNCTION private.guard_checkout_attempt_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.account_id_snapshot IS DISTINCT FROM OLD.account_id_snapshot
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.provider_idempotency_key IS DISTINCT FROM OLD.provider_idempotency_key
     OR NEW.offer_type IS DISTINCT FROM OLD.offer_type
     OR NEW.stripe_price_id IS DISTINCT FROM OLD.stripe_price_id
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.recurring_amount_minor IS DISTINCT FROM OLD.recurring_amount_minor
     OR NEW.billing_interval IS DISTINCT FROM OLD.billing_interval
     OR NEW.trial_days IS DISTINCT FROM OLD.trial_days
     OR NEW.consent_accepted IS DISTINCT FROM OLD.consent_accepted
     OR NEW.consent_terms_version IS DISTINCT FROM OLD.consent_terms_version
     OR NEW.consented_at IS DISTINCT FROM OLD.consented_at
     OR NEW.terms_fingerprint IS DISTINCT FROM OLD.terms_fingerprint
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'checkout_attempt_immutable_field: identity, offer, and consent fields cannot be modified'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.user_id IS NULL AND NEW.user_id IS NOT NULL THEN
    RAISE EXCEPTION 'checkout_attempt_user_reassign: deleted account linkage cannot be reassigned'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.user_id IS NOT NULL AND NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'checkout_attempt_user_reassign: account ownership cannot be transferred'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.stripe_customer_id IS NOT NULL
     AND NEW.stripe_customer_id IS DISTINCT FROM OLD.stripe_customer_id THEN
    RAISE EXCEPTION 'checkout_attempt_customer_immutable: bound Stripe customer cannot be replaced'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.stripe_checkout_session_id IS NOT NULL
     AND NEW.stripe_checkout_session_id IS DISTINCT FROM OLD.stripe_checkout_session_id THEN
    RAISE EXCEPTION 'checkout_attempt_session_immutable: bound Stripe Checkout Session cannot be replaced'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.replaces_attempt_id IS DISTINCT FROM NEW.replaces_attempt_id THEN
    RAISE EXCEPTION 'checkout_attempt_replaces_immutable: replacement lineage cannot be modified'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.reconciliation_conflicting_attempt_id IS NOT NULL
     AND NEW.reconciliation_conflicting_attempt_id IS DISTINCT FROM OLD.reconciliation_conflicting_attempt_id THEN
    RAISE EXCEPTION 'checkout_attempt_reconciliation_immutable: reconciliation conflict link cannot be modified'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status IN ('completed', 'reservation_expired', 'creation_failed', 'provider_canceled', 'superseded_by_completion') THEN
      RAISE EXCEPTION 'checkout_attempt_terminal_immutable: % attempt cannot transition to %', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    ELSIF OLD.status = 'reserved'
      AND NEW.status NOT IN ('provider_dispatching', 'reservation_expired', 'creation_failed', 'provider_canceled', 'superseded_by_completion') THEN
      RAISE EXCEPTION 'checkout_attempt_invalid_transition: reserved -> %', NEW.status
        USING ERRCODE = 'check_violation';
    ELSIF OLD.status IN ('provider_dispatching', 'provider_uncertain')
      AND NEW.status NOT IN ('provider_uncertain', 'session_created', 'completed', 'creation_failed', 'provider_expired', 'provider_canceled') THEN
      RAISE EXCEPTION 'checkout_attempt_invalid_transition: % -> %', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    ELSIF OLD.status = 'session_created'
      AND NEW.status NOT IN ('locally_abandoned', 'completed', 'provider_expired', 'provider_canceled') THEN
      RAISE EXCEPTION 'checkout_attempt_invalid_transition: session_created -> %', NEW.status
        USING ERRCODE = 'check_violation';
    ELSIF OLD.status = 'locally_abandoned'
      AND NEW.status NOT IN ('completed', 'provider_expired', 'provider_canceled') THEN
      RAISE EXCEPTION 'checkout_attempt_invalid_transition: locally_abandoned -> %', NEW.status
        USING ERRCODE = 'check_violation';
    ELSIF OLD.status = 'provider_expired'
      AND NOT (
        NEW.status = 'completed'
        AND (
          (OLD.stripe_checkout_session_id IS NOT NULL AND NEW.stripe_checkout_session_id = OLD.stripe_checkout_session_id)
          OR (OLD.stripe_checkout_session_id IS NULL AND NEW.stripe_checkout_session_id IS NOT NULL)
        )
      ) THEN
      RAISE EXCEPTION 'checkout_attempt_invalid_transition: provider_expired -> %', NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  NEW.updated_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_checkout_attempt_immutability()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_checkout_attempt_immutability ON private.checkout_attempts;
CREATE TRIGGER trg_guard_checkout_attempt_immutability
  BEFORE UPDATE ON private.checkout_attempts
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_checkout_attempt_immutability();

CREATE OR REPLACE FUNCTION private.guard_checkout_request_key_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.attempt_id IS DISTINCT FROM OLD.attempt_id
     OR NEW.account_id_snapshot IS DISTINCT FROM OLD.account_id_snapshot
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.terms_fingerprint IS DISTINCT FROM OLD.terms_fingerprint
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'checkout_request_key_immutable: request key mappings cannot be altered'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.user_id IS NULL AND NEW.user_id IS NOT NULL THEN
    RAISE EXCEPTION 'checkout_request_key_user_reassign: deleted account linkage cannot be reassigned'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.user_id IS NOT NULL AND NEW.user_id IS NOT NULL AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'checkout_request_key_user_reassign: account ownership cannot be transferred'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_checkout_request_key_immutability()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_checkout_request_key_immutability ON private.checkout_attempt_request_keys;
CREATE TRIGGER trg_guard_checkout_request_key_immutability
  BEFORE UPDATE ON private.checkout_attempt_request_keys
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_checkout_request_key_immutability();

CREATE OR REPLACE FUNCTION public.service_reserve_checkout_attempt(
  p_uid uuid,
  p_idempotency_key text,
  p_offer_type text,
  p_stripe_price_id text,
  p_currency text,
  p_recurring_amount_minor integer,
  p_billing_interval text,
  p_trial_days integer,
  p_consent_accepted boolean,
  p_consent_terms_version text,
  p_stripe_customer_id text DEFAULT NULL,
  p_reservation_ttl_seconds integer DEFAULT 1800,
  p_replaces_attempt_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz;
  v_idem_key text;
  v_price_id text;
  v_currency text;
  v_terms_version text;
  v_customer_id text;
  v_customer_res jsonb;
  v_effective_customer text;
  v_fingerprint text;
  v_key_row private.checkout_attempt_request_keys%ROWTYPE;
  v_existing private.checkout_attempts%ROWTYPE;
  v_blocking private.checkout_attempts%ROWTYPE;
  v_replaced private.checkout_attempts%ROWTYPE;
  v_completed_in_chain uuid := NULL;
  v_expire_blocking_id uuid := NULL;
  v_inserted private.checkout_attempts%ROWTYPE;
  v_provider_key text;
  v_is_terminal boolean;
BEGIN
  IF p_uid IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_account');
  END IF;

  IF p_consent_accepted IS DISTINCT FROM TRUE THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'consent_required');
  END IF;

  v_idem_key := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  IF pg_catalog.char_length(v_idem_key) < 8 OR pg_catalog.char_length(v_idem_key) > 128 THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_idempotency_key');
  END IF;

  IF p_offer_type IS NULL OR p_offer_type NOT IN ('trial_14d_to_paid', 'immediate_paid') THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_offer_type');
  END IF;

  IF (p_offer_type = 'trial_14d_to_paid' AND p_trial_days IS DISTINCT FROM 14)
     OR (p_offer_type = 'immediate_paid' AND p_trial_days IS DISTINCT FROM 0) THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_trial_duration');
  END IF;

  v_price_id := pg_catalog.btrim(COALESCE(p_stripe_price_id, ''));
  IF pg_catalog.char_length(v_price_id) = 0 THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_price');
  END IF;

  v_currency := pg_catalog.btrim(COALESCE(p_currency, ''));
  IF v_currency !~ '^[a-z]{3}$' THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_currency');
  END IF;

  IF p_recurring_amount_minor IS NULL OR p_recurring_amount_minor <= 0 THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_amount');
  END IF;

  IF p_billing_interval IS NULL OR p_billing_interval NOT IN ('month', 'year') THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_billing_interval');
  END IF;

  v_terms_version := pg_catalog.btrim(COALESCE(p_consent_terms_version, ''));
  IF pg_catalog.char_length(v_terms_version) < 1 OR pg_catalog.char_length(v_terms_version) > 64 THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_terms_version');
  END IF;

  -- R3-02: Restore original 60-second minimum production reservation TTL.
  IF p_reservation_ttl_seconds IS NULL OR p_reservation_ttl_seconds < 60 OR p_reservation_ttl_seconds > 86400 THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_ttl');
  END IF;

  v_customer_id := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), '');

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('checkout_attempt:' || p_uid::text, 0)
  );

  v_fingerprint := private.checkout_terms_fingerprint(
    p_uid,
    p_offer_type,
    v_price_id,
    v_currency,
    p_recurring_amount_minor,
    p_billing_interval,
    p_trial_days,
    v_terms_version
  );

  SELECT * INTO v_key_row
  FROM private.checkout_attempt_request_keys k
  WHERE k.user_id = p_uid
    AND k.idempotency_key = v_idem_key;

  IF FOUND THEN
    SELECT * INTO v_existing
    FROM private.checkout_attempts a
    WHERE a.id = v_key_row.attempt_id
    FOR UPDATE;

    IF v_key_row.terms_fingerprint IS DISTINCT FROM v_fingerprint
       OR v_existing.terms_fingerprint IS DISTINCT FROM v_fingerprint
       OR v_existing.replaces_attempt_id IS DISTINCT FROM p_replaces_attempt_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'outcome', 'idempotency_terms_mismatch',
        'attempt_id', v_existing.id
      );
    END IF;

    -- Read-only validation: replay must NOT insert a new customer link.
    v_customer_res := private.validate_and_lock_checkout_customer(
      p_uid, v_customer_id, v_existing.stripe_customer_id
    );
    IF v_customer_res->>'outcome' IS DISTINCT FROM 'ok' THEN
      RETURN pg_catalog.jsonb_build_object(
        'outcome', v_customer_res->>'outcome',
        'attempt_id', v_existing.id
      );
    END IF;

    v_now := pg_catalog.clock_timestamp();
    IF v_existing.status = 'reserved' AND v_existing.expires_at <= v_now THEN
      UPDATE private.checkout_attempts
      SET status = 'reservation_expired',
          closed_at = v_now
      WHERE id = v_existing.id
      RETURNING * INTO v_existing;
    END IF;

    v_is_terminal := v_existing.status IN (
      'completed',
      'reservation_expired',
      'creation_failed',
      'provider_expired',
      'provider_canceled',
      'superseded_by_completion'
    );

    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'reused_by_idempotency',
      'terminal', v_is_terminal,
      'attempt', private.format_checkout_attempt(v_existing)
    );
  END IF;

  SELECT * INTO v_blocking
  FROM private.checkout_attempts a
  WHERE a.user_id = p_uid
    AND a.status IN (
      'reserved',
      'provider_dispatching',
      'provider_uncertain',
      'session_created',
      'locally_abandoned'
    )
  FOR UPDATE;

  IF FOUND THEN
    v_now := pg_catalog.clock_timestamp();
    IF v_blocking.status = 'reserved' AND v_blocking.expires_at <= v_now THEN
      -- R5-03: Defer expiration UPDATE until all validations pass inside the accepted write block.
      v_expire_blocking_id := v_blocking.id;
    ELSIF v_blocking.terms_fingerprint = v_fingerprint
      AND v_blocking.replaces_attempt_id IS NOT DISTINCT FROM p_replaces_attempt_id
      AND (
        v_blocking.stripe_customer_id IS NULL
        OR v_customer_id IS NULL
        OR v_blocking.stripe_customer_id = v_customer_id
      ) THEN
      v_customer_res := private.validate_and_lock_checkout_customer(
        p_uid, v_customer_id, v_blocking.stripe_customer_id
      );
      IF v_customer_res->>'outcome' IS DISTINCT FROM 'ok' THEN
        RETURN pg_catalog.jsonb_build_object('outcome', v_customer_res->>'outcome');
      END IF;

      v_now := pg_catalog.clock_timestamp();
      IF v_blocking.status = 'reserved' AND v_blocking.expires_at <= v_now THEN
        v_expire_blocking_id := v_blocking.id;
      ELSE
        INSERT INTO private.checkout_attempt_request_keys (
          attempt_id, user_id, account_id_snapshot, idempotency_key, terms_fingerprint, created_at
        )
        VALUES (
          v_blocking.id, p_uid, p_uid, v_idem_key, v_fingerprint, v_now
        );

        RETURN pg_catalog.jsonb_build_object(
          'outcome', 'reused_open_attempt',
          'terminal', FALSE,
          'attempt', private.format_checkout_attempt(v_blocking)
        );
      END IF;
    ELSE
      RETURN pg_catalog.jsonb_build_object(
        'outcome', 'open_attempt_terms_conflict',
        'open_attempt_id', v_blocking.id,
        'open_attempt_status', v_blocking.status,
        'open_attempt_expires_at', v_blocking.expires_at
      );
    END IF;
  END IF;

  IF p_replaces_attempt_id IS NOT NULL THEN
    SELECT * INTO v_replaced
    FROM private.checkout_attempts a
    WHERE a.id = p_replaces_attempt_id;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('outcome', 'replaced_attempt_not_found');
    END IF;

    IF v_replaced.user_id IS DISTINCT FROM p_uid THEN
      RETURN pg_catalog.jsonb_build_object('outcome', 'replaced_attempt_owner_mismatch');
    END IF;

    IF v_replaced.status NOT IN (
      'provider_expired',
      'provider_canceled',
      'creation_failed',
      'reservation_expired'
    ) AND NOT (
      -- R5A: Allow explicit replacement ONLY for the exact locked reserved row already determined to be elapsed.
      v_replaced.status = 'reserved'
      AND v_expire_blocking_id IS NOT NULL
      AND v_replaced.id = v_expire_blocking_id
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'outcome', 'replaced_attempt_not_replaceable',
        'replaced_attempt_status', v_replaced.status
      );
    END IF;

    IF EXISTS (
      SELECT 1
      FROM private.checkout_attempts s
      WHERE s.replaces_attempt_id = p_replaces_attempt_id
    ) THEN
      RETURN pg_catalog.jsonb_build_object('outcome', 'replaced_attempt_already_replaced');
    END IF;

    -- R5-02: Block new replacements when any attempt in this chain already completed.
    WITH RECURSIVE ancestors(id, replaces_attempt_id) AS (
      SELECT a.id, a.replaces_attempt_id
      FROM private.checkout_attempts a
      WHERE a.id = p_replaces_attempt_id
        AND a.user_id = p_uid
      UNION
      SELECT p.id, p.replaces_attempt_id
      FROM private.checkout_attempts p
      JOIN ancestors c ON c.replaces_attempt_id = p.id
      WHERE p.user_id = p_uid
    ),
    chain_root AS (
      SELECT an.id
      FROM ancestors an
      WHERE an.replaces_attempt_id IS NULL
         OR NOT EXISTS (
           SELECT 1
           FROM private.checkout_attempts rp
           WHERE rp.id = an.replaces_attempt_id
             AND rp.user_id = p_uid
         )
      LIMIT 1
    ),
    chain(id) AS (
      SELECT r.id
      FROM chain_root r
      UNION
      SELECT d.id
      FROM private.checkout_attempts d
      JOIN chain c ON d.replaces_attempt_id = c.id
      WHERE d.user_id = p_uid
    )
    SELECT a.id INTO v_completed_in_chain
    FROM private.checkout_attempts a
    JOIN chain c ON c.id = a.id
    WHERE a.user_id = p_uid
      AND a.status = 'completed'
    ORDER BY a.completed_at ASC NULLS LAST, a.id ASC
    LIMIT 1;

    IF v_completed_in_chain IS NOT NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'outcome', 'replaced_chain_already_completed',
        'completed_attempt_id', v_completed_in_chain
      );
    END IF;
  END IF;

  v_customer_res := private.validate_and_lock_checkout_customer(p_uid, v_customer_id, NULL);
  IF v_customer_res->>'outcome' IS DISTINCT FROM 'ok' THEN
    RETURN pg_catalog.jsonb_build_object('outcome', v_customer_res->>'outcome');
  END IF;
  v_effective_customer := v_customer_res->>'effective_customer_id';

  -- R3-02: Compute creation/TTL timestamps AFTER all blocking locks complete.
  v_now := pg_catalog.clock_timestamp();
  v_provider_key := 'chk_' || pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(p_uid::text || ':' || v_idem_key, 'UTF8')
    ),
    'hex'
  );

  BEGIN
    IF v_expire_blocking_id IS NOT NULL THEN
      UPDATE private.checkout_attempts
      SET status = 'reservation_expired',
          closed_at = v_now
      WHERE id = v_expire_blocking_id
        AND user_id = p_uid
        AND status = 'reserved';
    END IF;

    IF v_customer_id IS NOT NULL THEN
      PERFORM private.persist_checkout_customer_link(p_uid, v_effective_customer);
    END IF;

    INSERT INTO private.checkout_attempts (
      user_id,
      account_id_snapshot,
      idempotency_key,
      provider_idempotency_key,
      offer_type,
      stripe_customer_id,
      stripe_price_id,
      currency,
      recurring_amount_minor,
      billing_interval,
      trial_days,
      consent_accepted,
      consent_terms_version,
      consented_at,
      terms_fingerprint,
      status,
      replaces_attempt_id,
      created_at,
      expires_at,
      updated_at
    )
    VALUES (
      p_uid,
      p_uid,
      v_idem_key,
      v_provider_key,
      p_offer_type,
      v_customer_id,
      v_price_id,
      v_currency,
      p_recurring_amount_minor,
      p_billing_interval,
      p_trial_days,
      TRUE,
      v_terms_version,
      v_now,
      v_fingerprint,
      'reserved',
      p_replaces_attempt_id,
      v_now,
      v_now + pg_catalog.make_interval(secs => p_reservation_ttl_seconds),
      v_now
    )
    RETURNING * INTO v_inserted;

    INSERT INTO private.checkout_attempt_request_keys (
      attempt_id, user_id, account_id_snapshot, idempotency_key, terms_fingerprint, created_at
    )
    VALUES (
      v_inserted.id, p_uid, p_uid, v_idem_key, v_fingerprint, v_now
    );
  EXCEPTION
    WHEN unique_violation THEN
      RETURN pg_catalog.jsonb_build_object('outcome', 'customer_ownership_conflict');
  END;

  RETURN pg_catalog.jsonb_build_object(
    'outcome', 'reserved',
    'terminal', FALSE,
    'attempt', private.format_checkout_attempt(v_inserted)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.service_get_open_checkout_attempt(
  p_uid uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_open private.checkout_attempts%ROWTYPE;
BEGIN
  IF p_uid IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('found', false);
  END IF;

  SELECT * INTO v_open
  FROM private.checkout_attempts a
  WHERE a.user_id = p_uid
    AND a.status IN (
      'reserved',
      'provider_dispatching',
      'provider_uncertain',
      'session_created',
      'locally_abandoned'
    )
    AND (a.status <> 'reserved' OR a.expires_at > v_now)
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('found', false);
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'found', true,
    'attempt', private.format_checkout_attempt(v_open)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.service_mark_checkout_dispatching(
  p_uid uuid,
  p_attempt_id uuid,
  p_stripe_customer_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz;
  v_customer_id text;
  v_customer_res jsonb;
  v_chain_summary jsonb;
  v_attempt private.checkout_attempts%ROWTYPE;
BEGIN
  IF p_uid IS NULL OR p_attempt_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_argument');
  END IF;

  v_customer_id := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), '');

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('checkout_attempt:' || p_uid::text, 0)
  );

  SELECT * INTO v_attempt
  FROM private.checkout_attempts a
  WHERE a.id = p_attempt_id
    AND a.user_id = p_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'attempt_not_found');
  END IF;

  v_customer_res := private.validate_and_lock_checkout_customer(
    p_uid, v_customer_id, v_attempt.stripe_customer_id
  );
  IF v_customer_res->>'outcome' IS DISTINCT FROM 'ok' THEN
    RETURN pg_catalog.jsonb_build_object('outcome', v_customer_res->>'outcome');
  END IF;

  -- R3-02: Evaluate clock_timestamp() AFTER user lock, row lock, and customer lock.
  v_now := pg_catalog.clock_timestamp();

  IF v_attempt.status = 'reserved' AND v_attempt.expires_at <= v_now THEN
    UPDATE private.checkout_attempts
    SET status = 'reservation_expired',
        closed_at = v_now
    WHERE id = v_attempt.id;
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'reservation_expired',
      'attempt_id', v_attempt.id,
      'status', 'reservation_expired'
    );
  END IF;

  IF v_attempt.status = 'provider_dispatching' THEN
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'already_dispatching',
      'attempt_id', v_attempt.id,
      'status', v_attempt.status,
      'provider_idempotency_key', v_attempt.provider_idempotency_key
    );
  END IF;

  IF v_attempt.status <> 'reserved' THEN
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'invalid_transition',
      'attempt_id', v_attempt.id,
      'status', v_attempt.status
    );
  END IF;

  IF v_attempt.replaces_attempt_id IS NOT NULL THEN
    v_chain_summary := private.summarize_checkout_chain_reconciliation(p_uid, v_attempt.id, NULL);
    IF pg_catalog.jsonb_array_length(COALESCE(v_chain_summary->'duplicate_completed_attempts', '[]'::jsonb)) > 0 THEN
      RETURN pg_catalog.jsonb_build_object(
        'outcome', 'replaced_chain_already_completed',
        'completed_attempt_id', (v_chain_summary->'duplicate_completed_attempts'->0->>'attempt_id')::uuid
      );
    END IF;
  END IF;

  BEGIN
    IF v_customer_id IS NOT NULL AND v_attempt.stripe_customer_id IS NULL THEN
      PERFORM private.persist_checkout_customer_link(p_uid, v_customer_id);
    END IF;

    UPDATE private.checkout_attempts
    SET status = 'provider_dispatching',
        dispatch_started_at = v_now,
        stripe_customer_id = COALESCE(stripe_customer_id, v_customer_id)
    WHERE id = v_attempt.id
      AND user_id = p_uid
      AND status = 'reserved'
    RETURNING * INTO v_attempt;
  EXCEPTION
    WHEN unique_violation THEN
      RETURN pg_catalog.jsonb_build_object('outcome', 'customer_ownership_conflict');
  END;

  RETURN pg_catalog.jsonb_build_object(
    'outcome', 'dispatching',
    'attempt_id', v_attempt.id,
    'status', v_attempt.status,
    'provider_idempotency_key', v_attempt.provider_idempotency_key
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.service_bind_checkout_session(
  p_uid uuid,
  p_attempt_id uuid,
  p_stripe_checkout_session_id text,
  p_stripe_customer_id text DEFAULT NULL,
  p_provider_expires_at timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz;
  v_session_id text;
  v_customer_id text;
  v_customer_res jsonb;
  v_attempt private.checkout_attempts%ROWTYPE;
  v_existing_session private.checkout_attempts%ROWTYPE;
BEGIN
  IF p_uid IS NULL OR p_attempt_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_argument');
  END IF;

  v_session_id := pg_catalog.btrim(COALESCE(p_stripe_checkout_session_id, ''));
  IF pg_catalog.char_length(v_session_id) = 0 THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_session_id');
  END IF;

  v_customer_id := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), '');

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('checkout_attempt:' || p_uid::text, 0)
  );

  SELECT * INTO v_attempt
  FROM private.checkout_attempts a
  WHERE a.id = p_attempt_id
    AND a.user_id = p_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'attempt_not_found');
  END IF;

  -- R3-01: Read-only validation before state checks; persist link ONLY inside accepted UPDATE.
  v_customer_res := private.validate_and_lock_checkout_customer(
    p_uid, v_customer_id, v_attempt.stripe_customer_id
  );
  IF v_customer_res->>'outcome' IS DISTINCT FROM 'ok' THEN
    RETURN pg_catalog.jsonb_build_object('outcome', v_customer_res->>'outcome');
  END IF;

  IF v_attempt.status = 'completed' THEN
    IF v_attempt.stripe_checkout_session_id IS DISTINCT FROM v_session_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'outcome', 'attempt_already_bound',
        'attempt_id', v_attempt.id
      );
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'already_completed',
      'attempt_id', v_attempt.id,
      'stripe_checkout_session_id', v_attempt.stripe_checkout_session_id
    );
  END IF;

  IF v_attempt.stripe_checkout_session_id IS NOT NULL THEN
    IF v_attempt.stripe_checkout_session_id = v_session_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'outcome', 'already_bound',
        'attempt_id', v_attempt.id,
        'status', v_attempt.status,
        'stripe_checkout_session_id', v_attempt.stripe_checkout_session_id
      );
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'attempt_already_bound',
      'attempt_id', v_attempt.id
    );
  END IF;

  IF v_attempt.status NOT IN ('provider_dispatching', 'provider_uncertain') THEN
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'attempt_not_bindable',
      'status', v_attempt.status
    );
  END IF;

  SELECT * INTO v_existing_session
  FROM private.checkout_attempts a
  WHERE a.stripe_checkout_session_id = v_session_id;

  IF FOUND AND v_existing_session.id IS DISTINCT FROM v_attempt.id THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'session_conflict');
  END IF;

  v_now := pg_catalog.clock_timestamp();

  BEGIN
    IF v_customer_id IS NOT NULL AND v_attempt.stripe_customer_id IS NULL THEN
      PERFORM private.persist_checkout_customer_link(p_uid, v_customer_id);
    END IF;

    UPDATE private.checkout_attempts
    SET stripe_checkout_session_id = v_session_id,
        stripe_customer_id = COALESCE(stripe_customer_id, v_customer_id),
        status = 'session_created',
        session_bound_at = v_now,
        expires_at = CASE
          WHEN p_provider_expires_at IS NOT NULL AND p_provider_expires_at > created_at
            THEN p_provider_expires_at
          ELSE expires_at
        END
    WHERE id = v_attempt.id
      AND user_id = p_uid
      AND status IN ('provider_dispatching', 'provider_uncertain')
      AND stripe_checkout_session_id IS NULL;
  EXCEPTION
    WHEN unique_violation THEN
      RETURN pg_catalog.jsonb_build_object('outcome', 'session_conflict');
  END;

  RETURN pg_catalog.jsonb_build_object(
    'outcome', 'bound',
    'attempt_id', v_attempt.id,
    'status', 'session_created',
    'stripe_checkout_session_id', v_session_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.service_complete_checkout_attempt(
  p_uid uuid,
  p_stripe_checkout_session_id text,
  p_stripe_customer_id text DEFAULT NULL,
  p_completed_at timestamptz DEFAULT NULL,
  p_attempt_id uuid DEFAULT NULL,
  p_provider_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz;
  v_effective_completed_at timestamptz;
  v_session_id text;
  v_customer_id text;
  v_customer_res jsonb;
  v_provider_key text;
  v_sess_id_cand uuid;
  v_sess_uid_cand uuid;
  v_has_session boolean := FALSE;
  v_att_id_cand uuid;
  v_att_uid_cand uuid;
  v_has_attempt boolean := FALSE;
  v_prov_id_cand uuid;
  v_prov_uid_cand uuid;
  v_has_provider boolean := FALSE;
  v_target_id uuid;
  v_target_uid uuid;
  v_attempt private.checkout_attempts%ROWTYPE;
  v_conflict private.checkout_attempts%ROWTYPE;
  v_reconcile_id uuid := NULL;
  v_reconcile_required boolean := FALSE;
  v_reconcile_status text := 'none';
  v_superseded_id uuid := NULL;
BEGIN
  IF p_uid IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_account');
  END IF;

  v_session_id := pg_catalog.btrim(COALESCE(p_stripe_checkout_session_id, ''));
  IF pg_catalog.char_length(v_session_id) = 0 THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_session_id');
  END IF;

  v_customer_id := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), '');
  v_provider_key := NULLIF(pg_catalog.btrim(COALESCE(p_provider_idempotency_key, '')), '');

  -- Phase 1: Resolve all supplied identifiers READ-ONLY (no FOR UPDATE row locks)
  -- to avoid reversed cross-account row locking.
  SELECT a.id, a.user_id INTO v_sess_id_cand, v_sess_uid_cand
  FROM private.checkout_attempts a
  WHERE a.stripe_checkout_session_id = v_session_id;
  v_has_session := FOUND;

  IF p_attempt_id IS NOT NULL THEN
    SELECT a.id, a.user_id INTO v_att_id_cand, v_att_uid_cand
    FROM private.checkout_attempts a
    WHERE a.id = p_attempt_id;
    v_has_attempt := FOUND;
    IF NOT v_has_attempt THEN
      RETURN pg_catalog.jsonb_build_object('outcome', 'attempt_not_found');
    END IF;
  END IF;

  IF v_provider_key IS NOT NULL THEN
    SELECT a.id, a.user_id INTO v_prov_id_cand, v_prov_uid_cand
    FROM private.checkout_attempts a
    WHERE a.provider_idempotency_key = v_provider_key;
    v_has_provider := FOUND;
    IF NOT v_has_provider THEN
      RETURN pg_catalog.jsonb_build_object('outcome', 'provider_key_not_found');
    END IF;
  END IF;

  IF v_has_attempt AND v_has_provider AND v_att_id_cand IS DISTINCT FROM v_prov_id_cand THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'identifier_conflict');
  END IF;
  IF v_has_session AND v_has_attempt AND v_sess_id_cand IS DISTINCT FROM v_att_id_cand THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'identifier_conflict');
  END IF;
  IF v_has_session AND v_has_provider AND v_sess_id_cand IS DISTINCT FROM v_prov_id_cand THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'identifier_conflict');
  END IF;

  IF v_has_session THEN
    v_target_id := v_sess_id_cand;
    v_target_uid := v_sess_uid_cand;
  ELSIF v_has_attempt THEN
    v_target_id := v_att_id_cand;
    v_target_uid := v_att_uid_cand;
  ELSIF v_has_provider THEN
    v_target_id := v_prov_id_cand;
    v_target_uid := v_prov_uid_cand;
  ELSE
    RETURN pg_catalog.jsonb_build_object('outcome', 'session_not_found');
  END IF;

  IF v_target_uid IS DISTINCT FROM p_uid THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'session_owner_mismatch');
  END IF;

  -- Phase 2: Acquire per-user lock and lock ONLY the agreed owned row, then revalidate.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('checkout_attempt:' || p_uid::text, 0)
  );

  SELECT * INTO v_attempt
  FROM private.checkout_attempts a
  WHERE a.id = v_target_id
    AND a.user_id = p_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'attempt_not_found');
  END IF;

  IF v_provider_key IS NOT NULL AND v_attempt.provider_idempotency_key IS DISTINCT FROM v_provider_key THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'identifier_conflict');
  END IF;

  IF v_attempt.stripe_checkout_session_id IS NOT NULL
     AND v_attempt.stripe_checkout_session_id IS DISTINCT FROM v_session_id THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'session_mismatch');
  END IF;

  v_customer_res := private.validate_and_lock_checkout_customer(
    p_uid, v_customer_id, v_attempt.stripe_customer_id
  );
  IF v_customer_res->>'outcome' IS DISTINCT FROM 'ok' THEN
    RETURN pg_catalog.jsonb_build_object('outcome', v_customer_res->>'outcome');
  END IF;

  -- R5-01: Live multi-attempt chain reconciliation summary on already_completed replays.
  IF v_attempt.status = 'completed' THEN
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'already_completed',
      'attempt_id', v_attempt.id,
      'completed_at', v_attempt.completed_at
    ) || private.summarize_checkout_chain_reconciliation(
      p_uid,
      v_attempt.id,
      v_attempt.reconciliation_conflicting_attempt_id
    );
  END IF;

  IF v_attempt.status NOT IN (
    'provider_dispatching',
    'provider_uncertain',
    'session_created',
    'locally_abandoned',
    'provider_expired'
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'invalid_transition',
      'status', v_attempt.status
    );
  END IF;

  -- Walk the full account-owned replacement chain: find root via ancestors, then
  -- walk all descendants from root. Each recursive CTE contains exactly one
  -- self-reference (PostgreSQL 15+ compatible). Locks chain rows in id order.
  WITH RECURSIVE ancestors(id, replaces_attempt_id) AS (
    SELECT a.id, a.replaces_attempt_id
    FROM private.checkout_attempts a
    WHERE a.id = v_attempt.id
      AND a.user_id = p_uid
    UNION
    SELECT p.id, p.replaces_attempt_id
    FROM private.checkout_attempts p
    JOIN ancestors c ON c.replaces_attempt_id = p.id
    WHERE p.user_id = p_uid
  ),
  chain_root AS (
    SELECT an.id
    FROM ancestors an
    WHERE an.replaces_attempt_id IS NULL
       OR NOT EXISTS (
         SELECT 1
         FROM private.checkout_attempts rp
         WHERE rp.id = an.replaces_attempt_id
           AND rp.user_id = p_uid
       )
    LIMIT 1
  ),
  chain(id) AS (
    SELECT r.id
    FROM chain_root r
    UNION
    SELECT d.id
    FROM private.checkout_attempts d
    JOIN chain c ON d.replaces_attempt_id = c.id
    WHERE d.user_id = p_uid
  ),
  locked_chain AS (
    SELECT a.*
    FROM private.checkout_attempts a
    JOIN chain c ON c.id = a.id
    WHERE a.user_id = p_uid
      AND a.id <> v_attempt.id
    ORDER BY a.id
    FOR UPDATE OF a
  )
  SELECT * INTO v_conflict
  FROM locked_chain lc
  WHERE lc.status IN (
    'completed',
    'reserved',
    'provider_dispatching',
    'provider_uncertain',
    'session_created',
    'locally_abandoned'
  )
  ORDER BY
    CASE
      WHEN lc.status = 'completed' THEN 1
      WHEN lc.status IN ('provider_dispatching', 'provider_uncertain', 'session_created', 'locally_abandoned') THEN 2
      ELSE 3
    END,
    lc.id
  LIMIT 1;

  IF FOUND THEN
    IF v_conflict.status = 'completed' THEN
      v_reconcile_id := v_conflict.id;
      v_reconcile_required := TRUE;
      v_reconcile_status := 'duplicate_completed';
    ELSIF v_conflict.status <> 'reserved' THEN
      v_reconcile_id := v_conflict.id;
      v_reconcile_required := TRUE;
      v_reconcile_status := 'unresolved';
    END IF;
  END IF;

  v_now := pg_catalog.clock_timestamp();
  v_effective_completed_at := COALESCE(p_completed_at, v_now);

  BEGIN
    IF v_customer_id IS NOT NULL AND v_attempt.stripe_customer_id IS NULL THEN
      PERFORM private.persist_checkout_customer_link(p_uid, v_customer_id);
    END IF;

    UPDATE private.checkout_attempts
    SET status = 'completed',
        stripe_checkout_session_id = COALESCE(stripe_checkout_session_id, v_session_id),
        session_bound_at = COALESCE(session_bound_at, v_now),
        stripe_customer_id = COALESCE(stripe_customer_id, v_customer_id),
        reconciliation_conflicting_attempt_id = v_reconcile_id,
        completed_at = v_effective_completed_at,
        closed_at = NULL
    WHERE id = v_attempt.id
      AND user_id = p_uid;

    IF v_reconcile_status = 'duplicate_completed'
       AND v_conflict.reconciliation_conflicting_attempt_id IS NULL THEN
      UPDATE private.checkout_attempts
      SET reconciliation_conflicting_attempt_id = v_attempt.id
      WHERE id = v_conflict.id
        AND user_id = p_uid
        AND reconciliation_conflicting_attempt_id IS NULL;
    END IF;

    IF v_reconcile_id IS NULL AND v_conflict.id IS NOT NULL AND v_conflict.status = 'reserved' THEN
      UPDATE private.checkout_attempts
      SET status = 'superseded_by_completion',
          closed_at = v_now
      WHERE id = v_conflict.id;
      v_superseded_id := v_conflict.id;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      RETURN pg_catalog.jsonb_build_object('outcome', 'session_conflict');
  END;

  RETURN pg_catalog.jsonb_build_object(
    'outcome', 'completed',
    'attempt_id', v_attempt.id,
    'status', 'completed',
    'completed_at', v_effective_completed_at,
    'superseded_attempt_id', v_superseded_id
  ) || private.summarize_checkout_chain_reconciliation(
    p_uid,
    v_attempt.id,
    v_reconcile_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.service_transition_checkout_attempt(
  p_uid uuid,
  p_attempt_id uuid,
  p_expected_status text,
  p_target_status text,
  p_expected_session_id text DEFAULT NULL,
  p_stripe_customer_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz;
  v_expected_session text;
  v_customer_id text;
  v_customer_res jsonb;
  v_attempt private.checkout_attempts%ROWTYPE;
BEGIN
  IF p_uid IS NULL OR p_attempt_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_argument');
  END IF;

  IF p_expected_status IS NULL OR p_expected_status NOT IN (
    'reserved',
    'provider_dispatching',
    'provider_uncertain',
    'session_created',
    'locally_abandoned',
    'reservation_expired',
    'creation_failed',
    'provider_expired',
    'provider_canceled',
    'superseded_by_completion',
    'completed'
  ) THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_expected_status');
  END IF;

  IF p_target_status IS NULL OR p_target_status NOT IN (
    'provider_uncertain',
    'locally_abandoned',
    'reservation_expired',
    'creation_failed',
    'provider_expired',
    'provider_canceled'
  ) THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'invalid_target_status');
  END IF;

  v_expected_session := NULLIF(pg_catalog.btrim(COALESCE(p_expected_session_id, '')), '');
  v_customer_id := NULLIF(pg_catalog.btrim(COALESCE(p_stripe_customer_id, '')), '');

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('checkout_attempt:' || p_uid::text, 0)
  );

  SELECT * INTO v_attempt
  FROM private.checkout_attempts a
  WHERE a.id = p_attempt_id
    AND a.user_id = p_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'attempt_not_found');
  END IF;

  -- R3-01: Read-only validation before state checks; persist link ONLY inside accepted UPDATE.
  v_customer_res := private.validate_and_lock_checkout_customer(
    p_uid, v_customer_id, v_attempt.stripe_customer_id
  );
  IF v_customer_res->>'outcome' IS DISTINCT FROM 'ok' THEN
    RETURN pg_catalog.jsonb_build_object('outcome', v_customer_res->>'outcome');
  END IF;

  IF v_attempt.stripe_checkout_session_id IS NOT NULL
     AND p_target_status IN ('locally_abandoned', 'provider_expired', 'provider_canceled')
     AND v_expected_session IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'session_mismatch');
  END IF;

  IF v_expected_session IS NOT NULL
     AND v_attempt.stripe_checkout_session_id IS NOT NULL
     AND v_attempt.stripe_checkout_session_id IS DISTINCT FROM v_expected_session THEN
    RETURN pg_catalog.jsonb_build_object('outcome', 'session_mismatch');
  END IF;

  IF v_attempt.status = 'completed' THEN
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'already_completed',
      'attempt_id', v_attempt.id,
      'status', v_attempt.status
    );
  END IF;

  IF v_attempt.status IN ('reservation_expired', 'creation_failed', 'provider_expired', 'provider_canceled', 'superseded_by_completion') THEN
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'already_closed',
      'attempt_id', v_attempt.id,
      'status', v_attempt.status
    );
  END IF;

  IF v_attempt.status IS DISTINCT FROM p_expected_status THEN
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'stale_status',
      'attempt_id', v_attempt.id,
      'current_status', v_attempt.status
    );
  END IF;

  IF v_attempt.status = p_target_status THEN
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'already_in_status',
      'attempt_id', v_attempt.id,
      'status', v_attempt.status
    );
  END IF;

  -- R3-02: Evaluate clock_timestamp() AFTER user lock, row lock, and customer lock.
  v_now := pg_catalog.clock_timestamp();

  IF p_target_status = 'reservation_expired' AND v_attempt.expires_at > v_now THEN
    RETURN pg_catalog.jsonb_build_object(
      'outcome', 'not_yet_expired',
      'attempt_id', v_attempt.id,
      'expires_at', v_attempt.expires_at
    );
  END IF;

  BEGIN
    IF v_customer_id IS NOT NULL AND v_attempt.stripe_customer_id IS NULL THEN
      PERFORM private.persist_checkout_customer_link(p_uid, v_customer_id);
    END IF;

    UPDATE private.checkout_attempts
    SET status = p_target_status,
        stripe_customer_id = COALESCE(stripe_customer_id, v_customer_id),
        stripe_checkout_session_id = CASE
          WHEN stripe_checkout_session_id IS NULL
               AND v_expected_session IS NOT NULL
               AND p_target_status IN ('provider_expired', 'provider_canceled')
            THEN v_expected_session
          ELSE stripe_checkout_session_id
        END,
        session_bound_at = CASE
          WHEN session_bound_at IS NULL
               AND v_expected_session IS NOT NULL
               AND p_target_status IN ('provider_expired', 'provider_canceled')
            THEN v_now
          ELSE session_bound_at
        END,
        closed_at = CASE
          WHEN p_target_status IN ('reservation_expired', 'creation_failed', 'provider_expired', 'provider_canceled')
            THEN v_now
          ELSE NULL
        END
    WHERE id = v_attempt.id
      AND user_id = p_uid
      AND status = p_expected_status;
  EXCEPTION
    WHEN check_violation THEN
      RETURN pg_catalog.jsonb_build_object(
        'outcome', 'invalid_transition',
        'attempt_id', v_attempt.id,
        'status', v_attempt.status
      );
    WHEN unique_violation THEN
      RETURN pg_catalog.jsonb_build_object('outcome', 'session_conflict');
  END;

  RETURN pg_catalog.jsonb_build_object(
    'outcome', 'transitioned',
    'attempt_id', v_attempt.id,
    'status', p_target_status
  );
END;
$$;

DO $$
DECLARE
  v_fn text;
  v_service_fns text[] := ARRAY[
    'public.service_reserve_checkout_attempt(uuid, text, text, text, text, integer, text, integer, boolean, text, text, integer, uuid)',
    'public.service_get_open_checkout_attempt(uuid)',
    'public.service_mark_checkout_dispatching(uuid, uuid, text)',
    'public.service_bind_checkout_session(uuid, uuid, text, text, timestamptz)',
    'public.service_complete_checkout_attempt(uuid, text, text, timestamptz, uuid, text)',
    'public.service_transition_checkout_attempt(uuid, uuid, text, text, text, text)'
  ];
BEGIN
  FOREACH v_fn IN ARRAY v_service_fns LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || v_fn || ' FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION ' || v_fn || ' TO service_role';
  END LOOP;
END;
$$;
