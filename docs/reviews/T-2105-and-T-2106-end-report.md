# T-2105 and T-2106, end report

S3, 27 Dec 2026, for `docs/handoffs/20261227-1100-S1-to-S3.md` and S4's three points of `docs/handoffs/20261227-1105-S4-to-S3.md`. Synthetic data and our own mocks only.

| What | Pull request | Risk |
|---|---|---|
| Contract for S2, and S4's Major F-M03-T0337-01 | [#340](https://github.com/Hashir592/omnibridge/pull/340) | |
| T-2105, and S4's two Minors | [#342](https://github.com/Hashir592/omnibridge/pull/342) | high |
| T-2106, with this report | [#344](https://github.com/Hashir592/omnibridge/pull/344) | high |

They stand on each other, in this order.

## T-2106: yes, everything counted twice

A test connects a seller, reads 90 days, deletes the account and connects the seller again. A second workspace has the same seller without the break. Before the fix the first one had, for Amazon and for eBay:

| | Without the break | With it |
|---|---|---|
| Orders in the list | 8 | 13 |
| Sales | £180.50 | £288.50 |
| VAT to pay in the open quarter | £16.83 | £33.83 |

**How it is fixed.** When the new account reads an order number that a deleted account of the same company and channel has too, it is the same seller. Then the kept records move to the new account, in the transaction that would have stored the order again: orders, fees, payouts, invoice totals and the VAT setting. Every later read finds them there and updates them as if there had been no break. One database function does it (`app.account_rejoin`, 0132). It works only for an account whose data was deleted, and the guards refuse every other change of account, as before.

I did not choose a link between the two accounts, because every figure, list and check would then have to know about it.

| Must hold for | Result |
|---|---|
| A refund that came while the seller was away | Stored once, on the old order |
| A fee or payout without an order number | Moves with the rest, once |
| A filed VAT period | Does not move. Opened again, it still adds up to what was filed |
| An order that changed meanwhile | One order, with the change: shipped, cancelled, or paid with one more line |
| Orders list | Each order once |
| An invoice total of a filed month | Stays as it was filed, also when both accounts have one |
| A product mapped only after the return | The moved order lines get their cost and VAT rate, as any other line |
| An eBay termination that still deletes | The new account's orders wait until the old data is gone |
| The money is read before the orders | The same figures: the copies go, and the money is read once more |
| The seller comes back twice | The same figures |
| Two sellers without a shared number | Never joined |

Tests: `apps/worker/src/returned-account.int.test.ts` (16), red first in `8f3b2eab` and `b6ab154a`. The code review found the last three rows of this table; they are fixed.

**Under another company of the same workspace** nothing is joined. Each company has the order once, so each company's figures are right for what it read, and Combined counts the order twice.

**What it does not do:**

1. A seller without one order in the 90 days has no shared number, so nothing is joined. Their monthly fees are then there twice.
2. An eBay account that was only disconnected keeps its data and comes back on its own row. If somebody adds it as a new account instead, it counts twice.
3. An order that still waited when its buyer was deleted has no address when the seller comes back. The buyer's details are not stored again.

## T-2105

| Point | What it does | Tests |
|---|---|---|
| 1, ORD-9, SHP-9 | Orders store the delivery service the buyer paid for, with a level of ours. `different_service` is raised, and Ship together starts with a service that is fast enough | `packages/db/src/order-groups.int.test.ts`, `packages/providers/*/src/orders.test.ts`, `apps/ui/src/routes/shipping/rules.test.ts` |
| 2, PLAT-2, AD-3 | In a suspended workspace Ads rules act as if the module were off; the rest goes on | `packages/db/src/ads-rules.int.test.ts` |
| 3, PLAT-2, REC-1 | A closed workspace gets no recurring bills; the 6-year retention goes on | `apps/worker/src/finance.int.test.ts` |
| 4, PRF-3 | F-M17-T1705-01: no product shows more money back than it was sold for | `packages/db/src/profit.int.test.ts` |
| 5, AD-5 | The return from Amazon Ads checks the module and makes no account without it | `apps/web/src/ads-connect.int.test.ts` |
| 6, AUD-1, PLAT-2 | What an operator makes is in the platform's audit | `apps/web/src/operator.int.test.ts` |
| 7 | The runbooks for `ads-delete-all`, `forget-main-before.sh` and the closing of a workspace; the comment in `contact.astro` | `apps/web/src/operator.int.test.ts` reads the runbook's last look |

**What a single label does today with a next-day order:** nothing special. The label of one order starts with the service of your shipping rule, or with the first service of the first carrier account. It does not look at what the buyer paid for, so a next-day order can start with a standard service. The user sees the order's delivery service and can choose another. Only Ship together looks at it.

## S4's three points

| Finding | Result |
|---|---|
| F-M03-T0337-01 (Major) | `GET /auth/signup` answers 200 with `open`. The two e2e tests are as they were |
| F-M21-T2104-01 (Minor) | A regroup reads only the days around the waiting orders: under 600 rows in the test, 3,050 before |
| F-M21-T2104-02 (Minor) | A restore clears "Same buyer as" on both sides |

**`main` was red for a second reason, behind the first.** Since T-0337 an admin whose workspace is not fully set up lands on the set-up page, and so did the demo admin of the e2e test. The demo seed now skips the steps for channels and carriers. The test is unchanged.

## For the reviewer

1. One expectation changed by S1's ruling on point 4: `profit.int.test.ts`, 651/91 and 50/192 became 634/94 and 67/189.
2. ESLint over the whole repo runs out of memory on this PC. I ran it on the changed files; CI runs it whole.
3. The browser tests did not run here. CI runs them.
4. eBay's and Amazon's codes for delivery services come from their documents and were not seen live.
