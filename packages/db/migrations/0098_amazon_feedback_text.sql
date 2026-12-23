-- 0098 an erasure request also clears the comment on Amazon feedback (T-1806, ADR-111; HLT-6, DEL-4).
-- Expand only: a nullable column and a new function.
--
-- * amazon_feedback.text_removed_at: the comment went with the buyer of its order, so no later report
--   brings it back. The stars and the date stay (PRD 7.3).

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE app.amazon_feedback ADD COLUMN text_removed_at timestamptz;
-- 0099 validates it.
ALTER TABLE app.amazon_feedback ADD CONSTRAINT amazon_feedback_text_removed
  CHECK (text_removed_at IS NULL OR comment IS NULL) NOT VALID;

-- Clears the comment of the feedback on these buyers' orders, in the current workspace. A rating that
-- never had words is not marked: nothing of it was removed. Runs as the caller; a restore runs it
-- again.
CREATE FUNCTION app.amazon_feedback_remove_text(p_refs uuid[], p_at timestamptz) RETURNS bigint
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  n bigint;
BEGIN
  UPDATE app.amazon_feedback f SET comment = NULL, text_removed_at = p_at
    FROM app.orders o
   WHERE o.workspace_id = workspace AND o.pii_ref = ANY (p_refs)
     AND f.workspace_id = workspace AND f.channel_account_id = o.channel_account_id
     AND f.order_ref = o.external_order_id AND f.comment IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION app.amazon_feedback_remove_text(uuid[], timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.amazon_feedback_remove_text(uuid[], timestamptz) TO ob_tenant_rw;
