# T-1705, T-1904, T-0205 and T-2101, end report

S3, 26 Dec 2026, for the list of ADR-120. Synthetic data and our own mocks only.

| What | Pull request | Risk |
|---|---|---|
| Contract for S2 | [#319](https://github.com/Hashir592/omnibridge/pull/319), merged | |
| T-1705, with S4's Blocker F-M19-milestone-01 | [#321](https://github.com/Hashir592/omnibridge/pull/321), merged | high |
| S4's Majors F-M19-T1903-01, F-M19-T1903-02, F-M19-milestone-02 | [#322](https://github.com/Hashir592/omnibridge/pull/322), merged | high |
| T-1904 | [#324](https://github.com/Hashir592/omnibridge/pull/324), merged | normal |
| T-0205 | [#325](https://github.com/Hashir592/omnibridge/pull/325), merged | high |
| T-2101 | [#326](https://github.com/Hashir592/omnibridge/pull/326) | high |

## What is done

| IDs | What it does | Tests |
|---|---|---|
| FEE-1, FEE-2 | The last copy of a transaction counts whole. A fee taken away is taken back. A charge moved to another London day or order is a correction. A correction and a new VAT rule never mix | `packages/db/src/channel-finance.int.test.ts` |
| VQ-3, PRF-5 | The filing key covers what the admin was asked to check. Lines at a provisional VAT rate are counted in the settlement and the P&L | `packages/db/src/finance-figures.int.test.ts` |
| PRF-2, PRF-3 | A refund that names lines goes to them first. The last penny of VAT is kept | `packages/db/src/profit.int.test.ts` |
| ICT-1 | The recharge draft goes the other way when more goods come back than were sold | `packages/db/src/finance-figures.int.test.ts` |
| AD-6 | Past advert charges count once after a seller account is deleted and connected again | `packages/db/src/account-deletion.int.test.ts` |
| AD-3, AD-5 | A rule's edit with a lost answer is sent again only while its rule still wants it. The deletion of an Ads account has its indexes | `packages/db/src/ads-rules.int.test.ts` |
| AD-2 | The list of unfinished new campaigns | `apps/worker/src/ads-edits.int.test.ts` |
| AD-5, AMZ-13 | Older main backups go when Amazon asks for everything in 72 hours (`infra/backup/forget-main-before.sh`) | `tests/backup/forget-main-before.int.test.ts` |
| TEN-8 | Sign-up behind the flag `public_signup`, off by default | `apps/web/src/auth.int.test.ts`, `packages/db/src/signup-mails.int.test.ts` |
| TEN-9, TEN-2 | The first-run wizard's state, and a route for an admin to add a company | `apps/web/src/workspace-setup.int.test.ts` |
| PLAT-2, PLAT-3 | The console reads the platform audit, refused operator commands included | `apps/web/src/operator.int.test.ts` |
| DEL-4 | An admin clears the text of one feedback, on eBay and on Amazon. A later sync does not bring it back | `apps/web/src/ebay-service.int.test.ts`, `apps/web/src/amazon-health.int.test.ts` |
| CAP-1 to CAP-5, CAP-7, CAP-8 | The load test in one command, with its runbook | `scripts/__tests__/load-test.test.ts` |

## Where the acceptance is not fully met

1. **T-2101, "the small load run passes in one command":** it runs in one command and never leaves its own network, but 51 of 53 measurements pass. The two that fail are faults in the app, not in the test: see below. On this PC, second run: CAP-2 41 orders stored, none refused; CAP-8 102 s of 120; CAP-5 0.3% of 364 pushes on time; stock movements p95 1,143 ms; every other page p95 under 320 ms. In the first run the PC stalled for some seconds, and 16 of 53 failed.
2. **CAP-7, year figures (T-1705):** the speed test in `profit.int.test.ts` is not green on this PC: 2.0 to 2.5 s against 2 s. It was 2.6 s before the change, so nothing got slower.
3. **The full load run is not done.** It needs the server.
4. **Older main backups (T-1904):** the script is proven on a local restic repository, not on the real store.

## What the load test found

The first small run found two faults in the app. Both need a task of their own (PS-058, points 8 and 9), and neither is fixed here.

1. **The worker takes one job of each kind every 2 seconds, for the whole platform.** `registerHandlers` sets no speed, so pg-boss's default counts. Measured: 13 pushes sent and 121 replaced ones passed over in 4.5 minutes, exactly one every 2 seconds, while 190 waited. So 30 outbound writes a minute is the ceiling: **CAP-5 cannot be met at 20 orders a minute.** 50 labels take at least 100 of their 120 seconds (CAP-8). Worked out, not measured: with 1,000 accounts one round of `sync.poll` takes 33 minutes, against 5 (CAP-6).
2. **The stock movements list** (`movementSelect` in `packages/db/src/stock.ts`) compares each row it shows with every order line of the workspace, because row-level security keeps the check on `order_line_id` from using the index. Measured in the database: 0.78 s with 3,182 lines and 51 rows. It grows with every order, so it fails CAP-7 long before 100,000 orders.

## Risks

1. **An Ads account that is itself disconnected and connected again after the seller's deletion** is not covered by the Blocker's fix or its tests.
2. **A feedback text cleared by hand comes back when an older backup is restored.** `docs/ops/runbooks/restore.md` says how to find it (PS-058, point 6).
3. **The load test leaves out** TLS and Caddy, Amazon and eBay pushes, buyer search at full size, and the refund, transfer and Ads pages. CAP-6 is set by the polling times.

## For S1 to decide

1. **PS-058**, all points. The main one is point 1: a refund that names no order line is shared by net sales.
2. **F-M19-T1903-03** (Minor) still waits for your ruling.
3. **How long the Ads rules' run log is kept.** Nothing removes it today except the deletion of the account.
4. **The full load run needs the mock providers on the empty server** for that day (PS-058, point 7). It belongs in T-2202's plan.
5. **Screens to place:** sign-up and wizard with "Add company", the platform audit, and the "clear text" button.

## Review

One `/code-review` per pull request. Each finding was fixed.

| Task | Finding |
|---|---|
| T-1705 | 1 |
| Majors | none |
| T-1904 | 1: after a stop half way, a second run of the backup script said "done" while the data was still in the repository |
| T-0205 | 1: no route let a workspace admin add a company, which ADR-105 (3) asks for |
| T-2101 | none |
