# M20 milestone findings — round 1

Reviewed: M14 T-1401 (#281, #283), T-0902 (#284), M20 T-2001 (#292) and T-2002 (#293), T-0330 (#300), T-0331 (#301), T-1704 (#298), at **`4f17b6b`** (merge of #298, 25 Dec 2026). verify.sh: PASS (CI full gate green on `main` at `4f17b6b`). Most of the probes ran on `c6bfad4`, one merge earlier: #298 changes no file they test, except the shared migrations list.
Acceptance re-run: 22/23 PASS. The other, T-2001's speed on this PC, is not proven (see "Speed"); S1 set such limits aside in point 9.

**Verdict: APPROVED. The newest commit approved for the release tag is `4f17b6b`.** No Blocker or Major is open. The three Minors below do not block the tag. F-M17-T1702-01, which ADR-118 wants fixed before the first tag, is not fixed in `4f17b6b`. Its fix (#305) came later and holds: see "Waivers and earlier findings".

## S1's points

| Point | Result | Evidence |
|---|---|---|
| 2 M20 adds up | PASS | Own calculation on 5 random data sets of 45 orders: totals, days, SKUs, accounts, companies, clusters, P&L and every order card agree, to the penny |
| 2 estimates labelled | F-M20-01 | Read in the code. No share, rank or chart across channels |
| 3 who sees what | PASS | One-company user in the same data sets, and on Home: only their own figures. Users with only Orders, only Shipping or only Home are sent only their tiles |
| 4 Forecast and Home | PASS | 20,000 random products against own exact fractions. Tracking and reconcile tiles equal their lists, with counts above 0; the other tiles rest on the existing test. FC-3: fault 12 |
| 5 M14 | PASS | As an admin, raw SQL finds 0 rows, and all 8 requests give the same 404 as a made-up ID. Own calendar: month ends, 29 Feb, both clock changes. One notice, and the worker reads no note: existing tests, faults 6 and 7 |
| 6 T-0902 | PASS | 40 random orders with refunds and voids before, after and at the same moment: stock always as counted by hand, moved at most once |
| 7 T-1704 | PASS except F-M20-03 | F-M18-messages-01 and -02 and S5's five notes: read, and its 14 integration tests pass. Made-up keys planted in 11 places |
| 8 T-0330, T-0331 | PASS except F-M20-02 | 53 of 54 browser tests; the other (Sales & Profit slow to load) opened in a later run. HTML in a note stays text. Filing sends the figures shown, and asks again when they changed. Admin-only buttons compared with the contract by reading; the demo has no user with Finance who is not an admin, so that rests on the unit tests |

## Acceptance and tests

| Task | Lines | Evidence |
|---|---|---|
| T-1401 | 4/4 | `tools.int` 11, `reminders.int` 9; TOOL-3's warning rests on CI |
| T-0902 | 3/3 | its 5 tests in `orders.int`; ORD-9 rests on CI |
| T-2001 | 4/5 | `profit.int` 16 of 17; the speed line is not proven |
| T-2002 | 4/4 | `forecast.int` 8, `home.int` 8 of 9 |
| T-1704 | 3/3 | `channel-finance.int` 14, the key plant |
| T-0330, T-0331 | 4/4 | browser and unit tests |

- **Unit tests:** 1,356 of 1,357. The other (`financeFigures.test.ts`) needs 5.9 s here against a limit of 5 s, and passes with more time.
- **Speed, not proven:** T-2001 asks for a year of 100,000 orders in under 2 s on this PC.
  - Sales & Profit took 2.1 s beside another suite, and 3.0 to 3.6 s in the last run by itself (summary, companies and accounts). Home at full size took 2.2 s by itself.
  - The PC had 0.8 to 1.7 GB of memory free, so these numbers are rough. S3 measured under 2 s.
  - Green CI does not settle it: the Sales & Profit test allows CI four times the limit. M21's load test on the server does (ADR-116 5).
- Typecheck, openapi, depcruise, names, coverage, limits and squawk PASS here. Lint runs out of memory on this PC and rests on CI.

## Waivers and earlier findings

No `squawk-ignore` in 0103 to 0109. Of the earlier findings, only F-M17-T1702-01 is open at `4f17b6b`. Its fix (0111, #305) is on `main` from `c455744`: read, and its [AT-17] test passes; the database refuses all four ways to move an invoice total. `c455744` also holds #303 and the Amazon Ads contract (#304), which are not part of this review.

## Fault runs (ADR-085; each planted alone, then reverted): 14 of 14 caught

| # | Fault | Caught by |
|---|---|---|
| 1 | the last pence of a split are lost | `profit.int` "fees and labels are split…", "every breakdown adds up…" |
| 2 | a tile is sent without its tab | `home.int` "without its tab a tile has no data…" |
| 3 | the oversold tile ignores the company switcher | `home.int` "the company switcher narrows…" |
| 4 | everybody reads a private note | `tools.int` "a private note is never served…" |
| 5 | a monthly reminder does not keep to the end of a short month | `recurrence.test`, `reminders.test` |
| 6 | the worker may read notes | `reminders.int` "the worker cannot read a note" |
| 7 | a due reminder is told on every run | `reminders.int` "one notice and one email…" |
| 8 | a void gives back what a refund gave back already | `orders.int` "a label voided after its goods…" |
| 9 | goods go back to the SKU the listing sells now | `orders.int` "goods come back to the SKU they left from…" |
| 10 | more may come back than was sold | `orders.int` "refuses an FBA line…" |
| 11 | two runs may take one signing key request | `channel-finance.int` "two runs at once…" |
| 12 | the forecast guard lets eBay data in | `forecast.test` (FC-3) |
| 13 | a refused filing goes on with figures the admin has not seen | `figures.test` "changed figures are shown…" |
| 14 | an ID with white space is kept | eBay `finances.test` |

## Note for S1

The P&L shows no count of lines at a provisional VAT rate; the VAT settlement and Sales & Profit do. The contract does not ask for it.

## F-M20-01 — Minor — Some figures that rest on an estimate carry no marker

Area: Correctness of what the user reads. IDs: PRF-5.
Evidence (read, not run):
- `apps/ui/src/routes/order-profit-card.tsx`: with `vat_provisional`, Sales is marked "Provisional" but Profit, which depends on it, is not.
- `packages/db/src/profit.ts` `bySku` (`allocated: id !== null && …`): "Not linked to a SKU" can hold a share of split fees and labels, yet is never marked "Allocated estimate", on screen or in the CSV. The contract says to mark such a row.
Required fix: mark the order's Profit too; send `allocated` for the row without a SKU when it holds a share.
Resolution: The order card marks Profit "Provisional" together with Sales, and "Not linked to a SKU" is marked "Allocated estimate" by the same rule as a SKU, on screen and in the CSV; proved by the `[PRF-5]` tests in `order-profit.test.tsx`, `sales-profit.test.tsx` and both `profit.int.test.ts` files (`packages/db`, `apps/web`).

## F-M20-02 — Minor — On a phone's width the keyboard cannot scroll the profit table

Area: Accessibility. IDs: NFR-8.
Evidence: axe at 375 px on `/sales-profit`: `scrollable-region-focusable` (serious) on the `overflow-x-auto` box of `apps/ui/src/components/Statement.tsx`. At 1440 px there is none, and none on the other eight pages checked. `78f8027` (#303) fixes the breakdown table, not this one.
Required fix: make the box focusable, with a name, when it has no control inside.
Resolution: The box of `Statement` is a named region that the keyboard can reach whenever no figure in it can be opened; proved by the `[NFR-8]` tests in `Statement.test.tsx` and, with axe at 375 px, `apps/ui/e2e/preview.spec.ts`.

## F-M20-03 — Minor — The secret scan also leaves out deeper folders named docs/private/specs/

Area: Security of the build. IDs: SEC-5.
Evidence: made-up keys in a throwaway repository. Ten of the eleven files were judged rightly; `packages/x/docs/private/specs/a.ts` was let through. `.gitignore` and `scripts/__tests__/private-files.test.ts` cover the root folder only, so such a file could be committed unseen. No such file was seen in git.
Required fix: tie the path to the root, or let the test refuse a tracked `docs/private/` at any depth.
Resolution: The secret scan leaves out `docs/private/specs/` at the root of the repository only, so a deeper folder of that name is scanned; proved by the `[SEC-5]` test in `scripts/__tests__/private-files.test.ts`.
