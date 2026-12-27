# The list of ADR-120 and the M19 fixes: findings, round 1

Reviewed: the four M19 fixes (#321, #322), T-1705 (#321, #322), T-1904 (#324), T-0205 (#325), T-2101 (#326) and T-0336 (#323), read at **`848ad50d`** (26 Dec 2026). T-0205's security is S5's. #314 and #315 were S1's (ADR-117) and were not reviewed here.
verify.sh: PASS in CI on `main` at `1067c560`. The run at `10203c28` failed on one browser test: F-02.
Acceptance re-run: 17/19 PASS

**Verdict: APPROVED.** 0 Blockers, 0 Majors, 2 Minors. M19 is no longer blocked.

**The newest commit approved is `1067c560`** (merge of #327, 26 Dec 2026). T-1705, the four fixes and every task above are in it, and its full gate is green. #315 is in it on S1's review. #314 came after it.

## The four M19 fixes

| Finding | Result |
|---|---|
| F-M19-milestone-01 (Blocker) | Resolved. 0118 keeps which seller a profile belonged to before the ID goes, and the payout's advert charges are matched on it. Its tests pass |
| F-M19-T1903-01 | Resolved. The rule's edit is checked again after the look at Amazon, and again when it is marked as sent |
| F-M19-T1903-02 | Resolved. 0119 adds the missing indexes; `schema-rules.int` passes |
| F-M19-milestone-02 | Resolved by the same indexes. Read and tested at the size of the tests, not at a large size |

## T-1705: own arithmetic

| Check | Result |
|---|---|
| 180 random states of corrections, removed fees, new days, new order links and new VAT mappings, some at the same moment, 25 of them after a filing. The sums compared with core's rule for one fee (`feeAmounts`), applied to the channel's latest copy; after the filing the amounts only | 0 wrong. The filed period never moved, and every taken-back row cancels its own |
| £120 at 20% and £60 zero rated; £100 back, £40 of it names the first. By hand: £74.29 with £7.62 VAT left, and £25.71 with none | The same, to the penny |
| £120 and £60; £90 back that names nothing, then £90 that names the first. By hand the second gives £60 and £30 | The same |
| £120 and £60; £120 back that names the first, then £60 that names nothing | F-01 |

## Acceptance

| Task | Lines | Evidence |
|---|---|---|
| T-1705 | 5/5 | The table above, `channel-finance.int`, `finance-figures.int`, `profit.int` |
| T-1904 | 3/3 | `ads-edits.int`, `isolation.int`, `forget-main-before.int`. The script removes nothing without a newer backup that reads back, and a second run finishes one that stopped half way |
| T-0205 | 4/5 | `auth.int`, `workspace-setup.int`, `signup-mails.int`, `isolation.int`. The open line is S5's audit |
| T-2101 | 3/4 | `operator.int`, `ebay-service.int`, `amazon-health.int`, the unit tests of the load test's guards. The open line is the small load run: S3 had 51 of 53, with the two known faults of T-2103. I did not run it |
| T-0336 | 2/2 | On the real server's answers, below. Axe rests on CI |

**T-0336 on the real server's answers** (a temporary test, not committed):

- **Filing:** one more order line without a VAT rate and no other figure changed. Filing with the old key gives 409 `figures_changed`, and the screen's own function picks the text for "only a check changed". With an amount changed too, it picks the text for figures. The new key files.
- **P&L:** the count went 0, 1, 2 with the lines, the same as the settlement's.
- **Unfinished campaigns:** a campaign the mock Amazon refused at its products comes back `stopped` at `products`, fits the contract, and the screen has words for it. Another profile's list is empty.

## Tests

- **Integration:** 339 of 340 in 20 files. The other is the speed of a year of 100,000 orders. Alone on this PC the summary took 3.4 s, by company 2.1 s and by account 2.1 s, on a busy PC with little memory. In the full file it ran into its 120 s limit. S1 leaves this to the server's load run.
- **Unit:** 166 of 166 in 9 files.
- **Waivers in 0118 to 0122:** none. **Requirement coverage:** 335 of 335 owned, none unmapped.
- No faults were planted. All temporary tests are deleted.

## F-M17-T1705-01 — Minor — A product can show more money given back than it was sold for

- **Area/IDs:** `readRefundLines` in `packages/db/src/profit.ts`; PRF-3, PS-058 (1)
- **Evidence:** An order with A £120 and B £60. A refund of £120 names A, then a refund of £60 names nothing. By SKU, A shows £160 back and VAT of -£6.67, and B shows £20 back and VAT of £6.67. What each line still has gives £120 and £60. `refundLines` in core works that out already, but `readRefundLines` skips a refund that names nothing, and it goes by net sales. The order, the totals, the VAT and the filing are right.
- **Required fix:** S1 rules first, because PS-058 (1) is confirmed as it is. Proposed: when another refund of the same order names a line, take what `refundLines` gives for the refund that names nothing too. An order whose refunds name nothing stays as it is.
- **S1's ruling (ADR-122, 6):** the proposed fix is taken; T-2105.
- **Resolution:** fixed by S3 on 27 Dec 2026 in #342 (T-2105): when another refund of the order names a line, `readRefundLines` takes what `refundLines` gives for the refund that names nothing too. In your example A shows £120 back and B £60. An order whose refunds name nothing stays as it was. Tests first, `packages/db/src/profit.int.test.ts`.

## F-M03-T0334-01 — Minor — A browser test fails now and then, and turns `main` red

- **Area/IDs:** `apps/ui/e2e/responsive-lists.spec.ts:90`; NFR-8, FIN-2 (#315)
- **Evidence:** CI run 51964344620 at `10203c28`, which changed only documents: "strict mode violation", two links with `aria-current=page`. For a moment after the click both Payroll and Employees have it, and Playwright does not wait when it finds two. The page then showed Employees correctly.
- **Required fix:** Wait on the named link: Employees has `aria-current=page` and Payroll has not. Then check that it is in view. Do not raise a timeout or add a retry.
- **Resolution:** fixed by S3 on 27 Dec 2026 in #329 (`46e810ce`): the test waits on the named link, then on exactly one current link. No timeout and no retry was changed. Filled in by S1.

## Notes, read in the code and not tried

1. **A feedback text cleared by hand** is remembered per eBay account row. After a disconnect, the deletion on day 10 and a new connection, eBay's words may come back. It belongs beside T-2104 point k.
2. **The load run on the server** makes users at `load-test.example`, and critical notices are emailed by default. The runbook does not say to keep mail off. It belongs in T-2202.
