-- 0120 open sign-up behind its flag, and what a new admin skipped of the first-run wizard
-- (T-0205: TEN-8, TEN-9, USR-4, USR-7). Runs as ob_owner. Expand only.
--
-- A sign-up is an email and nothing else until its link was opened: no user and no workspace. One row
-- per email; it goes when the workspace is made, or 24 hours after its link was made. The worker makes
-- the token just before it mails the link and only its SHA-256 is stored, as for an invite. Every
-- function says no while the platform flag `public_signup` is off.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE app.signups (
  email text NOT NULL PRIMARY KEY
    CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254 AND email LIKE '_%@_%'),
  requested_at timestamptz NOT NULL,
  -- A mail is still to be sent; after five tries it is given up.
  mail_due boolean NOT NULL DEFAULT true,
  tries bigint NOT NULL DEFAULT 0 CHECK (tries >= 0),
  token_hash bytea UNIQUE CHECK (octet_length(token_hash) = 32),
  expires_at timestamptz,
  CONSTRAINT signups_link CHECK ((token_hash IS NULL) = (expires_at IS NULL))
);
-- One row per request, for the caps. The key is an HMAC of the email, as for a password reset.
CREATE TABLE app.signup_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('request', 'complete')),
  key bytea,
  ip inet NOT NULL,
  attempted_at timestamptz NOT NULL,
  allowed boolean NOT NULL
);
CREATE INDEX signup_attempts_at ON app.signup_attempts (attempted_at);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['signups', 'signup_attempts'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON app.%I TO ob_owner USING (true) WITH CHECK (true)',
                   t || '_definer_only', t);
    EXECUTE format('REVOKE ALL ON app.%I FROM PUBLIC, ob_app, ob_tenant_rw', t);
  END LOOP;
END
$$;

CREATE FUNCTION app.signup_open() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce((SELECT s.value = 'true'::jsonb FROM app.platform_settings s
                    WHERE s.key = 'public_signup'), false)
$$;

-- Counts one attempt and says 'closed', 'ok' or 'capped'. In an hour: 3 requests per email and 10 per
-- address; 10 completions per email and 30 per address. In a day: 100 mails for the whole platform
-- ('global_capped': the caller logs it). An allowed request stores the email, whoever it belongs to,
-- so the answer and the work are the same for a known and an unknown one. A link that was mailed
-- before works until the next one is made.
CREATE FUNCTION app.signup_allow(p_kind text, p_key bytea, p_email text, p_ip inet, p_now timestamptz)
  RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  addr inet := app.counter_ip(p_ip);
  per_key bigint := CASE p_kind WHEN 'request' THEN 3 ELSE 10 END;
  per_ip bigint := CASE p_kind WHEN 'request' THEN 10 ELSE 30 END;
  verdict text := 'ok';
BEGIN
  IF NOT app.signup_open() THEN
    RETURN 'closed';
  END IF;
  -- One at a time, so requests at the same moment cannot all pass the same count.
  PERFORM pg_advisory_xact_lock(hashtext('app.signup_allow'));
  IF (SELECT count(*) FROM app.signup_attempts a
       WHERE a.allowed AND a.kind = p_kind AND a.key = p_key
         AND a.attempted_at > p_now - interval '1 hour') >= per_key
     OR (SELECT count(*) FROM app.signup_attempts a
          WHERE a.allowed AND a.kind = p_kind AND a.ip = addr
            AND a.attempted_at > p_now - interval '1 hour') >= per_ip
  THEN
    verdict := 'capped';
  ELSIF p_kind = 'request' AND (SELECT count(*) FROM app.signup_attempts a
                                 WHERE a.allowed AND a.kind = 'request'
                                   AND a.attempted_at > p_now - interval '24 hours') >= 100
  THEN
    verdict := 'global_capped';
  END IF;
  INSERT INTO app.signup_attempts (kind, key, ip, attempted_at, allowed)
    VALUES (p_kind, p_key, addr, p_now, verdict = 'ok');
  IF p_kind = 'request' AND verdict = 'ok' THEN
    INSERT INTO app.signups (email, requested_at) VALUES (p_email, p_now)
      ON CONFLICT (email) DO UPDATE
        SET requested_at = excluded.requested_at, mail_due = true, tries = 0;
  END IF;
  RETURN verdict;
END
$$;

-- ---- The worker: the mails, every minute -----------------------------------------------------------

-- The emails that wait for a link, oldest first; and what is past its time goes, flag on or off.
CREATE FUNCTION app.signup_mails_due(p_now timestamptz, p_limit bigint)
  RETURNS TABLE (email text)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM app.signup_attempts a WHERE a.attempted_at < p_now - interval '24 hours';
  DELETE FROM app.signups s
   WHERE greatest(s.expires_at, s.requested_at + interval '24 hours') < p_now;
  RETURN QUERY
    SELECT s.email FROM app.signups s
     WHERE app.signup_open() AND s.mail_due AND s.tries < 5
     ORDER BY s.requested_at LIMIT p_limit;
END
$$;

-- Stores the link that is about to be mailed; it replaces the one before. False: nothing waits.
CREATE FUNCTION app.signup_link(p_email text, p_token bytea, p_now timestamptz) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE app.signups s
     SET token_hash = p_token, expires_at = p_now + interval '24 hours', tries = s.tries + 1
   WHERE s.email = p_email AND s.mail_due AND app.signup_open();
  RETURN FOUND;
END
$$;

-- The mail with this link went out. One asked for meanwhile is still to be sent.
CREATE FUNCTION app.signup_mailed(p_email text, p_token bytea) RETURNS void
  LANGUAGE sql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE app.signups s SET mail_due = false
   WHERE s.email = p_email AND s.token_hash = p_token AND s.tries > 0
$$;

-- ---- The link --------------------------------------------------------------------------------------

-- Only the holder of the link is told whether its email has a sign-in.
CREATE FUNCTION app.signup_find(p_token bytea, p_now timestamptz)
  RETURNS TABLE (email text, user_exists boolean, expires_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  s app.signups%ROWTYPE;
BEGIN
  SELECT * INTO s FROM app.signups x WHERE x.token_hash = p_token AND x.expires_at > p_now;
  IF NOT FOUND OR NOT app.signup_open() THEN
    RETURN;
  END IF;
  PERFORM set_config('app.auth_email', s.email, true);
  email := s.email;
  user_exists := EXISTS (SELECT 1 FROM app.users u WHERE u.email = s.email);
  expires_at := s.expires_at;
  PERFORM set_config('app.auth_email', '', true);
  RETURN NEXT;
END
$$;

-- Makes the workspace and its first admin, once per link. With p_hash the caller saw a new person and
-- checked no password: an email that has a sign-in by now gets no row, and the link still works.
-- Without it the caller has checked the password of p_user, and only that person may join.
CREATE FUNCTION app.signup_complete(p_token bytea, p_workspace uuid, p_workspace_name text,
                                    p_user uuid, p_user_name text, p_hash text, p_now timestamptz)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  s app.signups%ROWTYPE;
  uid uuid;
  made boolean := false;
BEGIN
  SELECT * INTO s FROM app.signups x
   WHERE x.token_hash = p_token AND x.expires_at > p_now FOR UPDATE;
  IF NOT FOUND OR NOT app.signup_open() THEN
    RETURN false;
  END IF;
  -- From here, only the new workspace and this email are in reach.
  PERFORM set_config('app.workspace_id', p_workspace::text, true);
  PERFORM set_config('app.auth_email', s.email, true);
  SELECT u.id INTO uid FROM app.users u WHERE u.email = s.email;
  -- A sign-up only ever makes a workspace: it never joins one that has people already.
  IF EXISTS (SELECT 1 FROM app.memberships m WHERE m.workspace_id = p_workspace) THEN
    RAISE EXCEPTION 'the workspace is there already' USING ERRCODE = 'unique_violation';
  END IF;
  IF p_hash IS NOT NULL AND uid IS NULL THEN
    INSERT INTO app.users (id, email, name) VALUES (p_user, s.email, p_user_name);
    PERFORM app.auth_password_set(p_user, p_hash, p_now);
    made := true;
  ELSIF p_hash IS NULL AND uid = p_user THEN
    made := true;
  END IF;
  IF made THEN
    INSERT INTO app.workspaces (id, name) VALUES (p_workspace, p_workspace_name);
    INSERT INTO app.memberships (workspace_id, user_id, role) VALUES (p_workspace, p_user, 'admin');
    DELETE FROM app.signups x WHERE x.email = s.email;
  END IF;
  PERFORM set_config('app.workspace_id', '', true);
  PERFORM set_config('app.auth_email', '', true);
  RETURN made;
END
$$;

REVOKE ALL ON FUNCTION
  app.signup_open(),
  app.signup_allow(text, bytea, text, inet, timestamptz),
  app.signup_mails_due(timestamptz, bigint),
  app.signup_link(text, bytea, timestamptz),
  app.signup_mailed(text, bytea),
  app.signup_find(bytea, timestamptz),
  app.signup_complete(bytea, uuid, text, uuid, text, text, timestamptz)
  FROM PUBLIC;
-- Web only (ADR-051).
GRANT EXECUTE ON FUNCTION
  app.signup_open(),
  app.signup_allow(text, bytea, text, inet, timestamptz),
  app.signup_find(bytea, timestamptz),
  app.signup_complete(bytea, uuid, text, uuid, text, text, timestamptz)
  TO ob_auth;
GRANT EXECUTE ON FUNCTION
  app.signup_mails_due(timestamptz, bigint),
  app.signup_link(text, bytea, timestamptz),
  app.signup_mailed(text, bytea)
  TO ob_worker;

-- ---- The first-run wizard (TEN-9) ------------------------------------------------------------------

-- The steps an admin skipped. A step is done when the real thing exists, which is never stored.
ALTER TABLE app.workspaces ADD COLUMN setup_skipped text[] NOT NULL DEFAULT '{}';
ALTER TABLE app.workspaces ADD CONSTRAINT workspaces_setup_skipped
  CHECK (setup_skipped <@ ARRAY['mfa', 'companies', 'channels', 'carriers', 'users']) NOT VALID;
GRANT UPDATE (setup_skipped) ON app.workspaces TO ob_app;
