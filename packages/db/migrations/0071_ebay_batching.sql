-- 0071: batching when the eBay budget is tight (T-1503, PS-040 6, EBAY-8, RL-2, INV-8). Expand
-- only: one new function. The stock engine asks how much of today's budget of an API is spent,
-- so past half it joins an account's stock changes into one waiting write (one call) rather
-- than one write each. Counts only, no tenant data; the table stays definer-only.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '5s';

CREATE FUNCTION app.ebay_budget_used(p_api text, p_day date)
  RETURNS TABLE (calls bigint, cap bigint)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT b.calls, b.cap FROM app.ebay_budget_daily b WHERE b.api = p_api AND b.day = p_day
$$;
REVOKE ALL ON FUNCTION app.ebay_budget_used(text, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ebay_budget_used(text, date) TO ob_tenant_rw;
