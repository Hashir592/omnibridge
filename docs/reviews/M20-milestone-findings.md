# M20 milestone findings — round 1 (DRAFT, not finished)

Reviewed: M14 (#281, #283), T-0902 (#284), M20 (#292, #293), T-0330 (#300), T-0331 (#301), T-1704 (#298), at `4f17b6b` (merge of #298, 25 Dec 2026). Most probes ran on `c6bfad4`, one merge earlier.

**Verdict: none yet.** No Blocker or Major found so far. Three Minors below. See "Not done yet".

## S1's points so far

| Point | Result | Evidence |
|---|---|---|
| 2 M20 adds up | PASS | Own calculation on 5 random data sets: totals, days, SKUs, accounts, companies, clusters, P&L and every order card, to the penny |
| 2 estimates labelled | F-M20-01 | Read in the code |
| 3 who sees what | PASS | One-company user in the same data sets, and on Home: only their own figures. Tiles without their tab are not sent |
| 4 Forecast and Home | PASS | 20,000 random products against own exact fractions. Tracking and reconcile tiles equal their lists with counts above 0. FC-3's guard was read only |
| 5 M14 | PASS | As an admin, raw SQL finds 0 rows and all 8 requests give the same 404 as a made-up ID. Own calendar: month ends, 29 Feb, both clock changes. One notice: the existing tests pass |
| 6 T-0902 | PASS | 40 random orders with refunds and voids before, after and at the same moment; stock always as counted by hand |
| 7 T-1704 | Read, not run | Code of F-M18-messages-01, -02 and S5's five notes is sound. gitleaks: F-M20-03 |
| 8 T-0330, T-0331 | PASS except F-M20-02 | 53 of 54 browser tests; the other (Sales & Profit slow to load) opened in a later run. HTML in a note stays text. Filing sends the figures shown, and asks again when they changed. Admin-only buttons compared with the contract by reading |

Existing integration tests passed for notes, reminders and forecast; profit 16 of 17 (a time limit, 2.1 s against 2.0 s, with another suite running).

## Not done yet

- Unit tests were still running. Lint runs out of memory on this PC. Typecheck, openapi, depcruise, names, coverage, limits and squawk did not run here. CI on #298 and on `main` at `c6bfad4` is green; `main` at `4f17b6b` was in progress.
- No fault run (ADR-085).
- T-1704's own integration tests, and the existing Home and T-0902 tests, were not run here.
- No `squawk-ignore` in 0103 to 0109. Earlier findings files were not checked.
- The commit for the tag, the handoffs and the STATE.md line.

## F-M20-01 — Minor — Some figures that rest on an estimate carry no marker

Area: Correctness of what the user reads. IDs: PRF-5.
Evidence (read, not run):
- `apps/ui/src/routes/order-profit-card.tsx`: with `vat_provisional`, Sales is marked "Provisional" but Profit, which depends on it, is not.
- `packages/db/src/profit.ts` `bySku` (`allocated: id !== null && …`): "Not linked to a SKU" can hold a share of split fees and labels, yet is never marked "Allocated estimate", on screen or in the CSV. The contract says to mark such a row.
Required fix: mark the order's Profit too; send `allocated` for the row without a SKU when it holds a share.
Resolution:

## F-M20-02 — Minor — On a phone's width the keyboard cannot scroll the profit table

Area: Accessibility. IDs: NFR-8.
Evidence: axe at 375 px on `/sales-profit`: `scrollable-region-focusable` (serious) on the `overflow-x-auto` box of `apps/ui/src/components/Statement.tsx`. At 1440 px there is none, and none on the other eight pages checked.
Required fix: make the box focusable, with a name, when it has no control inside.
Resolution:

## F-M20-03 — Minor — The secret scan also leaves out deeper folders named docs/private/specs/

Area: Security of the build. IDs: SEC-5.
Evidence: made-up keys in a throwaway repository. Ten of the eleven files were judged rightly; `packages/x/docs/private/specs/a.ts` was let through. `.gitignore` and `scripts/__tests__/private-files.test.ts` cover the root folder only, so such a file could be committed unseen. No such file was seen in git.
Required fix: tie the path to the root, or let the test refuse a tracked `docs/private/` at any depth.
Resolution:
