-- What the database says after the run, as JSON (DatabaseFacts in measurements.ts).
--
-- CAP-5: a sale of the run is a `reserve` movement of a website order's line. Each push it asked
-- for is linked to it. A newer push takes the place of one that still waits, so the time counts to
-- the first push of that listing that was sent and is not older. Not sent is not on time.
-- Variable: seconds, how long a push may take.
WITH big AS (SELECT '10ad7e57-0000-4000-8000-000000000001'::uuid AS id),
sale AS (
  SELECT m.workspace_id, m.id, m.created_at
    FROM app.stock_movements m
    JOIN big ON big.id = m.workspace_id
    JOIN app.listings l ON l.workspace_id = m.workspace_id AND l.id = m.listing_id
   WHERE m.kind = 'reserve' AND m.source_kind = 'order_line' AND l.provider = 'website'),
push AS (
  SELECT s.id, s.created_at,
         (SELECT min(w.sent_at)
            FROM app.listing_writes later
            JOIN app.outbound_writes w ON w.workspace_id = later.workspace_id
                                      AND w.id = later.outbound_write_id
           WHERE later.workspace_id = s.workspace_id AND later.listing_id = asked.listing_id
             AND later.created_at >= asked.created_at AND w.state = 'sent') AS sent_at
    FROM sale s
    JOIN app.movement_pushes mp ON mp.workspace_id = s.workspace_id AND mp.movement_id = s.id
    JOIN app.listing_writes asked ON asked.workspace_id = mp.workspace_id
                                 AND asked.outbound_write_id = mp.outbound_write_id)
SELECT json_build_object(
  'workspaces', (SELECT count(*) FROM app.workspaces
                  WHERE id BETWEEN '10ad7e57-0000-4000-8000-000000000000'
                               AND '10ad7e57-0000-4000-8000-ffffffffffff'),
  'accounts', (SELECT count(*) FROM app.channel_accounts
                WHERE workspace_id BETWEEN '10ad7e57-0000-4000-8000-000000000000'
                                       AND '10ad7e57-0000-4000-8000-ffffffffffff'),
  'skus', (SELECT count(*) FROM app.master_skus JOIN big ON big.id = workspace_id),
  'listings', (SELECT count(*) FROM app.listings JOIN big ON big.id = workspace_id
                WHERE provider <> 'website'),
  'year_orders', (SELECT count(*) FROM app.orders JOIN big ON big.id = workspace_id
                   WHERE provider <> 'website'),
  'website_orders', (SELECT count(*) FROM app.orders JOIN big ON big.id = workspace_id
                      WHERE provider = 'website'),
  'pushes', (SELECT count(*) FROM push),
  'pushes_on_time', (SELECT count(*) FROM push
                      WHERE sent_at <= created_at + :seconds * interval '1 second'),
  'sales_without_push', (SELECT count(*) FROM sale s
                          WHERE NOT EXISTS (SELECT 1 FROM push p WHERE p.id = s.id)));
