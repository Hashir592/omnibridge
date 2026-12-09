# M15 T-1503 findings — round 1 (round 2 check of T-1504 at the end)

Reviewed: T-1503 alone, PR #211 (merged at `a75b860`, head `e6dbad1`, base `a75b860^1`), against `docs/handoffs/20261204-1435-S3-to-S4.md`, ADR-097, ADR-098, `docs/reviews/M15-end-findings.md` and `docs/private/20261204-S5-release1-majors.md`. verify.sh: PASS (CI full gate green on `e6dbad1`: static checks, Semgrep, unit/integration/contract, ui, build/stack/e2e, verify). Locally: targeted integration suites, one probe and three fault runs below.
Acceptance re-run: 3/3 PASS.

## Acceptance

| # | Item | Result | Evidence |
|---|---|---|---|
| 1 | Tests first as their own commits: S4's probes for F-01 and F-02, red before the fix; the PS-040 (3) void; the termination run with its certificate | PASS | Every item has a red commit before its fix (`004a299`, `5e15099`, `fd15b62`, `1ba7d3c`, `eb405f5`, `1b68173`, `2e46206`, `2b321fa`, `0788438`, `05850b4`, `f6c0ee2`). Non-test lines in red commits are compile stubs (`ebay-termination.ts` rejects "not built"), the mock's extra Trading resources, and the `cancelPii` port, not the fix. |
| 2 | S4 checks this PR alone right after merge | PASS | This file. |
| 3 | CI full gate green at merge (Semgrep included) | PASS | PR #211 checks, all green on `e6dbad1`. |

## Earlier findings and S5 items, verified

| Item | Result | Evidence |
|---|---|---|
| F-M15-end-01 | Resolved | `packages/db/src/ebay-revisions.ts`: rows grouped by (account, `external_id`), all locked in id order, one revision per listing, hold on every row. |
| F-M15-end-02 | Resolved | `packages/providers/kit/src/outbound.ts:337-345`: `heldUntil` before the token call and `admit`; deferred with no attempt. |
| F-M15-end-03 | Resolved | `capsFromRates` over `CALLED_RESOURCES`; mock lists an unused low Trading resource. |
| F-M15-end-04 | Resolved | 0070 `listings.ebay_variation`; `coalesce(l.ebay_variation, <sibling check>)` in the target query. |
| S5-20261204-01 | Resolved | `apps/web/src/contract.ts:470-490`: declared length over 512 KB refused unread; the count stops at the first chunk past the limit; `Connection: close`; the iterator is not destroyed, so the 413 is sent. Fault run 1 caught. |
| S5-20261204-02 (+ SAFE-2 carrier switch) | Resolved | `apps/worker/src/labels.ts:255-260`: `gate` read inside the slot, before `parcelSending`; maintenance or `paused_at` throws a 60 s `GovernorWait`. Web `createLabels` and `shipTogether` answer 409 in maintenance. Fault run 2 caught both tests. One Minor: F-M15-T1503-02. |
| S5-20261204-03 | Resolved | `websiteSignedPrefix` (contract) used by the adapter (`url.pathname`) and the verifier (`request.url` without query). Matches the PRD v1.4 addendum. |

## Checklist notes (no finding)

- **Tenancy:** `ebay.terminate` runs under `runWorkspace`, which gives the job every company of the workspace, so `ChannelAccountRepository.list` sees every eBay account, archived ones included. 0074's table is definer-only with forced RLS; every console function calls `console_require`; worker functions are granted to `ob_worker` only. `ebay_budget_used` (0071) returns app-wide counts only.
- **PII:** the certificate and the termination tables hold IDs, dates and counts only. The void's `cancelPii` uses ingest's `cancel:<orderId>` key, so the two never delete twice.
- **Migrations:** 0070, 0071, 0075 expand-only. 0072 builds the index concurrently; 0073 swaps the primary key onto it with a waiver line (ADR-045 form), `lock_timeout` 1 s. The old app inserts one listing per write with a bare `ON CONFLICT DO NOTHING`, which still holds under the wider key.
- **Batching by SKU:** levels in one write are matched by SKU; `listings_external` makes SKUs unique per account, so a level never replaces another listing's.
- **VAT:** the void of a channel-cancelled order writes no VAT, the same as ingest's own cancellation path.

## F-M15-T1503-01 — Major — Batching puts healthy listings into a write held until eBay's reset

Area: Rate limits, Correctness  IDs: INV-8, EBAY-8, EBAY-9, RL-2

Evidence:
- A write the revision guard holds is deferred by `writes.defer(…, { until: reset, attempted: false })` (`packages/providers/kit/src/outbound.ts:387-394`). It stays `state = 'pending'`, `paused_reason IS NULL`, `attempts = 0`, `next_attempt_at` = midnight Pacific.
- `joinWaiting` (`packages/db/src/stock.ts`, T-1503) joins any write of the account that matches exactly that: `state = 'pending' AND paused_reason IS NULL AND attempts = 0 AND next_attempt_at > now`. So when the budget is past half, a held write takes in other listings' changes (up to 25, or 4 for Trading). `heldUntil` then holds the whole write until the reset. Later changes to those listings go into the same write through `setLevel`, so they stay stuck too.
- The same happens the other way round. A listing at or near 240 revisions can join a healthy waiting write. When `admit` finds it full, the whole write is held (S3's "known limitation").
- Probe: a temporary test in `packages/db/src/stock.int.test.ts`, removed afterwards; `git status` is clean. Listing A's write is held to `now + 10 h`, as `RevisionHeld` does. The budget is at 600/1000, and listing B's stock changes. Result:
  `S4PROBE [{"held":true,"levels":[{"sku":"BB-BAM-M100","quantity":9},{"sku":"BB-TWO-a6e67e","quantity":8}],"due":"2026-11-22T20:00:00.000Z"}]`
  B joined A's held write and waits 10 hours. B is not on hold and nothing tells the user.
- Impact: on a busy day (budget past half), one listing at its revision limit can keep the eBay stock of up to 24 other listings unchanged for up to a day. Stale stock on eBay is overselling, and no notice names those listings.

Required fix (simple, no splitting of writes):
1. `joinWaiting` joins only a write still inside its debounce window (`next_attempt_at <= now + EBAY_DEBOUNCE_MS`) and none of whose listings has `revision_hold_until > now`.
2. A listing whose eBay listing (same account and `external_id`) has `revision_hold_until > now`, or has already reached `EBAY_REVISIONS.alert` (200) today, is never batched: it gets a write of its own, as before T-1503. So a batch never carries a listing that can reach the hold. The known limitation then only applies to a listing that goes from under 200 to 240 inside one batch, which cannot happen with one revision per send.
3. Tests first, citing `[EBAY-9][INV-8]`:
   - the probe above: B gets its own write, due inside the debounce;
   - a listing at 200 revisions today, with the budget past half, is not joined to another listing's waiting write.

Resolution: fixed in T-1504 (ADR-099). Red `e682561`, fix `c02bbf0`. `joinWaiting` (`packages/db/src/stock.ts`) never batches a listing whose eBay listing is on hold or at 200 revisions today, and joins only a write still inside its debounce minute with no such listing in it. Your probe is the first test (B gets its own write, due inside the minute); the second checks a listing at 200 both ways round. The red tests find each write by SKU in the fix commit, as two writes made at one test instant have no fixed order.

## F-M15-T1503-02 — Minor — A label job held by a switch reads the full buyer record every minute

Area: PII, Performance  IDs: SAFE-2, SAFE-3, invariant 20

Evidence: `apps/worker/src/labels.ts`. `deps.vault.readFull({ purpose: 'label' })` (about line 228) and `f.credential` run before the parcel loop. The switch is read only inside the slot (line 255). While maintenance or the carrier's kill switch is on, each held `labels.create` job comes back every 60 s and makes one logged read-full of the buyer record each time, for as long as the switch is on (a restore can take hours). Nothing leaves OmniBridge, but the vault's read log fills, and buyer data is decrypted for nothing during the very window ADR-083 (b) means to keep quiet.

Required fix: read `deps.gate` once before `readFull` too (same `GovernorWait`), and keep the check inside the slot as the guard just before the send. Test: a held job makes no `readFull` call.

Resolution: fixed in T-1504. Red `9dcb86a`, fix `e41d264`. `labels.create` reads the switches once before `vault.readFull` (same governor wait); the check inside the slot stays the guard before the send. Test: a job held by maintenance, then by the kill switch, makes no full read; once both are off it makes one and the label is bought.

## Fault runs (ADR-085)

One fault at a time, the named tests run, the file restored (`git status` clean after each).

| # | Fault | Test | Result |
|---|---|---|---|
| 1 | Website `preParsing` no longer counts bytes past 512 KB | web `website-inbound` "[WEB-2][OPS-10] … over 512 KB … (S5-20261204-01)" | caught |
| 2 | `labels.create` ignores maintenance and `paused_at` | worker `labels` "[SAFE-3][SHIP-4] …" and "[SAFE-2][SHIP-4] …" | both caught |
| 3 | Void of a channel-cancelled order skips the reservation release | db `shipping-dispatch` "[SHP-5][INV-3][DEL-1] …" | caught |

## Round 2: T-1504 checked (9 Dec 2026)

Reviewed: T-1504, PR #215 (merged at `6cb0712`, head `118fc6d`), together with this review (S1's paste of 9 Dec). CI full gate green on `118fc6d` (Semgrep included). Verdict: **CONTINUE**. Both findings are resolved and verified; 0 Blockers and 0 Majors are open.

| Item | Result | Evidence |
|---|---|---|
| F-M15-T1503-01 | Resolved, verified | Round 1's probe re-run on `main`: B now gets its own write, due in 60 s (`10:01`), and A's held write carries A alone (`20:00`). `busyListing` covers every row with the same account and `external_id` (on hold, or at 200 or more revisions today), both for the joining listing and for every listing of the write it would join. The fix commit also changed the red test's assertions, but only to compare writes in a fixed order (same-instant writes). The due-time check is kept, so the test is not weakened. |
| F-M15-T1503-02 | Resolved, verified | `labels.create` calls `f.held` before `vault.readFull`, and again inside the slot just before the send. |
| Acceptance: red test first; a batch with one held listing sends the others at once | PASS | Red commits `e682561` and `9dcb86a` hold tests only; fixes `c02bbf0` and `e41d264` follow. |
| Acceptance: CI full gate green at merge | PASS | PR #215 checks, all green. |
| cross-spawn (ADR-093, PS-041) | PASS | `e1dba7d` removes 7.1.0 from `minimumReleaseAgeExclude`. `4db9d07` moves ADR-092's override to `cross-spawn@7: 7.1.2` (MIT); the lockfile holds 7.1.2 only. `pnpm audit --audit-level high` finds no high or critical advisory. On `main`, PS-041 still reads "Proposed" and there is no ADR-100 line yet: S1 to record it. |
| S5-20261204-01 and -02 public text | PASS | Both sections of `docs/reviews/security/20261204-release1.md` match the private text word for word, each with a Resolution line. |

Fault runs (one at a time, file restored, `git status` clean after each):

| # | Fault | Test | Result |
|---|---|---|---|
| 4 | `joinWaiting` lets an on-hold or busy listing join | db `stock` "[EBAY-9][INV-8] F-M15-T1503-01 …" (both) | caught |
| 5 | `labels.create` skips the switch check before `readFull` | worker `labels` "[SAFE-2][SAFE-3][DP-7] F-M15-T1503-02 …" | caught |
| 6 | `joinWaiting` loses its debounce-minute bound | db `stock` "F-M15-T1503-01 …" | not caught (note) |

Note (no finding): fault 6 is not caught because the busy-listing check already refuses a held write, so in the case the finding covers, the one-minute bound is a second guard. It still stops a change from joining a write deferred for hours for another reason (the budget's own wait), and no test names that case. Worth one test line in a later eBay task; nothing is wrong today.
