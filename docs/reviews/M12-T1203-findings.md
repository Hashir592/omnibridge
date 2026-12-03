# M12 T-1203 findings — round 1

Reviewed: T-1203 (#195, `d61d9a1`, `601460e`, `5f623cb`), merged to `main` as `3a77b50`. verify.sh: PASS (#195's CI: every gate job green, Semgrep included).
Acceptance re-run: 3/3 PASS.
Earlier findings file: `docs/reviews/M11-M12-end-findings.md` (F-M12-end-01 to -07); each resolution is checked below.

Reviewer: S4, 3 Dec 2026.

## Acceptance

| Item | Result | Evidence |
|---|---|---|
| Tests first as their own commits: F-01 (a) and (b) and F-02 probes, red before the fix | PASS | `d61d9a1` holds only tests (`shipping-dispatch.int.test.ts`, `labels.int.test.ts`, `outbound.test.ts`, web `shipping.int.test.ts`); the fault runs below turn each red again |
| S4 checks this PR alone right after merge | PASS | this file |
| CI full gate green at merge (Semgrep included) | PASS | #195 checks: static, semgrep, unit/integration/contract, ui, build/stack/e2e, verify (full gate) all SUCCESS |

## Earlier findings: resolutions checked

| Finding | Verified | How |
|---|---|---|
| F-M12-end-01 (Major) | Yes | Code: 0066 `channel_shipped_at`, set once at ingest only when `rawChanged` (`orders.ts:904`); `#release` filters on member date, order date, `channel_shipped_at` and status (`shipping.ts:1897`); the void refuses on `channel_shipped_at`. Fault runs 0, 1, 2 caught. Partial shipments (SHP-8) checked: `orders.dispatched_at` is set only when every line is out, so a second partial label still dispatches. |
| F-M12-end-02 (Major) | Yes | `first_attempted_at` set by `sent`, `defer(attempted)`, `fail(attempted)` and the stale-claim redispatch; `resendTracking` never touches it; the void refuses on it and cancels only writes never tried. Fault runs 3, 4 caught. |
| F-M12-end-03 | Yes | Route answers 404 before any read with the setting off; the test asserts 404 and no vault read. Not re-run locally (the web suite ran out of memory on this machine); CI green. The shipping screen reads `PACKING_SLIPS` from its mocks until S2 wires the setting. |
| F-M12-end-04 | Partly | The race test exists and the lease closes the plain double delivery. A new gap in the lease release: F-M12-T1203-01. |
| F-M12-end-05 | Yes | `apps/worker/src/outbound.test.ts` pins both operations. |
| F-M12-end-06 | Yes | The void resolves for every member. Fault run 5 caught. |
| F-M12-end-07 | Yes | 0067 validates; `convalidated` test. `lock_timeout` 1 s, SHARE UPDATE EXCLUSIVE only. |

## Fault runs (ADR-085)

One fault at a time, the named suite run, the file restored (`git status` clean after each).

| # | Fault | Suite | Result |
|---|---|---|---|
| 0 | Void ignores `channel_shipped_at` | db `shipping-dispatch` | caught |
| 1 | `#release` drops the order-date, channel and status filter | db `shipping-dispatch` | caught |
| 2 | Ingest sets `channel_shipped_at` without `rawChanged` | db `shipping-dispatch` | caught (the read-back test) |
| 3 | Void ignores `first_attempted_at` | db `shipping-dispatch` | caught |
| 4 | `fail(attempted)` does not mark `first_attempted_at` | db `shipping-dispatch` | caught |
| 5 | Void resolves the alert only when `alerted` | db `shipping-dispatch` | caught |
| 6 | Label job treats `busy` as nothing to do | worker `labels` | caught 1 run in 3 (the test is a race) |
| 7 | Label job never releases its lease on an error | worker `labels` | **missed** (db `shipping.int` covers `parcelReleased` alone, not the job) |
| 8 | Slip setting not checked | web `shipping` | not run locally (out of memory); by reading, the test's 404 assertion fails without the check |

## F-M12-T1203-01 — Minor — A second delivery's error frees the first delivery's parcel lease

Area: Correctness, Concurrency  IDs: EVRI-3, AT-12

Evidence: `apps/worker/src/labels.ts:276`. The `catch` around `f.slotted(...)` calls `parcelReleased` for every error that is not `AuthFailed` or `ProviderRejected`. That includes a full carrier cap (`SlotsFull`, turned into `GovernorWait` by `slotted` before `parcelSending` runs) and a database error inside `parcelSending`. In both cases this delivery never took the lease, so it frees the lease of the delivery that is posting. `parcelReleased` clears `in_flight_until` with no check of whose lease it was.

Probe (temporary test in `labels.int.test.ts`, removed after): delivery A takes the lease (`parcelSending` → `pending`); delivery B meets a full cap and throws `GovernorWait`; B comes back with A still in flight:
`PROBE extra posts while A in flight: 1` (expected 0).

That second post meets Evri's duplicate check, so the parcel can end `unknown` and go to the reconcile list though A bought it. This is the harm F-M12-end-04 described, in a narrower window (a redelivery at the same moment as a full cap or a database error). Nothing is bought twice.

Fault runs 6 and 7 add to it: the only worker test of the lease is a race that catches a missing `busy` check 1 run in 3, and nothing in the worker proves the release after a lost answer.

Required fix:
1. Release only a lease this attempt took: set a flag after `parcelSending` returns `pending` or `requesting` (not `busy`), and call `parcelReleased` in the `catch` only when it is set. Or have `parcelSending` return the lease's `in_flight_until` and make `parcelReleased` clear it only when it still matches.
2. Tests: the probe above as a deterministic worker test (B's full cap leaves A's lease; B's return posts nothing), and one that the lost-answer retry posts again because the failed attempt released its lease (fault 7 must go red).

Resolution: T-1501 first commits. `3bcaca6` (tests, red first: B's full cap freed A's lease) and `2c3b186` (the fix: `lease.taken` is set only after `parcelSending` returns pending or requesting, and the `catch` releases only then). The lost-answer test goes red with fault 7 planted (release never taken). Tests: the two "F-M12-T1203-01" tests in `apps/worker/src/labels.int.test.ts`.

## Notes (no finding)

- **Backfill of `channel_shipped_at`:** orders already shipped before 0066 have none. The void's older checks (Dispatched with no member date, Delivered or later) still cover them, and there is no production data yet. No action.
- **Lease length:** 2 minutes against the Evri client's worst case of 65 s (3 × 15 s plus waits, `carrier.ts:81`). Long enough.
- **Local runs:** the web integration suite's start-up timed out at 10 s, and then ran out of memory, on this machine today. CI is the gate (ADR-054); a heap note only.

## Verdict

T-1203: **CONTINUE** (no open Blocker or Major; one Minor).
M11 + M12 milestone: **APPROVED**. F-M12-end-01 and -02 are fixed and verified by fault runs, the gate is green, and every acceptance item passes. F-M12-T1203-01 is a follow-up for S3's next task's first commits.
