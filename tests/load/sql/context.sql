-- What k6 must know about the big workspace, as JSON. The quantities are the stock targets (on
-- hand less reserved, no buffer), so a website that reports them shows no difference (FA-16).
-- Variable: website_skus.
WITH big AS (SELECT '10ad7e57-0000-4000-8000-000000000001'::uuid AS id),
     days AS (SELECT (now() AT TIME ZONE 'Europe/London')::date - 1 AS last)
SELECT json_build_object(
         'company_id', (SELECT c.id FROM app.companies c, big WHERE c.workspace_id = big.id
                         ORDER BY c.legal_name LIMIT 1),
         'from', days.last - 364, 'to', days.last, 'quarter_from', days.last - 89,
         'products', (SELECT json_agg(json_build_object('sku', p.sku,
                                                        'quantity', p.on_hand - p.reserved)
                                      ORDER BY p.sku)
                        FROM (SELECT s.sku, l.on_hand, l.reserved
                                FROM app.master_skus s
                                JOIN app.stock_levels l ON l.workspace_id = s.workspace_id
                                                       AND l.master_sku_id = s.id
                                JOIN big ON big.id = s.workspace_id
                               ORDER BY s.sku LIMIT :website_skus) p))
  FROM days;
