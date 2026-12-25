# M17 T-1702 findings — round 1 (critical PR, with T-1703; T-1808 checked)

Reviewed: T-1702 (#280, `22bebaa`), T-1703 (#287, #288, `359bc92`) and T-1808 (#279, `c4b3bd4`), on `main` at `8150824`. verify.sh: PASS (CI full gate green on all four PRs and on `8150824`). The red run on `69b316d` was a crashed CI worker (SIGSEGV in a mock's test file), not a failed test.
Acceptance re-run: 10/10 PASS

**Verdict: CONTINUE.** No Blocker or Major is open. One Minor. **Finance work approved up to `8150824`**; the merges after it (#295 to #297) are docs only. This is not a release tag.

## Acceptance

| # | Item | Result | Evidence |
|---|---|---|---|
| 1 | T-1702: [AT-17][AT-18][AT-21] and the property tests | PASS | `finance-figures.int.test.ts` 29 of 29. Own random history, see point 3. |
| 2 | T-1702: [VQ-3] a write and a filing at the same moment | PASS | Fault run, see point 2. |
| 3 | T-1702: no route compares eBay with another channel (EBAY-11) | PASS | Read all 16 routes: channel lines come by name, with no rank, share or difference between channels. |
| 4 | T-1702: CI full gate green at merge | PASS | #280 |
| 5 | T-1703: what a filed bill allows and refuses; figures and key stay | PASS | Suites and own attacks. A fault that lets a filed bill change category is caught. |
| 6 | T-1703: carrier invoice, stock recharge and returned unit on both bases | PASS | Suites. One fault for each rule, all three caught. |
| 7 | T-1703: CI full gate green at merge | PASS | #287, #288 |
| 8 | T-1808: tests first and seen red | PASS | `bcae948` (tests) before `ab53565` (fix); the suites pass. |
| 9 | T-1808: the home page logs no policy error | PASS | No inline style is left (`policy.test.ts`); `site.spec.ts` passes in CI. |
| 10 | T-1808: CI full gate green at merge | PASS | #279 |

Run here on `8150824`, unmodified: 187 integration tests in 12 files, the 22 [INV-3] tests of `orders.int.test.ts` and 25 unit tests. All pass except two time limits: `profit.int.test.ts` (100,000 orders in 2 s) and `order-list.int.test.ts` (1 s; took 1.5 s). Both pass in CI on the same commit; this PC is slower.

## S3's and S1's points

1. **Read:** the end report, ADR-112, ADR-115, PS-052 and the PRD sections.
2. **The lock.**
   - With the shared lock taken out of `app.vat_open_day` (0102), exactly the two race tests fail and the other 27 pass.
   - 29 direct attacks as the app's own database role, each on a freshly filed quarter: amounts, dates, companies, categories, types, deletes, the filing itself, the marketplace setting. 27 change no figure. Two do: F-M17-T1702-01.
   - The filed settlement and its key stayed the same in all 29.
3. **Nothing lost, late items once.** Eight random histories of 70 steps each: fees, corrections, decisions, invoice totals, bills, payments, transfers, filings, unlocks and late rows. After every step, every month equalled its rows and every filed month its filing. At the end the VAT claimed on fees was the invoice total where there is one, else the fees' own VAT.
4. **One source.** `figure-rows.ts` feeds the settlement, the P&L, the exports and Sales & Profit.
5. **Sums.**
   - All four cycles checked for every day of 2023 to 2032 against separate arithmetic (14,612 checks, leap Februaries included). Due dates are right.
   - In the same histories the companies less intercompany equalled the combined P&L, the months added up to the range and every journal balanced, on both cost bases.
6. **Never too much VAT claimed.** Undecided fee types claim nothing, a decision after filing changes open periods only, and a late fee is not added to an invoice total. The two attacks of the finding are the only way found, and no part of the app does them.
7. **Who sees what.** `finance-figures.int.test.ts` (web) 12 of 12 and the route walker 6 of 6: a user with one company gets that company only, in every report and the ZIP. Filing, unlocking and the settings are for admins.
8. **ZIP and CSV.** A ZIP made with the writer, with an empty and a 70,000-byte file, opens in Python and in Windows with the right checksums, dates and size. Only a plain negative number stays unquoted in the CSV.
9. **A filed bill's file.** The app has no way to take it away. Only an infected file goes, as EXP-6 says, or one whose 6 years are over.
10. **What counts once.** With the faults of item 6 planted, the returned-goods rule failed in both suites, so it reaches Sales & Profit too. Carrier invoices and stock recharges are not lines of that report, so there is nothing there to count twice. After a void, goods put back once stay counted once (`orders.int.test.ts`, [INV-3]).
11. **T-1808.** All four Minors are fixed and have their Resolution lines: F-M18-T1805-01 and -02, F-SH-milestone-01 and -02.

Not tried: anything against Amazon, eBay or Xero.

## F-M17-T1702-01 — Minor — The database lets a marketplace invoice total be moved out of a filed period

Area: money and VAT  IDs: VQ-3, AT-17
Evidence: `app.channel_invoice_vat_period()` (`packages/db/migrations/0102_finance_figures.sql:234`) checks only the new row of an UPDATE. With July to September filed, two statements as `ob_app` were saved and changed the rows of the filed quarter:
- `UPDATE app.channel_invoice_vat SET month = '2026-12-01' WHERE month = '2026-08-01'`
- the same row with `company_id` set to the other company

Moved to an open month, that VAT would be claimed a second time. The app cannot do this: `setInvoiceVat` only adds a total, changes its amount or deletes it, and all three are refused in a filed period. So no figure is wrong today, but ADR-112's promise that the database itself refuses it does not hold here. The other direction, into a filed month, is refused.
Required fix: a new migration in which the trigger refuses an UPDATE of `month`, `company_id` or `channel_account_id`, or checks the old row as well as the new one. Add both statements to the [AT-17][VQ-3] test, seen red first.
Resolution: fixed with migration `0111_invoice_total_stays.sql`: the database refuses every UPDATE that moves an invoice total to another month, company or account, in filed and open periods alike. Test: `packages/db/src/finance-figures.int.test.ts` "[AT-17][VQ-3] nothing dated in a filed quarter is created, edited or deleted", seen red first.
