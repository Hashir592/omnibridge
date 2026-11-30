# M12 end report (S3, 30 Nov 2026)

M12 is the shipping desk with Evri and the tracking loop: a contract PR and two tasks.

- **#182, the contract.** Every M12 route, plus the website cancel's 409 `order_shipped`. Merged; the S2 block for T-0320 was printed.
- **#183, T-1201 (critical).** Labels, label files and Ship together. Hashir's "go" came with the paste. Merged on green 30 Nov; the S4 and S5 blocks were printed.
- **T-1202 (high).** Desk, rules, dispatch, tracking and slips on `task/T-1202-desk-tracking`, one PR with auto-merge. This report goes in that PR.

## Tasks

| Task | What | IDs |
|---|---|---|
| T-1201 | Evri connect by pasted code. Each label bought once per parcel. Label files encrypted in the vault, merged on download and deleted four ways. Ship together under locks. Void and the reconcile list. The address check after a label. The carrier cap as a governor wait. | SHIP-1 to SHIP-4, EVRI-1 to EVRI-7, SHP-5, SHP-7, SHP-9, AT-12, AT-26 |
| T-1202 | Desk and ordered rules. Dispatch on label, stock once per line. One tracking push per member, held for the workspace's window. TRK-2's retries and dead letter. The 4-hour alert and the 30-day warning. A void before any push undoes the dispatch. Partial labels for eBay. Packing slips. | SHP-1 to SHP-4, SHP-6, SHP-8, TRK-1 to TRK-3, AT-13 |

## How T-1202 was built

**Dispatch (SHP-4).** When a label's last parcel is bought, `settle` moves the orders to Label created. If `auto_dispatch_on_label` is on (the default), the same transaction then dispatches them.
- Stock moves once per line through `StockEngine.dispatch`, now "once while dispatched". A line that a void reversed dispatches again when it is labelled again.
- The order goes to Dispatched with `dispatched_at`.
- The expiry job is queued: each change gets its own job, which works the date out from the order as it then is.
- An open 30-day warning resolves.

An order whose address changed after the label (ADR-081) is held: no dispatch and no push until a user confirms the check. The confirmation then releases both in its request.

**Tracking (TRK-1 to TRK-3, AT-13, RL-2).** Each member gets one outbound write on its own channel. The write is linked from `shipment_orders.tracking_write_id` and held `tracking_hold_minutes` after the label (default 30).
- eBay: `ebay.shipping_fulfilment`, the Fulfillment API's createShippingFulfillment with the member's line items. It goes through the eBay governor, which reserves the budget before the send.
- Website: `website.shipment` (ADR-088 5).
- Amazon: arrives with M18.
- Both pushes use TRK-2's schedule (1, 5, 15, 60, 180 and 360 minutes), set per operation in the kit. Then the dead letter, which an admin re-sends (audited).

The state shown is Pending (waiting or retrying), Sent (on its way), Confirmed (the channel took it) or Failed, with the last code. A ten-minute `shipping.watch` per workspace:
- raises one critical `tracking.unconfirmed` per order whose push is not confirmed 4 hours after the label (the hold counts inside the 4 hours); a confirmed push, a void or a channel cancellation resolves it;
- raises one `orders.not_dispatched` warning per order neither dispatched nor cancelled 30 days after placement (PRD 7.3); dispatch resolves it at once, a cancellation on the next watch.

The order list now shows both flags, the label's carrier and service, and the tracking state.

**Void after dispatch (ADR-089 3).** The void locks the members' pushes. Until a push has been tried, it undoes everything:
- one `dispatch_reversal` movement per line, keyed by the shipment;
- the order back to Awaiting dispatch (the new FA-10 void move);
- `dispatched_at` cleared and the deletion date worked out again;
- the held pushes cancelled.

Once any push was tried, is on its way or was sent, the void answers 409 `tracking_sent` in plain words.

**Desk, rules and partial labels (SHP-1, SHP-2, SHP-3, SHP-8).**
- **Desk:** orders Awaiting dispatch with lines still to label, by ship-by (none last). Filters are company, channel, provider and London day. Each row gets the default weight (SKU weights plus the packaging allowance; 0 when a SKU has none) and the first matching rule. Rules are matched in core on the masked outward code: letters alone name an area ("BT"), with digits a district ("IV1").
- **Rules:** an ordered list that admins replace (audited).
- **Partial labels:** an eBay label may carry some lines (`shipment_orders.line_ids`); a request for the order then takes the lines still open. The website's shipment call has no lines, so a partial request there is refused.

**Packing slips (SHP-6).** Web reads each buyer in full with the new `packing_slip` purpose (logged by the vault), renders A4 pages with `@cantoo/pdf-lib` (ADR-013) in memory, and streams them with `no-store`. Nothing is written.

## Decisions made (full list in the PR)

- **Website retries:** `website.shipment` takes TRK-2's schedule (about 10 hours) in place of WEB-5's 24 hours, and keeps WEB-5's dead-letter alert. S1 to confirm.
- **Tracking state:** "Sent" is a push on its way; "Confirmed" is the channel's success answer. No channel read confirms it later.
- **Held orders and the alert:** an order held for its address check has no push, so it raises no 4-hour alert. The address warning stands for it.
- **Auto-dispatch off:** the order stays Label created; its push is still queued, and the channel's own dispatch moves the stock.
- **Packing slips:** pdf-lib rather than PDFKit (both in ADR-013): one approved library in fewer places.
- **Shared ports:** the dispatch ports live in `packages/queue` (`shippingDispatchPorts`), because the dependency rules keep order ingest out of web.

## Review

- **T-1201:** `/code-review` (high) found 9; all fixed in #183.
- **T-1202:** `/code-review` (high) found 6:
  - 4 fixed in the fix commit:
    - void after a tried push;
    - the last open line of a partly labelled order;
    - a channel cancellation leaving a held push;
    - one deleted buyer failing a slip batch.
  - 2 for S1:
    - eBay has no idempotency key for a fulfilment, so a retry after a lost answer can record a second one;
    - the website retry choice above.

## Risks and follow-ups

- **SIT host:** Evri's test host is not in its documents. Sandbox mode refuses Evri until the client gives it; live Evri is untested (verify-live).
- **Client UIDs across workspaces:** two workspaces sharing one Evri business account could collide on a client UID at Evri. UIDs are unique per carrier account inside one workspace.
- **eBay carrier code:** `EVRI` (`EBAY_CARRIER_CODES`) is to be checked against eBay's carrier list before go-live.
- **Duplicate eBay fulfilment:** a retry after a lost answer can make a second one (above). The fix would read the order's fulfilments before a retry, which costs an eBay call RL-2 must count.
- **Cancellation timing:** a channel cancellation after an auto-dispatch keeps the order Dispatched (FA-10 has no move back from Dispatched). Its push is cancelled, and the label stays on the reconcile list.
- **30-day warning:** cancellations by a channel resolve it on the next watch, not at once.
- **Order list timing:** the order list now joins each page row to its label and pushes. In one full local run, with every suite's database up at once, the 100,000-order "wide" search took 1,053 ms against its 1,000 ms limit. Alone it passes every time, and the plan checks (indexes, no scans) hold. Watch it in CI.

## Test evidence

- **Red first, each its own commit:**
  - T-1201: `b140b9c`.
  - T-1202: `0a991b8`. It holds the db, web and worker tests and the repository surface, which rejected until built. The rule matcher, the void move and the retry schedule landed with their unit tests.
- **On the final code:**
  - `verify --quick`, depcruise and typecheck;
  - the db suites (dispatch, shipping, stock, orders, groups, outbound, migrate);
  - web shipping and the isolation walker (every shipping route against B's real data);
  - worker outbound (eBay fulfilment against the mock, budget before the send), labels and orders;
  - the full integration run.
- **Fault runs:** by ADR-085, S4's.
