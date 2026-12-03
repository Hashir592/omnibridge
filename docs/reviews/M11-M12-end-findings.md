# M11 + M12 end findings — round 1

Reviewed: T-1101 (#175, #178), T-1201 (#182, #183, critical), T-1202 (#184), on `main` at `b136c95`.
verify.sh: PASS (CI run 46488368069 on the #184 merge commit: every gate job green, Semgrep included; #183's merge run 46469339232 green).
Acceptance re-run: 6/6 PASS.
Earlier findings files for these tasks: none (S4 had not yet checked #183 alone; this review covers it).

Reviewer: S4, 1 Dec 2026.

## Acceptance

| Task | Item | Result | Evidence |
|---|---|---|---|
| T-1101 | Tests first, [AT-14] replay, bad signature, old timestamp, toggle off, dead letter | PASS | `website-inbound.int.test.ts`, `website.int.test.ts`, kit `outbound.test.ts`; fault runs below catch the signature, timestamp and module checks |
| T-1101 | CI full gate green at merge | PASS | #178 merged green |
| T-1201 | Tests first, [AT-12] [AT-26], 200-label merge, label files outside backups, marker scan | PASS | `labels.int.test.ts` (vault and worker), `tests/config/labels.test.ts`, `shipping.int.test.ts`; CI green |
| T-1201 | CI full gate green at merge | PASS | run 46469339232 |
| T-1202 | Tests first, [AT-13] push per label and 4-hour alert, [SHP-4] stock once, [SHP-6] no slip stored | PASS | `shipping-dispatch.int.test.ts`, `stock.int.test.ts`, `orders.int.test.ts`, web `shipping.int.test.ts`; rerun locally green. See F-01: the tests pass, but one path outside them moves stock wrongly |
| T-1202 | CI full gate green at merge | PASS | run 46488368069 |

## Fault runs (ADR-085)

One fault planted by hand at a time, the named suite run, the file restored (`git status` clean after each).

| Fault | Suite | Result |
|---|---|---|
| Void ignores `attempts > 0` | db `shipping-dispatch` | caught |
| `StockEngine.dispatch` "once while dispatched" guard off | db `stock`, `orders` | caught (2 red each) |
| 4-hour alert at 8 hours | db `shipping-dispatch` | caught |
| Channel cancellation leaves held pushes | db `orders` | caught (3 red) |
| Tracking hold window removed | db `shipping-dispatch` | caught |
| eBay budget not asked before the send (kit) | worker `outbound` | caught (2 red) |
| Website signature not compared | web `website-inbound` | caught |
| Website timestamp window ×10 | web `website-inbound` | caught |
| Website module-off check removed | web `website-inbound` | caught |
| `website.shipment` loses `TRACKING_RETRY` | worker `outbound` | **missed** (F-05) |
| Label job's in-slot parcel state check removed | worker `labels` | **missed** (F-04) |
| One push per member guard removed | db `shipping-dispatch` | missed: the outbound idempotency key (`tracking:<shipment>:<order>`) still holds, so no finding |
| Reversal movement key made unique per call | db `shipping-dispatch` | missed: the shipment status check and `#lastDispatch` under the stock lock still hold, so no finding |

## F-M12-end-01 — Major — A void undoes a dispatch the channel itself reported

Area: Correctness, Invariants (INV-3)  IDs: SHP-4, SHP-5, INV-3, DEL-1

Evidence: a probe against `ShippingRepository` and `StockEngine` (scratchpad, not committed), on `main`:

- **(a) Channel ships while the label is being bought.** The order is labelled, then eBay reports it shipped before `settle` (ingest sets Dispatched and `dispatched_at` 09:59 and dispatches the stock: on hand 50 → 48). `settle` then runs `#release` → `#dispatchMember` for it: the stock move is skipped (good), but `shipment_orders.dispatched_at` is set and `orders.dispatched_at` is overwritten with 10:00. A void then passes the "shipped by the channel's own word" check (`packages/db/src/shipping.ts:1561`, which looks only at the member's `dispatched_at`) and reverses the channel's dispatch:
  `PROBE2 void -> voided { status: 'awaiting_dispatch', dispatched_at: null } { onHand: 50, reserved: 2 } [ 'reserve', 'dispatch', 'dispatch_reversal' ]`
- **(b) Channel reports shipped inside the hold.** Auto-dispatch, then the seller marks the order shipped on eBay within `tracking_hold_minutes` (ingest updates `raw_status`; stock rightly does not move again). The void still succeeds: Awaiting dispatch, on hand back to 50, 2 reserved.

In both cases the goods are gone and the channel says shipped, but OmniBridge shows the units on hand and reserved, and the order back on the desk. eBay's incremental sync will not resend an order that did not change there, so nothing heals it. A user can then label and dispatch it a second time.

Required fix:
1. `#release` dispatches only members whose order is not already Dispatched or later (and has no `orders.dispatched_at`). It never sets `shipment_orders.dispatched_at` for such a member and never overwrites `orders.dispatched_at`.
2. Ingest records when the channel itself reported the order shipped (for example `orders.channel_shipped_at`, set once, expand-only migration). `voidShipment` refuses with `tracking_sent` (or a new plain-words code) when it is set.
3. Tests first: both probes above as integration tests (the void is refused, stock and status do not move, the channel's dispatch date stays).

Resolution: Fixed in T-1203 (tests first `d61d9a1`, fix `601460e`, review fix `5f623cb`). Ingest records `orders.channel_shipped_at` once (0066), only when the channel's own status changed, so a stored order read back (a website refund) does not count. `#release` dispatches only members with no dispatch date, no channel shipment and a status before Dispatched; it never sets `shipment_orders.dispatched_at` or re-dates the order for them. `voidShipment` refuses `tracking_sent` when `channel_shipped_at` is set. Both probes are integration tests (`shipping-dispatch.int.test.ts`), plus one that a read-back still voids.

## F-M12-end-02 — Major — An admin re-send wipes the "already tried" mark, so a later void succeeds

Area: Correctness  IDs: SHP-5, TRK-2 (ADR-089 3)

Evidence: `resendTracking` (`packages/db/src/shipping.ts:676`) sets `attempts = 0`, and the void's guard (`shipping.ts:1551`) refuses only on `sending`, `sent` or `attempts > 0`. Probe: a push dead-lettered after 7 attempts (`provider.timeout`) is re-sent by an admin; before the worker claims it, a void succeeds:
`PROBE1 void after resend -> voided { status: 'awaiting_dispatch', dispatched_at: null } { onHand: 50, reserved: 2 }`.
Those 7 attempts may have reached eBay (a timeout is not a refusal), which is exactly the case the T-1202 fix commit `13a83cf` says must be refused. The window is not short: a re-sent push waits pending while the kill switch, maintenance or the eBay budget holds it.

Required fix: the void refuses once a push was ever tried. Either keep a marker the re-send never clears (for example `first_attempted_at`, set by the first `sent`, `defer(attempted)` or `fail(attempted)`), or also refuse when `last_error_code IS NOT NULL`. Add the case (fail, re-send, void → `tracking_sent`) to the existing "once a push was tried" test.

Resolution: Fixed in T-1203. `outbound_writes.first_attempted_at` (0066) is set by the first `sent`, `defer(attempted)`, `fail(attempted)` and the stale-claim redispatch, and never cleared; the void refuses when it is set and cancels only writes never tried. The fail, re-send, void case is a test.

## F-M12-end-03 — Minor — The packing slip setting is not enforced

Area: Correctness  IDs: SHP-6

Evidence: SHP-6 says "Optional packing slip PDF (setting)". `packingSlips` (`apps/web/src/shipping.ts:441`) never reads `packing_slip_enabled`. Only the settings routes and tests use it.

Required fix: refuse the route (409 or 404) when the setting is off, or S1 rules that the setting only hides the button. Add a test either way.

Resolution: Fixed in T-1203 as ADR-091 rules: with `packing_slip_enabled` off the route answers 404 before anything is read, and the shipping screen's slip button is hidden (`PACKING_SLIPS`; S2's live orders screens no longer have one). The route walker turns slips on in A so its 404 still proves tenancy.

## F-M12-end-04 — Minor — Two label jobs for one shipment at once are untested (EVRI-3)

Area: Requirement coverage  IDs: EVRI-3, AT-12

Evidence: in `apps/worker/src/labels.ts:226`, removing the in-slot check of `parcelSending`'s answer (so that only the stale outer state check remains) leaves `labels.int.test.ts` green. The guard is right. Without it, a second delivery of the same job posts a created parcel again, and Evri's duplicate check can turn a good parcel `unknown`.

Required fix: one test that runs the label job twice at once for one shipment: each parcel is posted once, and it ends `created`.

Resolution: Fixed in T-1203. The test (two deliveries at once) failed 1 run in 4 before the fix: both posted. A parcel's post now holds a 2-minute lease (`parcels.in_flight_until`, 0066); a second delivery that meets it waits as a governor wait and comes back, a failed attempt releases it for the retry, and an answer clears it.

## F-M12-end-05 — Minor — `website.shipment`'s TRK-2 schedule is not pinned by a test

Area: Requirement coverage  IDs: TRK-2, WEB-5

Evidence: deleting `retry: TRACKING_RETRY` from `website.shipment` (`apps/worker/src/outbound.ts:141`) leaves every test green. The schedule is tested only in the kit, and the eBay operation only in the worker.

Required fix: assert in the worker test that both tracking operations carry `TRACKING_RETRY`, or test one website push's waits.

Resolution: Fixed in T-1203: `apps/worker/src/outbound.test.ts` pins `TRACKING_RETRY` on both tracking operations and WEB-5's alert on the website one.

## F-M12-end-06 — Minor — A void racing the watch can leave a 4-hour alert open

Area: Correctness  IDs: TRK-2, AT-13

Evidence: `voidShipment` reads its members (`alerted`) before it updates `shipment_orders`. The watch locks those rows with `SKIP LOCKED` and raises the alert. If the watch takes the rows first, the void reads `alerted = false`, waits on the watch, and then never resolves the critical alert of a voided label. It needs a label more than 4 hours old voided during the 10-minute run, so the window is narrow.

Required fix: on a void, resolve `tracking.unconfirmed` for every member whatever `alerted` said (resolve is idempotent), or lock the member rows before reading them.

Resolution: Fixed in T-1203: the void resolves `tracking.unconfirmed` for every member, whatever it read; the void test checks it.

## F-M12-end-07 — Minor — `stock_movements_kind` is never validated

Area: Migration safety  IDs: INV-3

Evidence: 0063 adds `stock_movements_kind` `NOT VALID` and drops the old check. 0064 and 0065 validate other things, but not this one, so existing rows are unproven against the rule.

Required fix: `VALIDATE CONSTRAINT stock_movements_kind` in the next migration (it takes SHARE UPDATE EXCLUSIVE only).

Resolution: Fixed in T-1203: 0067 validates `stock_movements_kind` in its own transaction; a test checks `convalidated`.

## Notes (no finding)

- **Q1, dispatch once:** a retried label job, a repeat `settle` and a relabel after a void each move stock once (tests plus fault runs). The channel's own dispatch is the gap (F-01).
- **Q2, void after a push:** the claim commits `sending` before any send, and the void locks the push rows, so a send and a void cannot cross. The re-send is the gap (F-02).
- **Q3, tracking:** one write per member (idempotency key), held by `next_attempt_at` and the job's `startAfter`. The eBay push asks the governor first (fault run caught). A cancellation cancels held pushes and ends the alert.
- **Q4, partial labels:** `line_ids` checks run under the order lock, `min(1)` in the contract, and a whole-order request takes the open lines. No issue.
- **Q5, desk, rules and slips:** the desk masks through `vault.mask` (outward code only). Rules are admin-only in the contract. Slips: `packing_slip` purpose (logged), in memory, `no-store`. No issue beyond F-03.
- **Q6 and Q7:** the order list reads both flags from `tracking-sql.ts`. The watch never waits on a label path. The reverse wait is harmless except F-06.
- **Order list timing:** 1,053 ms against 1,000 ms under a full parallel local run. CI was green. Keep the watch in M13; no finding.
- **Squawk waivers:** 0063 `ban-drop-constraint` carries its `-- waiver:` line and matches ADR-045's expand/contract pattern.

## Views on the decisions for S1

- **`website.shipment` on TRK-2's schedule:** agree. It is a tracking push, and TRK-2 is the specific rule. WEB-5's alert stays.
- **No 4-hour alert for an order held for its address check:** agree. No push exists, the address notice stands, and the 30-day warning still covers Label created.
- **Auto-dispatch off leaves dispatch to the channel:** agree. Note that a website's own "shipped" reaches OmniBridge only with the nightly read, so the stock moves up to a day later.
- **Duplicate eBay fulfilment after a lost answer:** accept for now as a follow-up. The fix S3 names (read the order's fulfilments before a retry whose last outcome is unknown, counted by RL-2) costs one call on retries only. Place it before go-live.
