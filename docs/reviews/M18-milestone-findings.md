# M18 milestone findings — round 1 (ADR-077, ADR-105)

Reviewed: T-1804 (#241 `292fce3`, #243 `e19a26a`), T-0324 (#236 `8f5c476`), T-0326 (#246 `55f2183`), with #242 (`a68059e`) and S5-20261222-01's fix #248 (`420fa97`), all on `main` at `cde29ba`. T-1802 (#251) is on that commit but is not reviewed here (Release 3). verify.sh: PASS (CI full gate green on `cde29ba`, run 51066205252; Semgrep green on each PR). Locally: of `verify --quick` (on `3ca1bfb`), typecheck, contract drift and all 165 unit test files PASS, and lint ran this PC out of memory, so it rests on CI; 89 integration tests, the route walker included, and 205 unit tests around the change PASS; a real stack built from `cde29ba`; the restore drill end to end.
Acceptance re-run: 11/12 PASS, 1 FAIL (item 4, F-M18-milestone-01).

**Round 2, 24 Dec 2026 (S4): APPROVED.** All five findings are resolved and verified: 01 in `M18-T1805-findings.md`, 02 to 05 in `M15-M18-service-health-findings.md`.

**Verdict in round 1: BLOCKED** by one Major, F-M18-milestone-01. Everything else holds. The four Minors can wait.

## Acceptance

| # | Task | Item | Result | Evidence |
|---|---|---|---|---|
| 1 | T-1804 | [AMZ-7] a no-UK or refused first call gives the seller ID and token up; the count drops; the real seller can connect; a confirmed account keeps its ID | PASS | `apps/worker/src/amazon.int.test.ts`; on the stack both cards ended with no seller ID and no token, and the count was back at the seed's 3. Fault 2 caught. |
| 2 | T-1804 | [INV-8][RL-1] with the real governor (burst 5), a 12-level write patches each SKU once | PASS | Same file. Fault 3 caught. |
| 3 | T-1804 | [AT-1][AT-2] the walker reaches the real Amazon handlers: 404, 403, 401, and `state_invalid` | PASS | `apps/web/src/isolation.int.test.ts`, 6 of 6. |
| 4 | T-1804 | [AMZ-13] after day 10 only the order records, their lines and listing IDs remain, and the account is archived | **FAIL** | Archived, and everything tied to the account by ID goes. But VAT ledger rows, refunds and status history also stay, and nothing says so: F-M18-milestone-01. |
| 5 | T-1804 | [AMZ-2] pending connect states count towards the 25 | PASS | `apps/web/src/amazon.int.test.ts`. Fault 4 caught. One way round it: F-M18-milestone-02. |
| 6 | T-1804 | The private items' tests | PASS | S5 closed both on its re-check. The return is bound to the browser on every OAuth return (`apps/web/src/oauth-browser.ts`). |
| 7 | T-1804 | CI full gate green at merge | PASS | #241 and #243, all checks. |
| 8 | T-0324 | Tests cite AMZ-6 and AMZ-13 | PASS | `apps/ui/src/routes/connections/amazon.test.tsx`. |
| 9 | T-0324 | CI full gate green at merge | PASS (later) | #236 itself ran the UI lane only, on an old image (PS-045). The full gate has been green on `main` since #242, and the screens were checked by hand below. |
| 10 | T-0326 | Tests cite TEN-2 and PLAT-1 | PASS | `setup.test.tsx`, `company.test.tsx`, `tests/e2e/shell.spec.ts`. |
| 11 | T-0326 | The browser test sets up a client from the console on the real stack | PASS | Re-run here: `shell.spec.ts` 3 of 3, the invite in Mailpit included. |
| 12 | T-0326 | CI full gate green at merge | PASS | #246, all checks. |

## S3's six points

1. **The three Majors: resolved and verified.** F-M18-T1801-01 (`releaseUnconfirmed`), F-M18-T1801-02 (answered SKUs kept in `progress`), F-M18-T1801-03 (the walker has the real `amazon` part and an authorised account in workspace B).
2. **Day 10.**
   - The exception in the stock log's trigger is narrow: UPDATE only, as `ob_owner`, inside the purge, and only `listing_id` to null. App and worker cannot use it. The purge refuses an account that is not marked deleted.
   - Run on the real worker: 4 listings, 3 report positions, 2 cursors, the counters, the seller ID and 3 buyer records went; the account was archived and the certificate downloaded. Its list of what stays is short: F-M18-milestone-01.
   - Volume: 10,000 listings, 60,000 orders and 80,000 writes and movements were purged in 18.7 s, against the 9-minute limit.
   - **The restore drill, which S3 had not run, passes end to end** (38 s). An account deleted after the backup was deleted again in the restored copy. The marker scan of both dumps, the logs and the mail had 0 hits.
3. **The 25 places.** The count and the insert share one advisory lock, and a user has one unfinished start at a time. See F-M18-milestone-02.
4. **An unreadable 2xx** is retried in the kit, and Evri's retry posts the same `clientUID`. Fault 5 caught. One answer of the same kind is still a refusal: F-M18-milestone-04.
5. **The company edit** is admin-only, in scope and strict (no VAT period, no roles). On the stack it refused a bad VAT number beside the field, saved, and left one `company.edited` audit entry with only the changed fields.
6. **The old UI.** The web image key now covers `apps/ui`, with a test (#242). T-0324's screens on the real stack:

| Screen | Result |
|---|---|
| Connect Amazon dialog, no name given | OK: "Give the account a name." |
| Return, then the check | OK for a UK seller. A failed check: F-M18-milestone-03. |
| The same seller again | OK: "already connected to OmniBridge", nothing about whose it is |
| Giving up at Amazon | OK: nothing is left in the list |
| Disconnect: dialog, countdown and date | OK: "deleted in 10 days", 01/01/2027, Re-authorise offered |
| After day 10: deleted line and certificate | OK, apart from F-M18-milestone-01 |
| FBA order; own-label order | OK: "Fulfilled by Amazon" with no claims note; the claims note on the three seller-fulfilled orders |
| Console, Amazon app card | OK after a reload: F-M18-milestone-05 |

**S5-20261222-01 (#248): resolved and verified.** Disconnect clears a seller ID no call has confirmed, in the same UPDATE that starts the clock, and a first call under way cannot confirm it afterwards. Fault 1 caught by two tests.

**F-T0323-01: resolved and verified** (`apps/ui/src/app/built-routes.test.ts`).

No `squawk-ignore` waiver in 0085 to 0088.

## Fault runs (ADR-085; each planted alone, then reverted)

| # | Fault | Caught by |
|---|---|---|
| 1 | Disconnect keeps a seller ID no call has confirmed (#248) | `amazon.int.test.ts` in the worker (2 failed) |
| 2 | a refused first call gives nothing up | same file (1 failed) |
| 3 | answered SKUs are not kept in `progress` | same file (1 failed) |
| 4 | the 25 places are not checked | `amazon.int.test.ts` in web (2 failed) |
| 5 | an unreadable 2xx counts as a refusal | kit `outbound.test.ts` (1 failed) |
| 6 | the purge keeps a listing's title | `account-deletion.int.test.ts` (2 failed) |

## F-M18-milestone-01 — Major — The deletion certificate leaves out records that stay after day 10

Area: Correctness / Compliance. IDs: AMZ-13, DEL-3 (PRD 7.3).
Evidence:
- AMZ-13 says the subset is "the account's order records and order lines", and "everything else from the account goes". ADR-105 (2a) says the certificate "names what stays".
- On the real stack, an ordinary account with 4 orders kept 4 `vat_ledger` rows and 4 `order_status_events` after day 10. A probe with a refund also kept `refunds`, `refund_lines` and `shipment_orders`. By reading, the `shipments` and `parcels` behind them stay too.
- The certificate names order records, order lines, listing IDs, the stock log and the audit log, and nothing else. The header of 0087, `docs/ops/runbooks/amazon.md` and `restore.md` give the same short list. `kept` counts only orders, lines and listing IDs.
- The test cannot see the gap: `stores()` in `packages/db/src/account-deletion.int.test.ts` looks only at tables with a `channel_account_id`, and these hang on `order_id` or `refund_id`.

No buyer data stays, and keeping the VAT and refund rows is right: they are the 6-year record. What is wrong is the statement. The certificate is what a client shows Amazon as proof, and it is incomplete for any account that ever sold something.
Required fix:
- S1 rules which of these stay, and AMZ-13 and 7.3 say so. S4 proposes: VAT ledger, refunds and their lines stay as finance records; the status history stays with its order; shipments and parcels belong to the carrier account and stay.
- `amazon_account_purge` counts every store that stays in `kept` (a new migration; 0088 holds the live version), and deletes any S1 rules out. The certificate, `amazon.md` and `restore.md` name them.
- The test also covers tables that reach the account through an order, a refund or a shipment, so a new one fails until it is listed as gone or kept.
Resolution: fixed in 8b7eff9 (T-1805, ADR-108). `app.account_data_purge` (0093) is the one rule for Amazon's day 10 and an eBay termination. It counts every part of PRD 7.3's list in `kept`, and both certificates, `amazon.md` and `restore.md` name them. Same-buyer groups and their exclusions, label request lists, and notices that name the account's records now go too. The guard in `packages/db/src/account-deletion.int.test.ts` follows every foreign key and ID column to an account, also through an order, a refund, a shipment or a conversation, so a new table fails until it is listed as gone or kept.

## F-M18-milestone-02 — Minor — Re-authorising can take a 26th place

Area: Correctness. IDs: AMZ-2.
Evidence: `createForNew` checks the 25 places. `reauthoriseAmazon` (`apps/web/src/amazon.ts`) does not, and its state is in `app.oauth_states`, which `app.amazon_places_taken` does not count. An account that gave its seller ID up holds no place, so authorising it again adds one: the probe's count went from 0 to 1 with no check. The place is also free for the moment between the state being used and the account being stored.
Required fix: when the account holds no seller ID, `reauthoriseAmazon` checks the places under the same lock and answers `amazon_auth_limit`; a test at 25. It can wait: the console warns at 20, and Amazon itself refuses a 26th.
Resolution: fixed in e3e05a9. `OAuthStateRepository.createForAmazon` counts the places under the lock of `createForNew` when the account holds no seller ID, and Re-authorise then answers `amazon_auth_limit`; the page says so in the same words as Connect Amazon. A pending re-authorisation is still not one of the places counted. Test at 25: `apps/web/src/amazon.int.test.ts` "[AMZ-2] with all 25 authorisations used".

## F-M18-milestone-03 — Minor — "Checking the account with Amazon" can stay on the card for good

Area: Correctness (UI). IDs: AMZ-6, NFR-8 (T-0324).
Evidence, both seen on the real stack:
- **The page never learns of a failed check.** The server had `amazon.no_uk_marketplace` after 2 s. The open page still said "Checking… usually within a minute" 100 s later, and only a reload showed the reason. `AccountCard` (`apps/ui/src/routes/connections/page.tsx:330`) reads the error only when the listed status is not `active`, and nothing reads the list again.
- **A refused token has no words.** The card says "Checking…" even after a reload, though the token is gone and no check is running. `provider.auth_failed` is not in `AMAZON_CHECK_ERROR` (`rules.ts:160`), so `AmazonDetails` falls through to "Checking". "Connect again" is offered, so there is a way out.
Required fix: read the list again while a check is open, and show "Checking" only while the account is active and unconfirmed. Give a refused token its own sentence. Tests for both.
Resolution: fixed in e3e05a9. While a check is open the card reads the list again with each look; "Checking" shows only while the account is active and unconfirmed; `provider.auth_failed` has its own sentence. Tests: `apps/ui/src/routes/connections/amazon.test.tsx` "[AMZ-6][NFR-8] an open page learns that the check failed" and "a refused token has its own sentence".

## F-M18-milestone-04 — Minor — Evri: a readable answer without our parcel is still reported as refused

Area: Correctness. IDs: EVRI-3 (from M12, not T-1804).
Evidence: `packages/providers/evri/src/index.ts:298` throws `ProviderRejected('evri', 'evri.summary_missing')` when a 2xx holds no summary with our `clientUID`. `apps/worker/src/labels.ts` then marks the parcel invalid. The parcel may exist, which is the case point 4 fixed for `not_json`. A new label would then be a second paid parcel. By reading only; not seen from Evri.
Required fix: throw `ProviderUnavailable`, as for `not_json`, so the retry posts the same `clientUID`; one test. DPD's `createShipment` (M13) needs the same rule.
Resolution: fixed in e3e05a9. It throws `ProviderUnavailable`, so the retry posts the same `clientUID`. Test: `packages/providers/evri/src/index.test.ts` "[EVRI-3] an answer without our parcel is not a refusal either". DPD's `createShipment` takes the same rule in M13.

## F-M18-milestone-05 — Minor — The console's Amazon app card stays "Empty" after the secret is saved

Area: Correctness (UI). IDs: AMZ-10, PLAT-4 (T-0324).
Evidence: on the stack, saving the Amazon client secret updated the App secrets table, while the card above it still said "Client secret, current: Empty". After a reload it showed the set and expiry dates. `save` and `promote` in `apps/ui/src/routes/platform/secrets.tsx` do not refresh `[CONSOLE, 'amazon-app']`.
Required fix: refresh that query in both.
Resolution: fixed in e3e05a9. `save` and `promote` both refresh the card. Test: `apps/ui/src/routes/connections/amazon.test.tsx` "[AMZ-10][PLAT-4] the card follows a secret that is saved, and one that is promoted".

## Not covered

- Live Amazon behaviour: the consent page was replaced by a stand-in, as the rules require. The verify-live list in `docs/ops/runbooks/amazon.md` still applies.
- T-1802, which S4 reviews in Release 3.
