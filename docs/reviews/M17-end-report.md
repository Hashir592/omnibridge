# M17 Finance II, end report

S3, 24 Dec 2026. T-1701 (high, [#278](https://github.com/Hashir592/omnibridge/pull/278), merged) built the sources; T-1702 (critical) builds the figures. Contract: #276. Screens: S2's T-0330. Synthetic data and mock servers only: nothing was tried against Amazon, eBay or Xero.

## What is done

| IDs | What it does | Tests |
|---|---|---|
| FEE-1 to FEE-4 | Every fee and payout once, with its VAT, from both finance APIs every 6 hours | `packages/db/src/channel-finance.int.test.ts`, `apps/worker/src/channel-finance.int.test.ts` |
| ICT-1 to ICT-4 | Transfers between companies, with versions, history and a PDF of each version | `packages/db/src/transfers.int.test.ts` |
| VQ-1 | The three quarterly cycles and monthly; a new cycle starts after the last filed period | `packages/core/src/vat-periods.test.ts`, `packages/db/src/finance-figures.int.test.ts` |
| VQ-2, VQ-4, FIN-2 | The settlement: one figure per company, and each line is the sum of the rows behind it | `packages/db/src/finance-figures.int.test.ts` |
| VQ-3, AT-17 | Filing freezes a period. The database refuses every later write to it; a late item counts from the next open day, under its own date | the same, with 12 rounds of writes during a filing |
| FIN-5 | Per channel account and day: does the seller or the marketplace account for the VAT | the same |
| PL-1 to PL-4, AT-18 | P&L on both cost bases, per company or combined without what the companies charged each other | the same, and `packages/core/src/finance-figures.test.ts` |
| XP-1 to XP-3, AT-21 | Six CSV reports, a ZIP of the attachments, Xero journals that balance | `apps/web/src/finance-figures.int.test.ts`, `packages/files/src/zip.test.ts` |
| ICT-5 | A monthly draft of the stock recharge, for an admin to confirm or dismiss | `apps/worker/src/finance.int.test.ts` |

## How the lock works (migration 0102)

- Every write to a finance record takes the company's finance lock shared, in its trigger, and only then looks for a filing. Filing, unlocking and a new cycle take the same lock alone. So a write is either in the figures that are filed, or it is refused (`OBF01`, shown as 409 `period_filed`).
- Without the shared lock the two race tests fail, so they prove the lock and not only the code around it.
- Automatic writes are never refused: VAT rows, fees and recurring entries go to the first open day.
- `figures_key` stands for every figure the admin saw. If one changed since, filing answers 409 `figures_changed`.

## What a seller may notice

- After a period is filed, its bills cannot be marked paid and take no attachment, until an admin unlocks the period. PRD VQ-3 says so. PS-052 (1) asks S1 to allow both.
- "Advertising" says "Not connected", never 0, until M19.
- The reports have no expense notes: they are free text.
- Somebody with one company sees a transfer's own side only, with "Another company" for the other one.
- A report of more than 50,000 rows, or a ZIP of more than 200 MB, asks for a shorter range.
- In every CSV of OmniBridge a negative number is now a number. It had a quote in front, against formulas; anything else that starts like a formula still has it.

## Review

One `/code-review` (high): three bugs, all fixed, each with a test that fails without its fix.

1. An infected attachment of a filed period could not be deleted, and stopped the workspace's daily file purge.
2. After an unlock, a fee type that was decided while the period was filed never got its VAT, as saving the same decision did nothing. The fix also keeps a fee and the row that takes it back together, so neither counts without the other.
3. Saving an account's VAT setting could deadlock with the channel sync.

## Limits

- **PS-052** (`docs/DECISIONS.md`) lists 14 choices. Three need a decision: paying a filed bill, label costs that may count twice, and advertising that may count twice from M19 on.
- **To check with a real account:** both finance APIs (`docs/ops/runbooks/ebay.md`, "Verify live"; `docs/ops/runbooks/amazon.md`, point 16), and one import into Xero.
- The accountant has confirmed none of the VAT rules yet (FA-17). Each one is a setting.
