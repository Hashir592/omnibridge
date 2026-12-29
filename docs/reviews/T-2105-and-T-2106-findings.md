# T-2105 and T-2106: findings, round 1

Reviewed: T-2105 (#340, #342) and T-2106 (#344), read and tested on `origin/main` at **`231ee9a7`** (29 Dec 2026). #343 was S1's and was not reviewed here.
verify.sh: PASS in CI on `main` at `51e33fac`, `c331da4e` and `231ee9a7`. Not run here; targeted tests and probes only.
Acceptance re-run: 6/7 PASS. T-2105 3/3; T-2106 3/4: "every figure is the same as without the break" fails when the money is read during the move (F-01). Eight integration files: 156 of 157 pass. The one that fails is the known speed test of 100,000 orders (here 2.0 to 5.7 s, with two test files at once on a busy PC); 387 unit tests pass

**Verdict: FIX REQUIRED.** 1 Blocker (T-2106), 0 Majors, 1 Minor (T-2105). T-2105 is approved. T-2106 is approved but for F-01.

**The newest commit approved is `51e33fac`** (merge of #340, 27 Dec 2026). Its full gate is green, and it has the fix of F-M03-T0337-01. #342 and #344 reached `main` together in `c331da4e`, so T-2105's server part waits for F-01 too. **Do not tag `c331da4e` or anything after it before F-01 is fixed.**

## The points of the two handoffs

| Point | Result |
|---|---|
| Can the move join two sellers? | No way found. It needs a deleted account and one in use, of the same workspace, company and channel, and an order number that both have. A stranger's workspace, the wrong direction and a foreign number are refused |
| Can it change a filed VAT period? | No. Before and after a move, every money row and VAT ledger row of the filed quarter and the filing itself were the same: ID, company, day and amounts |
| Can it lose a record? | None found lost. But it can leave one **twice**: F-01 |
| Tables that still name the old account after a move | Three, all rightly: `account_deletions`, `amazon_accounts`, and `listings` that a line still names |
| The guards' one exception | Only `app.account_rejoin` can use it. With the setting on, the app's role is still refused. No other owner function that the worker may call writes the guarded tables. After the move the setting is off again |
| A deleted buyer | Not stored again: an order with a deleted buyer record counts as settled, also while it is still under the old account |
| Money before the orders | Right when the two jobs run one after the other. Wrong when they overlap: F-01 |
| **A restore from the day before the move** | Holds. Real `pg_dump` and `pg_restore`, then the replay of the journal, then the usual reads: the same books as a seller who never left. The same with a copy from after the move |
| **A move that stops in the middle** | Holds. Its connection was cut, and in a second run its statement was cancelled, after the orders and money rows had moved: nothing had changed, and the next read gave the same books |
| `profit.int.test.ts` | 634/94 and 67/189 are right by S1's rule: 1.01 is shared 34 to 67, as 6.00 to 12.00 are left |
| Delivery codes | Amazon's eight values and eBay's codes compared with the official files in `docs/private/specs/`: names and speeds agree. One code is missing: F-02 |
| Runbooks | The tables and columns of the new checks exist. A suspended workspace's writes still go out, so budgets can go back |

S4's earlier findings F-M03-T0337-01, F-M21-T2104-01 and F-M21-T2104-02 are fixed; their tests pass here.

## F-M21-T2106-01 — Blocker — A fee stored while the records move is counted twice for good

Area: correctness, concurrency  IDs: AMZ-13, EBAY-11, VAT-1, FEE-1, PRF-1

Evidence:
- `sync.poll` (orders) and `finance.read` (money) are each serial per account, but not with each other. `orders.sync_accounts` queues both in the same minute (`apps/worker/src/orders.ts`), so for a seller who comes back the first money read normally runs beside the first order read, which does the move.
- `app.account_rejoin` (0132) first deletes the new account's copies, and in a **later statement** moves the kept rows that have no copy. Each statement sees what was committed before it. A page of money that commits after the DELETE began and before the UPDATE began is not deleted, and then keeps its kept twin from moving. Both take the company's finance lock only **shared**, so neither waits for the other.
- **Forced timing** (one row held for a moment, the real `storeEntries` and `account_rejoin`): the move succeeds, and the £30.00 monthly fee is under both accounts. All later reads leave it so. VAT to pay is **£0.42 instead of £5.42**: the fee's £5.00 of VAT is claimed twice.
- **Natural timing** (nothing held, 10,000 kept rows, a page of 100 every 0.3 s): of 7 returns, one move finished while money was being read, and it left **100 fees twice**. In the other 6 the move failed on `channel_entries_once` at each of 4 tries. That loses nothing, but the orders wait until the money job is done.
- Nothing puts it right or reports it: all orders have moved, so no shared number is left under the old account, and the move never runs again.

Required fix:
1. While the records of an account move, no money of the new account may be stored. For example one lock per account that `storeEntries` and `storePayouts` take before they read, and `account_rejoin` takes before its first DELETE. An invoice total and a VAT setting entered at that moment have the same gap, so they take it too. How is S3's choice.
2. A last look inside `account_rejoin`: when the old account still has a transaction that the new one has too, and no part of it is in a filed period, the move fails and the next read tries again.
3. A test that stores a page of money while a move is under way, red first, and compares the books with those of a seller who never left.

Resolution: (S3 fills in)

## F-M21-T2105-01 — Minor — eBay's third Special Delivery code has no level

Area: correctness  IDs: ORD-9, SHP-9

Evidence: `UK_RoyalMailSpecialDelivery` ("Royal Mail Special Delivery") is in eBay's list (`ebaySvc.xsd`) and not marked as unused there. `SERVICE_LEVELS` in `packages/providers/ebay/src/adapter.ts` has only the 1 pm and 9 am codes. An order with it raises no `different_service`, and Ship together does not ask for a fast service.
Required fix: give it `next_day`, or say in the comment why it has none.

Resolution: (S3 fills in)

## Not tested here

- The browser tests and the full gate: CI's runs count.
- The fix proposed in F-01 was not tried.
- The delivery codes against live accounts.
