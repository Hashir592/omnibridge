-- 0124 the sign-up counter under a flood (TEN-8, SEC-2, CAP-3; S5-20261226-03). A refused request
-- stores no row and takes no lock, so what is counted stays as small as the caps. Only a request for
-- a link, which counts for the whole platform, waits for the platform-wide lock; using a link waits
-- for others from its address or on its email only. The caps are those of 0120. Runs as ob_owner.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- 'closed', 'ok', 'capped' or 'global_capped', as signup_allow answers. It only reads.
CREATE FUNCTION app.signup_verdict(p_kind text, p_key bytea, p_ip inet, p_now timestamptz)
  RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  per_key bigint := CASE p_kind WHEN 'request' THEN 3 ELSE 10 END;
  per_ip bigint := CASE p_kind WHEN 'request' THEN 10 ELSE 30 END;
BEGIN
  IF (SELECT count(*) FROM app.signup_attempts a
       WHERE a.allowed AND a.kind = p_kind AND a.key = p_key
         AND a.attempted_at > p_now - interval '1 hour') >= per_key
     OR (SELECT count(*) FROM app.signup_attempts a
          WHERE a.allowed AND a.kind = p_kind AND a.ip = p_ip
            AND a.attempted_at > p_now - interval '1 hour') >= per_ip
  THEN
    RETURN 'capped';
  END IF;
  IF p_kind = 'request' AND (SELECT count(*) FROM app.signup_attempts a
                              WHERE a.allowed AND a.kind = 'request'
                                AND a.attempted_at > p_now - interval '24 hours') >= 100
  THEN
    RETURN 'global_capped';
  END IF;
  RETURN 'ok';
END
$$;
REVOKE ALL ON FUNCTION app.signup_verdict(text, bytea, inet, timestamptz) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.signup_allow(p_kind text, p_key bytea, p_email text, p_ip inet,
                                            p_now timestamptz)
  RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  addr inet := app.counter_ip(p_ip);
  verdict text;
BEGIN
  IF NOT app.signup_open() THEN
    RETURN 'closed';
  END IF;
  -- A flood stops here: over a cap already, whatever the others do meanwhile.
  verdict := app.signup_verdict(p_kind, p_key, addr, p_now);
  IF verdict <> 'ok' THEN
    RETURN verdict;
  END IF;
  -- One at a time, so requests at the same moment cannot all pass the same count. The address always
  -- comes before the email, so two never wait for each other.
  IF p_kind = 'request' THEN
    PERFORM pg_advisory_xact_lock(hashtext('app.signup_allow'));
  ELSE
    PERFORM pg_advisory_xact_lock(hashtext('app.signup_allow.ip'), hashtext(addr::text));
    IF p_key IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(hashtext('app.signup_allow.key'), hashtext(encode(p_key, 'hex')));
    END IF;
  END IF;
  verdict := app.signup_verdict(p_kind, p_key, addr, p_now);
  IF verdict <> 'ok' THEN
    RETURN verdict;
  END IF;
  INSERT INTO app.signup_attempts (kind, key, ip, attempted_at, allowed)
    VALUES (p_kind, p_key, addr, p_now, true);
  IF p_kind = 'request' THEN
    INSERT INTO app.signups (email, requested_at) VALUES (p_email, p_now)
      ON CONFLICT (email) DO UPDATE
        SET requested_at = excluded.requested_at, mail_due = true, tries = 0;
  END IF;
  RETURN verdict;
END
$$;
