# Runbook: load test (T-2101, PRD 9.1)

**Goal:** show that OmniBridge is fast enough at its design size, before real data goes in. All data is made up. Provider calls go to `provider-mocks` only.

## What it measures

| ID | What | Pass |
|---|---|---|
| CAP-2 | 20 orders a minute, signed, through the website route, for the whole run. The seeded year holds 20,000 orders a week. | Every order stored, none refused |
| CAP-3 | 100 workspaces, 1,000 channel accounts, 500 users at work, each with a session of their own | All there, and each page they open: p95 under 1 s |
| CAP-4 | 50,000 Master SKUs and 200,000 listings in one workspace | All there |
| CAP-5 | Stock pushes after a sale, read from the database (sale → sent) | 95% within 2 minutes |
| CAP-7 | Every list and dashboard of the big workspace: orders (filter, search, last page, detail), stock, SKUs, listings, finance, Home, forecast, notices | p95 under 1 s |
| CAP-7, ADR-116 | Sales & Profit over a year of 100,000 orders | By SKU under 1 s; summary, companies and accounts under 2 s |
| CAP-8 | One batch of 50 labels, from the click to the PDF | Under 2 minutes |

A measurement with too few answers fails. It never passes in silence.

## Small run (your own machine)

Docker must be running.

```bash
scripts/load-test.sh
```

It builds and starts a stack of its own (project `omnibridge-load`: own volumes, own networks, no port), seeds 3 small workspaces, runs for 2 minutes, prints the result and removes the data and the stack. Your dev stack and its data are not touched, but stop it first if memory is short. It proves that the scripts work. **Its times say nothing about the server.**

## Full run (the server)

Do this **before any real data is on the server**. The script refuses a stack that holds a workspace it did not make.

1. The stack must run in mock mode: `PROVIDER_MODE=mock` and `PROVIDER_MOCKS_URL` on web and worker, and `provider-mocks` on the internal `ob_mocks` network, as in `compose.dev.yaml`. The production file has none of this, so add it for the test and take it out afterwards.
2. Check the disk: have at least 20 GB free. This is an estimate; look at it again after the seed.
3. The server is shared. Pick a quiet hour and tell the others.
4. **Keep mail off for the whole run.** The made-up users have addresses at `load-test.example`, and important notices are emailed by default. Until the clean-up of step 7 is done, start the worker with `SMTP_HOST=mailpit`, the setting's default: the server has no such mailbox, so no mail leaves it. What waits to be sent goes with the clean-up.
5. Run it. The seed takes much longer than the 10 minutes of load.

   ```bash
   scripts/load-test.sh --full --server
   ```

6. Copy `.verify/load/result.json` to the go-live evidence (PRD 13.5).
7. **Clean up, before the first client is made,** also after a run with `--keep` or one that stopped half way:

   ```bash
   scripts/load-test.sh --cleanup --server
   ```

   Once there is a real workspace the clean-up refuses to run, and the test's admin sessions stay valid for up to 12 hours.
8. Set the provider and mail settings back.

Options: `--keep` leaves the data for a second look (sessions always go); without `--server` the stack is stopped, not removed. `LOAD_<NAME>` sets one number of `tests/load/profile.ts`, for example `LOAD_SECONDS=1800`.

## Reading the result

One line per measurement, `PASS` or `FAIL`, with the result and the limit. The script ends with an error if one fails. Everything is in `.verify/load/`:

- `result.json`: the same lines, the sizes and the counts
- `k6.err`: what k6 complained about
- `stack.log`: why the stack did not start

"everybody: …" lines are the 500 users in all workspaces. The other page lines are the big workspace alone.

## When it fails

- **`year_sku` or `home` over 1 s (CAP-7):** build a stored daily total per SKU, as ADR-116 point 5 decided. Tell S1; it is a task of its own. Do not raise the limit.
- **Another page:** run again with `--keep` and look at its query with `EXPLAIN (ANALYZE, BUFFERS)`. Give S1 the page and the plan.
- **All pages slow:** look at `docker stats` during the run. If web or db-main sits at its CPU limit, the limit is the finding, not a page. k6 itself uses up to 2 CPUs on the same server.
- **CAP-5:** look at `outbound_writes` that are not `sent`, and at the worker's log. "Sales without a push" means the websites' first stock check found a difference, so their pushes are still held.
- **CAP-8:** `k6.err` says how many labels were bought.
- **"refused, …":** the stack is not safe to load. Do not work around it.
- **The clean-up failed:** run `scripts/load-test.sh --cleanup` (with `--server` on the server).

## What it does not measure

- **The edge.** k6 talks to web directly inside Docker, so TLS and Caddy are not in the times.
- **Amazon and eBay pushes.** Only website pushes are timed. eBay waits 1 minute and Amazon half a minute on purpose, and the seeded accounts are not connected.
- **The real carrier.** Labels come from the mock, which answers at once.
- **Buyer search** at the design size. Only the run's own orders have a (made-up) buyer.
- **Refunds, transfers and Ads figures.** None are seeded, so their pages are not opened.
- **CAP-6** (a new order visible within 5 minutes). The polling times set it, not the load.
- **Sign-in.** Sessions are written to the database. Nothing in the app limits a signed-in user's requests per IP; only failed sign-ins are limited, and the test does not touch that.

## How it stays safe

- Only `localhost` and this project's own service names are allowed (`tests/load/host-guard.ts`). Redirects are not followed, and the network has no way out.
- Its workspaces and users have ids that start with `10ad7e57-0000-4000-`. The clean-up deletes only those, in db-main, db-pii, the job queue and the label files. The worker stops for that time.
- Session tokens are made for each run, kept in the git-ignored `.verify/load/` and deleted at the end. They are never printed.
- If Evri has no app credentials, the test stores made-up ones and removes them again.
