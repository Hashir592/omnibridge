-- What db-main holds before the load test writes anything: own, dev seed, other workspaces, and
-- credentials that are not for the mocks. host-guard.ts decides.
SELECT count(*) FILTER (WHERE id BETWEEN '10ad7e57-0000-4000-8000-000000000000'
                                     AND '10ad7e57-0000-4000-8000-ffffffffffff'),
       count(*) FILTER (WHERE id = '5eed0000-0000-4000-8000-000000000001'),
       count(*) FILTER (WHERE id NOT BETWEEN '10ad7e57-0000-4000-8000-000000000000'
                                         AND '10ad7e57-0000-4000-8000-ffffffffffff'
                          AND id <> '5eed0000-0000-4000-8000-000000000001'),
       (SELECT count(*) FROM app.credentials WHERE environment <> 'mock')
  FROM app.workspaces;
