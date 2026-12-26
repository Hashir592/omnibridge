-- Stock pushes of the load test that are not finished yet.
SELECT count(*) FROM app.outbound_writes
 WHERE workspace_id = '10ad7e57-0000-4000-8000-000000000001' AND state IN ('pending', 'sending')
   AND operation = 'website.stock_push';
