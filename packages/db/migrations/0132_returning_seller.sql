-- 0132 a seller account that was deleted and is connected again (T-2106: AMZ-13, EBAY-11, VAT-1,
-- FEE-1, PRF-1). Runs as ob_owner.
--
-- The deletion keeps the orders, VAT and money records by law, under an account that says no more
-- whose it was. The same seller comes back as a new account and is read 90 days back, so the same
-- orders and money would be stored, and counted, a second time. An order number that both accounts
-- have proves they are one seller (AD-6 uses the same proof): the kept records then become the new
-- account's, and every later read finds them there. Nothing else is proof, and nothing is kept for it.
--
-- Until now no record could change its account, and none still can: only app.account_rejoin does it,
-- as ob_owner. The previous app version never calls it, so its guards work as before.

SET LOCAL lock_timeout = '1s';
SET LOCAL statement_timeout = '30s';

-- True only inside app.account_rejoin: the setting alone does nothing for the app's own roles.
CREATE FUNCTION app.account_rejoining() RETURNS boolean
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, pg_temp
AS $$ SELECT current_user = 'ob_owner' AND current_setting('app.account_rejoin', true) = 'on' $$;
REVOKE ALL ON FUNCTION app.account_rejoining() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.account_rejoining() TO ob_tenant_rw;

-- An eBay account that a termination covers is one being deleted (0101). Web stores orders too.
GRANT EXECUTE ON FUNCTION app.ebay_termination_started() TO ob_app;

-- The guards of 0048, 0100, 0102 and 0111, each as it was but for that one exception.
CREATE OR REPLACE TRIGGER orders_fixed BEFORE UPDATE ON app.orders
  FOR EACH ROW WHEN (NOT app.account_rejoining()) EXECUTE FUNCTION app.orders_fixed();
CREATE OR REPLACE TRIGGER channel_entries_facts BEFORE UPDATE ON app.channel_entries
  FOR EACH ROW WHEN (NOT app.account_rejoining()) EXECUTE FUNCTION app.channel_entries_facts();
CREATE OR REPLACE TRIGGER channel_entries_period
  BEFORE INSERT OR UPDATE OR DELETE ON app.channel_entries
  FOR EACH ROW WHEN (NOT app.account_rejoining())
  EXECUTE FUNCTION app.finance_period_guard('period_date', 'payout_ref');
CREATE OR REPLACE TRIGGER channel_invoice_vat_a_stays BEFORE UPDATE ON app.channel_invoice_vat
  FOR EACH ROW
  WHEN ((OLD.workspace_id, OLD.channel_account_id, OLD.month, OLD.company_id)
        IS DISTINCT FROM (NEW.workspace_id, NEW.channel_account_id, NEW.month, NEW.company_id)
        AND NOT app.account_rejoining())
  EXECUTE FUNCTION app.channel_invoice_vat_stays();
CREATE OR REPLACE TRIGGER channel_invoice_vat_period
  BEFORE INSERT OR UPDATE OR DELETE ON app.channel_invoice_vat
  FOR EACH ROW WHEN (NOT app.account_rejoining())
  EXECUTE FUNCTION app.channel_invoice_vat_period();
CREATE OR REPLACE TRIGGER channel_vat_settings_period
  BEFORE INSERT OR UPDATE OR DELETE ON app.channel_vat_settings
  FOR EACH ROW WHEN (NOT app.account_rejoining())
  EXECUTE FUNCTION app.channel_vat_settings_period();

-- p_order_refs: order numbers the channel has just given for p_new. Null when p_old has none of
-- them (any more); otherwise the rows moved per table. One company and one channel only.
CREATE FUNCTION app.account_rejoin(p_old uuid, p_new uuid, p_order_refs text[]) RETURNS jsonb
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  company uuid;
  n bigint;
  moved jsonb := '{}'::jsonb;
BEGIN
  -- Locked, so that of two runs at once the second one finds nothing left to move.
  SELECT o.company_id INTO company
    FROM app.channel_accounts o
    JOIN app.channel_accounts c
      ON c.workspace_id = o.workspace_id AND c.company_id = o.company_id AND c.provider = o.provider
    LEFT JOIN app.amazon_accounts a
      ON a.workspace_id = o.workspace_id AND a.channel_account_id = o.id
   WHERE o.workspace_id = workspace AND o.id = p_old AND c.id = p_new AND p_old <> p_new
     AND o.provider IN ('amazon', 'ebay')
     AND (o.archived_at IS NOT NULL OR a.deleted_at IS NOT NULL)
     AND c.archived_at IS NULL
     AND EXISTS (SELECT 1 FROM app.account_deletions d
                  WHERE d.workspace_id = o.workspace_id AND d.channel_account_id = o.id)
     FOR UPDATE OF o;
  IF company IS NULL THEN
    RAISE EXCEPTION 'account_rejoin needs a deleted account and one in use, of one company and channel'
      USING ERRCODE = 'OBS01';
  END IF;
  PERFORM 1 FROM app.orders o
    WHERE o.workspace_id = workspace AND o.channel_account_id = p_old
      AND o.external_order_id = ANY (p_order_refs);
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- No VAT period of the company is filed while its records move.
  PERFORM pg_advisory_xact_lock_shared(app.finance_lock_key(company));
  PERFORM set_config('app.account_rejoin', 'on', true);

  -- The buyer's record is named after the account (one per order). An order that never had one takes
  -- the new account's name, so that a record made from now on is found when it has to go (DEL-1).
  UPDATE app.orders o
     SET channel_account_id = p_new,
         pii_subject = CASE WHEN o.pii_ref IS NULL THEN p_new::text || ':' || o.external_order_id
                            ELSE o.pii_subject END
   WHERE o.workspace_id = workspace AND o.channel_account_id = p_old
     AND NOT EXISTS (SELECT 1 FROM app.orders x
                      WHERE x.workspace_id = workspace AND x.channel_account_id = p_new
                        AND x.external_order_id = o.external_order_id);
  GET DIAGNOSTICS n = ROW_COUNT;
  moved := moved || jsonb_build_object('orders', n);

  -- CAT-6: a line follows to the new account's listing of its SKU: the old one is ended and mapped to
  -- nothing. Without one yet, a line still without its cost waits for it as any new line does, and
  -- one that has it keeps the old listing until then, as its stock still has to leave.
  UPDATE app.order_lines l SET listing_id = li.id
    FROM app.orders o, app.listings was
    LEFT JOIN app.listings li
      ON li.workspace_id = was.workspace_id AND li.channel_account_id = p_new
     AND li.external_sku = was.external_sku
   WHERE l.workspace_id = workspace AND o.workspace_id = workspace AND o.id = l.order_id
     AND o.channel_account_id = p_new
     AND was.workspace_id = workspace AND was.id = l.listing_id AND was.channel_account_id = p_old
     AND (li.id IS NOT NULL OR l.vat_type IS NULL);

  -- Money the new account was read before its orders: the kept row stands, as it may be in a filed
  -- period, and the copy goes, unless a part of it is in one. The account is then read from its
  -- first day again, which puts right what the kept rows do not have yet.
  DELETE FROM app.channel_entries e
   WHERE e.workspace_id = workspace AND e.channel_account_id = p_new
     AND EXISTS (SELECT 1 FROM app.channel_entries k
                  WHERE k.workspace_id = workspace AND k.channel_account_id = p_old
                    AND k.transaction_ref = e.transaction_ref)
     AND NOT EXISTS (SELECT 1 FROM app.channel_entries x
                       JOIN app.vat_filings f
                         ON f.workspace_id = x.workspace_id AND f.company_id = x.company_id
                        AND f.unlocked_at IS NULL
                        AND x.period_date BETWEEN f.period_from AND f.period_to
                      WHERE x.workspace_id = workspace AND x.channel_account_id = p_new
                        AND x.transaction_ref = e.transaction_ref);
  UPDATE app.channel_entries e SET channel_account_id = p_new
   WHERE e.workspace_id = workspace AND e.channel_account_id = p_old
     AND NOT EXISTS (SELECT 1 FROM app.channel_entries x
                      WHERE x.workspace_id = workspace AND x.channel_account_id = p_new
                        AND x.transaction_ref = e.transaction_ref);
  GET DIAGNOSTICS n = ROW_COUNT;
  moved := moved || jsonb_build_object('channel_entries', n);
  DELETE FROM app.channel_finance_reads r
   WHERE r.workspace_id = workspace AND r.channel_account_id = p_new;

  -- A payout both have: the new account's is the newer reading.
  DELETE FROM app.channel_payouts p
   WHERE p.workspace_id = workspace AND p.channel_account_id = p_old
     AND EXISTS (SELECT 1 FROM app.channel_payouts x
                  WHERE x.workspace_id = workspace AND x.channel_account_id = p_new
                    AND x.payout_ref = p.payout_ref);
  UPDATE app.channel_payouts p SET channel_account_id = p_new
   WHERE p.workspace_id = workspace AND p.channel_account_id = p_old;
  GET DIAGNOSTICS n = ROW_COUNT;
  moved := moved || jsonb_build_object('channel_payouts', n);

  -- ADR-112 (5): a month's invoice total. One entered for the new account since is the later word,
  -- but in a filed month both were filed, and both stay where they are.
  DELETE FROM app.channel_invoice_vat v
   WHERE v.workspace_id = workspace AND v.channel_account_id = p_old
     AND EXISTS (SELECT 1 FROM app.channel_invoice_vat x
                  WHERE x.workspace_id = workspace AND x.channel_account_id = p_new
                    AND x.month = v.month)
     AND NOT EXISTS (SELECT 1 FROM app.vat_filings f
                      WHERE f.workspace_id = workspace AND f.company_id = v.company_id
                        AND f.unlocked_at IS NULL
                        AND (v.month + interval '1 month' - interval '1 day')::date
                            BETWEEN f.period_from AND f.period_to);
  UPDATE app.channel_invoice_vat v SET channel_account_id = p_new
   WHERE v.workspace_id = workspace AND v.channel_account_id = p_old
     AND NOT EXISTS (SELECT 1 FROM app.channel_invoice_vat x
                      WHERE x.workspace_id = workspace AND x.channel_account_id = p_new
                        AND x.month = v.month);
  GET DIAGNOSTICS n = ROW_COUNT;
  moved := moved || jsonb_build_object('channel_invoice_vat', n);

  -- FIN-5: who accounts for the VAT goes by an order's tax point, so without the old settings the
  -- moved sales would count another way. The new account's own setting holds from its day on.
  UPDATE app.channel_vat_settings s SET channel_account_id = p_new
   WHERE s.workspace_id = workspace AND s.channel_account_id = p_old
     AND NOT EXISTS (SELECT 1 FROM app.channel_vat_settings x
                      WHERE x.workspace_id = workspace AND x.channel_account_id = p_new
                        AND x.from_day <= s.from_day);
  GET DIAGNOSTICS n = ROW_COUNT;
  moved := moved || jsonb_build_object('channel_vat_settings', n);

  -- AD-6: a profile whose adverts the old payouts paid for knows them under the new account too.
  INSERT INTO app.ads_profile_sellers (workspace_id, profile_id, amazon_account_id, company_id)
  SELECT p.workspace_id, p.id, p_new, p.company_id FROM app.ads_profiles p
   WHERE p.workspace_id = workspace AND p.company_id = company
     AND (p.amazon_account_id = p_old
          OR EXISTS (SELECT 1 FROM app.ads_profile_sellers s
                      WHERE s.workspace_id = workspace AND s.profile_id = p.id
                        AND s.amazon_account_id = p_old))
  ON CONFLICT DO NOTHING;

  PERFORM set_config('app.account_rejoin', '', true);
  RETURN moved;
END
$$;
REVOKE ALL ON FUNCTION app.account_rejoin(uuid, uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.account_rejoin(uuid, uuid, text[]) TO ob_worker;
