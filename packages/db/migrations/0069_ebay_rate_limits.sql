-- 0069: eBay's own rate limits, read hourly (EBAY-8, T-1501), and the daily caps they set
-- (F-M07-T0702-02). Expand only: a new table and functions; ebay_budget_reserve is replaced in
-- place with the same signature, so the previous app version keeps working.
--
-- * app.ebay_rate_limits: what getRateLimits (the app's, no account) and getUserRateLimits (per
--   account) last said. Not tenant data in the app's rows; an account's rows carry its workspace.
--   Reached through the definers only, like app.ebay_budget_daily.
-- * The app read is claimed once an hour app-wide, so many workspaces' jobs make one call.
-- * A reservation can lower a day's stored cap but never raise it; only the hourly read sets it.

SET LOCAL lock_timeout = '1s';

CREATE TABLE app.ebay_rate_limits (
  -- 'app' for getRateLimits, else the channel account's id (getUserRateLimits).
  scope_key text NOT NULL CHECK (scope_key = 'app' OR scope_key ~ '^[0-9a-f-]{36}$'),
  workspace_id uuid REFERENCES app.workspaces (id),
  channel_account_id uuid,
  api_context text NOT NULL CHECK (char_length(api_context) BETWEEN 1 AND 100),
  api_name text NOT NULL CHECK (char_length(api_name) BETWEEN 1 AND 100),
  resource text NOT NULL CHECK (char_length(resource) BETWEEN 1 AND 200),
  time_window_s integer NOT NULL CHECK (time_window_s >= 0),
  "limit" bigint NOT NULL CHECK ("limit" >= 0),
  remaining bigint NOT NULL CHECK (remaining >= 0),
  reset_at timestamptz NOT NULL,
  read_at timestamptz NOT NULL,
  PRIMARY KEY (scope_key, api_context, api_name, resource, time_window_s),
  CONSTRAINT ebay_rate_limits_scope CHECK (
    (scope_key = 'app') = (workspace_id IS NULL AND channel_account_id IS NULL)),
  CONSTRAINT ebay_rate_limits_account_fk FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES app.channel_accounts (workspace_id, id) ON DELETE CASCADE
);
ALTER TABLE app.ebay_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ebay_rate_limits FORCE ROW LEVEL SECURITY;
CREATE POLICY ebay_rate_limits_definer_only ON app.ebay_rate_limits TO ob_owner
  USING (true) WITH CHECK (true);
REVOKE ALL ON app.ebay_rate_limits FROM PUBLIC, ob_tenant_rw;

-- When the app's own limits were last claimed for reading (one row).
CREATE TABLE app.ebay_rate_limit_reads (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  claimed_at timestamptz NOT NULL
);
ALTER TABLE app.ebay_rate_limit_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ebay_rate_limit_reads FORCE ROW LEVEL SECURITY;
CREATE POLICY ebay_rate_limit_reads_definer_only ON app.ebay_rate_limit_reads TO ob_owner
  USING (true) WITH CHECK (true);
REVOKE ALL ON app.ebay_rate_limit_reads FROM PUBLIC, ob_tenant_rw;

-- Replaces one scope's rows with what eBay said. p_account NULL is the app's own; otherwise the
-- account must be one of the caller's workspace (its tenant rules apply inside).
CREATE FUNCTION app.ebay_rate_limits_store(p_account uuid, p_rows jsonb, p_now timestamptz)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ws uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  scope text := coalesce(p_account::text, 'app');
BEGIN
  IF ws IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) > 2000 THEN
    RAISE EXCEPTION 'ebay_rate_limits_store: bad arguments' USING ERRCODE = '22023';
  END IF;
  IF p_account IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM app.channel_accounts a
        WHERE a.workspace_id = ws AND a.id = p_account AND a.provider = 'ebay') THEN
    RAISE EXCEPTION 'ebay_rate_limits_store: not an eBay account of this workspace'
      USING ERRCODE = '42501';
  END IF;
  DELETE FROM app.ebay_rate_limits WHERE scope_key = scope;
  INSERT INTO app.ebay_rate_limits AS l (scope_key, workspace_id, channel_account_id, api_context,
                                        api_name, resource, time_window_s, "limit", remaining,
                                        reset_at, read_at)
  -- eBay may report one resource under several API versions: one row each, the smallest limit.
  SELECT DISTINCT ON (r->>'api_context', r->>'api_name', r->>'resource',
                      (r->>'time_window_s')::int)
         scope, CASE WHEN p_account IS NULL THEN NULL ELSE ws END, p_account,
         r->>'api_context', r->>'api_name', r->>'resource', (r->>'time_window_s')::int,
         (r->>'limit')::bigint, (r->>'remaining')::bigint, (r->>'reset_at')::timestamptz, p_now
    FROM jsonb_array_elements(p_rows) r
   ORDER BY r->>'api_context', r->>'api_name', r->>'resource', (r->>'time_window_s')::int,
            (r->>'limit')::bigint
  ON CONFLICT (scope_key, api_context, api_name, resource, time_window_s) DO UPDATE
    SET "limit" = excluded."limit", remaining = excluded.remaining, reset_at = excluded.reset_at,
        read_at = excluded.read_at;
END
$$;

-- True for the one caller an hour that reads the app's own limits.
CREATE FUNCTION app.ebay_rate_limits_claim(p_now timestamptz)
  RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  got boolean;
BEGIN
  INSERT INTO app.ebay_rate_limit_reads AS r (id, claimed_at) VALUES (true, p_now)
  ON CONFLICT (id) DO UPDATE SET claimed_at = excluded.claimed_at
    WHERE r.claimed_at <= p_now - interval '50 minutes'
  RETURNING true INTO got;
  RETURN coalesce(got, false);
END
$$;

-- F-M07-T0702-02: the day's caps per API from eBay's own figures (the hourly read only).
CREATE FUNCTION app.ebay_budget_set_caps(p_day date, p_caps jsonb, p_now timestamptz)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF jsonb_typeof(p_caps) <> 'object' THEN
    RAISE EXCEPTION 'ebay_budget_set_caps: bad arguments' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.ebay_budget_daily AS b (api, day, calls, cap, updated_at)
  SELECT c.key, p_day, 0, (c.value)::text::bigint, p_now
    FROM jsonb_each(p_caps) c
   WHERE (c.value)::text::bigint > 0
  ON CONFLICT (api, day) DO UPDATE SET cap = excluded.cap, updated_at = excluded.updated_at;
END
$$;

-- As 0039, except that a reservation's cap only ever lowers the stored one (F-M07-T0702-02): two
-- workers with different constants, or a stale one, can no longer raise the day's limit.
CREATE OR REPLACE FUNCTION app.ebay_budget_reserve(p_account uuid, p_api text, p_day date,
                                                   p_n bigint, p_cap bigint, p_percent int,
                                                   p_now timestamptz)
  RETURNS TABLE (reserved boolean, calls bigint, cap bigint)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ws uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  after bigint;
  stored bigint;
BEGIN
  IF ws IS NULL OR p_n < 1 OR p_cap < 1 OR p_percent NOT IN (80, 95) THEN
    RAISE EXCEPTION 'ebay_budget_reserve: bad arguments' USING ERRCODE = '22023';
  END IF;
  INSERT INTO app.ebay_budget_daily AS b (api, day, calls, cap, updated_at)
    VALUES (p_api, p_day, 0, p_cap, p_now)
  ON CONFLICT (api, day) DO UPDATE SET cap = excluded.cap
    WHERE b.cap > excluded.cap;
  UPDATE app.ebay_budget_daily b SET calls = b.calls + p_n, updated_at = p_now
   WHERE b.api = p_api AND b.day = p_day AND (b.calls + p_n) * 100 <= b.cap * p_percent
  RETURNING b.calls, b.cap INTO after, stored;
  IF after IS NULL THEN
    RETURN QUERY SELECT false, b.calls, b.cap FROM app.ebay_budget_daily b
                  WHERE b.api = p_api AND b.day = p_day;
    RETURN;
  END IF;
  INSERT INTO app.api_usage_daily AS u (workspace_id, channel_account_id, provider, api, day,
                                       calls, cap, updated_at)
    VALUES (ws, p_account, 'ebay', p_api, p_day, p_n, stored, p_now)
  ON CONFLICT (workspace_id, channel_account_id, provider, api, day)
    DO UPDATE SET calls = u.calls + excluded.calls, cap = excluded.cap, updated_at = p_now;
  RETURN QUERY SELECT true, after, stored;
END
$$;

-- The console's view (EBAY-8): API names and counts only (PLAT-3).
CREATE FUNCTION app.console_ebay_rate_limits(p_user uuid)
  RETURNS TABLE (channel_account_id uuid, api_context text, api_name text, resource text,
                 "limit" bigint, remaining bigint, reset_at timestamptz, time_window_s integer,
                 read_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM app.console_require(p_user);
  RETURN QUERY SELECT l.channel_account_id, l.api_context, l.api_name, l.resource, l."limit",
                      l.remaining, l.reset_at, l.time_window_s, l.read_at
                 FROM app.ebay_rate_limits l
                ORDER BY l.channel_account_id NULLS FIRST, l.api_context, l.api_name, l.resource,
                         l.time_window_s
                LIMIT 5000;
END
$$;

REVOKE ALL ON FUNCTION app.ebay_rate_limits_store(uuid, jsonb, timestamptz),
                       app.ebay_rate_limits_claim(timestamptz),
                       app.ebay_budget_set_caps(date, jsonb, timestamptz),
                       app.console_ebay_rate_limits(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ebay_rate_limits_store(uuid, jsonb, timestamptz),
                          app.ebay_rate_limits_claim(timestamptz),
                          app.ebay_budget_set_caps(date, jsonb, timestamptz) TO ob_tenant_rw;
GRANT EXECUTE ON FUNCTION app.console_ebay_rate_limits(uuid) TO ob_auth;
