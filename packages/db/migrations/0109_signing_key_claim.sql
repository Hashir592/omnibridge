-- 0109 eBay's signing key: one run makes it, and its end is known (T-1704: EBAY-6, ADR-116 2).
-- ebay_signing_key_waiting stays for the app version before this one.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.ebay_signing_key_requests ADD COLUMN claimed_at timestamptz;

-- Two workers at once would have eBay make two keys. A claim whose worker died ends after 10 minutes.
CREATE FUNCTION app.ebay_signing_key_claim(p_now timestamptz) RETURNS uuid
  LANGUAGE sql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE app.ebay_signing_key_requests r SET claimed_at = p_now
   WHERE r.state = 'waiting'
     AND (r.claimed_at IS NULL OR r.claimed_at <= p_now - interval '10 minutes')
  RETURNING r.id
$$;

CREATE FUNCTION app.ebay_signing_key_expires() RETURNS timestamptz
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.expires_at FROM app.app_secrets s
   WHERE s.name = 'ebay.signing_key' AND s.slot = 'current'
$$;

REVOKE ALL ON FUNCTION app.ebay_signing_key_claim(timestamptz), app.ebay_signing_key_expires()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ebay_signing_key_claim(timestamptz), app.ebay_signing_key_expires()
  TO ob_worker;
