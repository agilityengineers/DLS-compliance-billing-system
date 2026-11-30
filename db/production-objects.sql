-- MANUAL PRODUCTION REPAIR: review before running in Production SQL console.
-- Existing history is a new integrity baseline, NOT proof of past integrity.
-- Run the entire file together. No migration journal entries are modified.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = public, pg_catalog;
LOCK TABLE public.audit_log IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.audit_log WHERE seq IS NULL)
     OR EXISTS (SELECT seq FROM public.audit_log GROUP BY seq HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Invalid audit sequence; repair aborted';
  END IF;
  IF EXISTS (SELECT 1 FROM public.audit_log WHERE hash IS NULL)
     AND EXISTS (SELECT 1 FROM public.audit_log WHERE hash IS NOT NULL) THEN
    RAISE EXCEPTION 'Mixed chained and unchained history; manual investigation required';
  END IF;
  IF EXISTS (SELECT 1 FROM public.audit_log WHERE hash IS NULL AND prev_hash IS NOT NULL) THEN
    RAISE EXCEPTION 'Unexpected partial chain; repair aborted';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION audit_log_digest(
  p_prev text,
  p_seq bigint,
  p_id uuid,
  p_created_at timestamptz,
  p_org_id uuid,
  p_actor uuid,
  p_impersonating uuid,
  p_action text,
  p_target_type text,
  p_target_id text,
  p_details jsonb,
  p_ip text
) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(
    sha256(
      convert_to(
        concat_ws(
          E'\x1f',
          coalesce(p_prev, ''),
          p_seq::text,
          p_id::text,
          to_char(p_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
          coalesce(p_org_id::text, ''),
          coalesce(p_actor::text, ''),
          coalesce(p_impersonating::text, ''),
          p_action,
          p_target_type,
          coalesce(p_target_id, ''),
          coalesce(p_details::text, ''),
          coalesce(p_ip, '')
        ),
        'UTF8'
      )
    ),
    'hex'
  );
$$;

-- Link every new row to the current tip of the chain.
CREATE OR REPLACE FUNCTION audit_log_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_prev text;
BEGIN
  -- One writer at a time: two concurrent inserts must not both link to the
  -- same predecessor and leave a fork.
  PERFORM pg_advisory_xact_lock(hashtext('audit_log_chain')::bigint);
  -- Re-draw the sequence under the lock so chain order and seq order agree
  -- even when transactions commit out of the order they started in. Gaps in
  -- seq are expected and harmless.
  NEW.seq := nextval(pg_get_serial_sequence('audit_log', 'seq'));
  SELECT hash INTO v_prev FROM audit_log ORDER BY seq DESC LIMIT 1;
  NEW.prev_hash := v_prev;
  NEW.hash := audit_log_digest(
    v_prev, NEW.seq, NEW.id, NEW.created_at, NEW.org_id, NEW.actor_user_id,
    NEW.impersonating_user_id, NEW.action, NEW.target_type, NEW.target_id,
    NEW.details, NEW.ip
  );
  RETURN NEW;
END;
$$;

-- Chain the rows that already exist (bootstrap and anything logged so far).
DO $$
DECLARE
  r record;
  v_prev text := NULL;
  v_hash text;
BEGIN
  IF EXISTS (SELECT 1 FROM public.audit_log WHERE hash IS NOT NULL) THEN
    RETURN; -- Existing chains must be verified, never rewritten.
  END IF;
  FOR r IN SELECT * FROM audit_log ORDER BY seq LOOP
    v_hash := audit_log_digest(
      v_prev, r.seq, r.id, r.created_at, r.org_id, r.actor_user_id,
      r.impersonating_user_id, r.action, r.target_type, r.target_id, r.details, r.ip
    );
    UPDATE audit_log SET prev_hash = v_prev, hash = v_hash WHERE id = r.id;
    v_prev := v_hash;
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS trg_audit_log_chain ON audit_log;
CREATE TRIGGER trg_audit_log_chain
  BEFORE INSERT ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_chain();

-- Append-only, enforced by the database rather than by convention. A future
-- migration that genuinely must rewrite history has to drop this trigger,
-- which is itself a reviewable act — and the chain would still show the edit.
CREATE OR REPLACE FUNCTION audit_log_no_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only (attempted %)', TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_log_no_rewrite ON audit_log;
CREATE TRIGGER trg_audit_log_no_rewrite
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_no_rewrite();

-- Walk the chain and report the first break. `p_from_seq` verifies only the
-- tail, which is what the scheduled job does on a large log; the row it
-- starts from is trusted as given.
CREATE OR REPLACE FUNCTION audit_log_verify(p_from_seq bigint DEFAULT NULL)
RETURNS TABLE(
  checked bigint,
  ok boolean,
  first_bad_seq bigint,
  first_bad_id uuid,
  last_seq bigint,
  last_hash text
) LANGUAGE plpgsql STABLE AS $$
DECLARE
  r record;
  v_prev text := NULL;
  v_expected text;
  v_started boolean := (p_from_seq IS NULL);
BEGIN
  checked := 0;
  ok := true;
  FOR r IN SELECT * FROM audit_log ORDER BY seq LOOP
    IF NOT v_started THEN
      IF r.seq >= p_from_seq THEN
        v_started := true;
        v_prev := r.prev_hash;  -- trust the starting point, check from here on
      ELSE
        CONTINUE;
      END IF;
    END IF;
    v_expected := audit_log_digest(
      v_prev, r.seq, r.id, r.created_at, r.org_id, r.actor_user_id,
      r.impersonating_user_id, r.action, r.target_type, r.target_id, r.details, r.ip
    );
    checked := checked + 1;
    IF ok AND (r.hash IS DISTINCT FROM v_expected OR r.prev_hash IS DISTINCT FROM v_prev) THEN
      ok := false;
      first_bad_seq := r.seq;
      first_bad_id := r.id;
    END IF;
    v_prev := r.hash;
    last_seq := r.seq;
    last_hash := r.hash;
  END LOOP;
  RETURN NEXT;
END;
$$;

-- Also reject TRUNCATE, which row-level DELETE triggers do not intercept.
DROP TRIGGER IF EXISTS trg_audit_log_no_truncate ON public.audit_log;
CREATE TRIGGER trg_audit_log_no_truncate BEFORE TRUNCATE ON public.audit_log
FOR EACH STATEMENT EXECUTE FUNCTION public.audit_log_no_rewrite();
DO $$
BEGIN
  IF NOT (SELECT ok FROM public.audit_log_verify()) THEN
    RAISE EXCEPTION 'Existing chain failed verification; transaction rolled back';
  END IF;
END $$;
-- Prevent a stale sequence from issuing values below the existing chain tip.
SELECT setval(pg_get_serial_sequence('public.audit_log', 'seq'),
  GREATEST(COALESCE((SELECT max(seq) FROM public.audit_log), 1),
    nextval(pg_get_serial_sequence('public.audit_log', 'seq'))), true);
SELECT current_timestamp AS baseline_verified_at, checked, ok, last_seq, last_hash
FROM public.audit_log_verify();
COMMIT;

-- Read-only verification after COMMIT:
SELECT * FROM public.audit_log_verify();
SELECT tgname, tgenabled FROM pg_trigger
WHERE tgrelid = 'public.audit_log'::regclass AND NOT tgisinternal ORDER BY tgname;
