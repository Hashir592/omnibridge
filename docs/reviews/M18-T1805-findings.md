# M18 T-1805 findings — round 1 (critical PR, ADR-108; closes the M18 milestone)

Reviewed: T-1805 (#266, merge `10d3d85`), on `main` at `83634c7` (the last commit before T-1803). verify.sh: PASS (CI full gate green on the PR, on `10d3d85` and on `83634c7`, Semgrep included). Locally: 1,013 unit tests and 295 integration tests around both parts PASS, the ones for this PR included; a real stack built from `83634c7`; the restore drill end to end. Lint rests on CI.
Acceptance re-run: 5/5 PASS

**Verdict on T-1805: CONTINUE.** **M18: APPROVED.** F-M18-milestone-01 is resolved and verified, and no Blocker or Major is open. The two Minors below can wait, but fix the first before eBay goes live.

## Acceptance

| # | Item | Result | Evidence |
|---|---|---|---|
| 1 | [AMZ-13][EBAY-11][DEL-3] exactly the list stays, and the certificate counts each part | PASS | `account-deletion.int.test.ts` 11 of 11, with a refund, a shipment, a same-buyer group and VAT rows. On the stack: see "The certificates". Fault 1 caught. |
| 2 | [CS-3] a reply to a removed comment is refused; a rating without words can be answered | PASS | On the stack: 409 on all four removed comments; the reply to a rating without words was sent. Fault 2 caught. |
| 3 | A table that reaches an account fails the test until it is listed | PASS | Two tables planted by the test itself are found, one by its key and one by a column of IDs. |
| 4 | The restore drill passes with an eBay termination after the backup | PASS | See "The restore drill". |
| 5 | CI full gate green at merge | PASS | #266, all checks. |

## S1's points

1. **F-M18-milestone-01: resolved and verified.** `app.account_data_purge` (0093) is the one rule for both channels. The certificates, `amazon.md`, `restore.md` and PRD 7.3 name the same list.
2. **The eBay termination** has the same purge and the same list. It is complete only when both halves are: the rows in db-main and the records in the vault.
3. **The certificates against what is really left.** Every ID of three accounts was recorded, the accounts were deleted, and both databases were dumped and searched for those IDs. Every count on the certificates matches the rows, both ways:

   | Account | Gone, for example | Left, as the certificate says |
   |---|---|---|
   | eBay 1 | 6 messages, 3 conversations, 8 feedback, 3 writes, 4 listings, 2 tokens, 11 vault records | 3 orders, 3 lines, 3 VAT rows, 3 status entries, 2 listing IDs |
   | eBay 2 | 4 messages, 3 conversations, 8 feedback, 2 writes, 4 listings, 2 tokens, 9 vault records | the same |
   | Amazon, day 10 | 3 feedback, 2 returns, 4 review results, 1 health reading, 4 listings, the seller ID, 3 vault records | 4 orders, 4 lines, 4 VAT rows, 4 status entries |

   Besides the list, only technical records name an account by its ID: the job log, the queue's finished jobs and the vault's access log. They hold IDs only.
4. **The restore drill** passed in 27 s, with a backup older than an erasure, the eBay termination and an Amazon day 10. The restored copy first held 16 feedback, 14 messages and 5 tokens. After the replay it held none, and all 10 orders and 10 VAT rows were still there. 4 account deletions and 31 vault records were deleted again; the marker scan of both dumps, the logs and the mail had 0 hits. A second run without the account deletions cleared the 4 feedback comments and 2 replies of the erased buyer from accounts that still exist.
5. **ADR-109.** After an erasure request, a full read of eBay did not bring the comment back, the server answered a reply with 409, and the screen says "Comment removed". Faults 2 and 3 caught.

Volume (own probe): 40,000 orders, 40,000 writes, 50,000 messages and 20,000 feedback go in 7.4 s for eBay; 20,000 orders and 40,000 writes in 5.4 s for Amazon. The limit is 9 minutes. Another account's 50,000 messages were untouched, and no foreign key on these tables is without an index.

No `squawk-ignore` waiver in 0088 to 0095.

## Fault runs (ADR-085; each planted alone, then reverted)

| # | Fault | Caught by |
|---|---|---|
| 1 | the purge keeps the same-buyer groups | `account-deletion.int.test.ts` (5 failed) |
| 2 | a reply to a removed comment is allowed | `ebay-service.int.test.ts` in web and worker (3 failed) |
| 3 | a later read brings the comment back | `ebay-service.int.test.ts` in the worker (2 failed) |

## F-M18-T1805-01 — Minor — A repeated termination job also deletes an eBay account connected after the termination

Area: Correctness. IDs: EBAY-11, DEL-1.
Evidence:
- `app.ebay_termination_accounts` (0093) counts only accounts that existed when the termination started. `ebayTerminateHandler` (`apps/worker/src/ebay-termination.ts`) takes every eBay account of the workspace and does not look at that date.
- Probe, with the real handlers and database: a termination was still open, an account was connected two days after it started, then `ebay.terminate` ran for its workspace. The new account was archived, its deletion was queued and its data was deleted. The termination's own progress never counted it.
- It needs three things together: a termination that is still open, new eBay keys, and a workspace whose job runs late. That is a workspace made after the start (the hourly watch queues its first job) or a dead-lettered job that an operator sends again. Orders and VAT rows stay, and eBay can be read again, so nothing that the law requires is lost.
Required fix: `ebayTerminateHandler` takes only accounts created at or before the termination's `started_at`, and `app.ebay_account_purge` refuses a later one. A test with an account connected after the start.
Resolution: fixed in T-1808 (S3, 24 Dec 2026). `ebay.terminate` takes only the eBay accounts created at or before the termination's `started_at` (`ChannelAccountRepository.listTerminated`), and migration 0101 makes `app.ebay_account_purge` refuse a later one. Test: `apps/worker/src/ebay-termination.int.test.ts`, an account connected two days after the start keeps its listing and its sync position, and the database refuses a job that names it.

## F-M18-T1805-02 — Minor — Open orders of a deleted account count as awaiting dispatch for good

Area: Correctness. IDs: AMZ-13, EBAY-11, SHP-1.
Evidence: on the stack, all 10 orders belonged to deleted accounts after the termination and the day 10. 6 of them still counted under "Awaiting dispatch" on the Orders page. The Shipping desk's query (`shipping.ts`, `desk`) has the same gap; that part is read in the code, not seen on screen. Their addresses are deleted and their account is gone, so no label or tracking is possible. T-1805 already leaves such orders out of the overdue notice (`shipping.ts`) and the same-buyer groups (`order-reads.ts`).
Required fix: S1 rules. S4 proposes that the Shipping desk and the counts of open orders ("Awaiting dispatch", "Due today", "Past ship-by") leave out orders whose account is in `app.account_deletions`. The orders stay in All orders with their status, because they are the finance record.
Resolution: fixed in T-1808 (S3, 24 Dec 2026), as S1 ruled (ADR-114). The Shipping desk, and the lists and counts of Awaiting dispatch, Due today and Past ship-by, leave out orders whose account is in `app.account_deletions`. All orders keeps them with their status. Tests: `packages/db/src/order-list.int.test.ts`, `packages/db/src/shipping-dispatch.int.test.ts`.
