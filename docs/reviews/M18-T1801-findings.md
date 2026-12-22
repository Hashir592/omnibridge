# M18 T-1801 critical PR findings — round 1 (ADR-077, ADR-104)

Reviewed: T-1801 Amazon core, PR #235 (head `adafbe9`, merge commit `ce8f97c`, merged 19 Dec 2026 22:50 UTC). Contract #231 was already merged. verify.sh: PASS. CI full gate green on the PR (all 8 checks, Semgrep included). Locally, `verify --quick` did not finish: lint ran this machine out of memory twice (once with Node's default heap, once with a 6 GB heap). That is a limit of this machine, not a fault in the code. Lint and the rest of the gate rest on CI's green run, and so do the integration suites, which were not re-run here. The points below come from reading the code at `ce8f97c`, plus one scratch probe (F-02).
Acceptance re-run: 2/3 PASS, 1 PARTIAL (the route walker part of item 2, see F-03).

T-0324 (#236) is not reviewed here. It goes with the M18 milestone review, as S2 asked.

## Acceptance

| # | Item | Result | Evidence |
|---|---|---|---|
| 1 | Tests first, citing IDs: [INV-9] FBA no stock and no buyer; [AMZ-6] a bad state refused; [AMZ-7] a second workspace refused and told nothing; [AT-11] revoked within the hour, warnings on days 1, 5 and 9, deleted on day 10, re-authorising cancels; [RL-1] 429s never pass the bucket and share no code with eBay; [AT-4] a sale elsewhere lowers the Amazon quantity | PASS | `stock.int.test.ts` (AT-4, INV-9); `apps/worker/src/amazon.int.test.ts:375` (FBA, no buyer); `apps/web/src/amazon.int.test.ts:296, 361`; `amazon-watch.int.test.ts:172, 226, 254`; `governor.test.ts` in both packages; dependency-cruiser keeps the governors apart. All green in CI. AMZ-7's refusal holds, but its ID can be held by a forged claim (F-01). |
| 2 | Marker scan and route walker cover the new tables and routes | PARTIAL | The marker scan covers the new tables (whole-dump scan; they hold IDs and dates only). The walker lists all five Amazon routes, but it runs four of them against handlers that are not configured, so they prove nothing (F-03). |
| 3 | CI full gate green at merge (Semgrep included) | PASS | PR #235 checks: static, unit/integration/contract, ui, build/stack/e2e, semgrep, verify (full gate) all SUCCESS. |

## Focus points from S3's paste

1. **`apps/web/src/amazon.ts`.**
   - The return is bound to the browser by a `__Host-` cookie: HttpOnly, Secure, Lax, 10 minutes. The state is compared in constant time before anything is used up.
   - The login step follows only `https` links with no port and no user info, on the five Amazon hosts, under `/apps/authorize/confirm/`.
   - The refusals (`ReturnRefused`, `SellerAlreadyConnected`, `WorkspaceLimitReached`, `NotAMember`) are thrown inside `runMember`, so the account and the token are undone with the transaction.
   - The session cookie is Strict, so it cannot come back from Amazon. Binding to the browser plus a re-check of role and company in `runMember` is the right stand-in for AMZ-6's "bound to the session". No finding beyond F-01.
2. **Clock guards and day 10.**
   - `startDeletion` only starts a clock that is not running, so day 10 never moves.
   - `markWarned` and `markDeleted` match the clock's exact `deletion_started_at`. That value is always written from a JS `Date`, so the millisecond comparison holds.
   - Day 10 marks the account deleted, queues `requestDeletion('amazon_revocation')` keyed by the clock, and removes the tokens, all in one transaction. Each job runs in `runWorkspace` (`packages/queue/src/runtime.ts`), so the `companyIds: []` sweep context sees every company.
   - What day 10 keeps in db-main is PS-044 (1) and waits for S1 (see "For S1" below).
3. **The kit.**
   - `beforeRetry` admits and counts every retry after a 429 and stops on an empty bucket.
   - `governsCalls` admits each Amazon call on its own.
   - `ProviderPending` defers without spending an attempt, and the 2-hour patience ends a feed with `amazon.feed_timeout` per SKU.
   - One weakness: the patch loop under the bucket (F-02).
4. **`stock.ts`.**
   - A write with `progress` is never changed, joined, left or cancelled (`setLevel`, `joinWaiting`, `leaveWrite`, `cancelPending`).
   - A newer level waits in a write of its own. If the slow feed lands after it, the existing `#reorderGuard` sends the target again, so Amazon is not left with the feed's older number. No finding.

S3's two items left open: (a) AMZ-2 is checked only when a consent starts. S4 agrees with PS-044 (7)'s proposed follow-up, and F-01's fix also stops forged claims from using up the 25. (b) A clock first seen after day 10 deletes with no warning. Accepted: the watch runs hourly, so this needs the worker to be down for days, and AMZ-13's 30-day limit argues for deleting.

## F-M18-T1801-01 — Major — a forged seller ID can stay held after the first call

Area: Security / Tenancy. IDs: AMZ-7, AMZ-6, AMZ-2.
Evidence (made public after the merge, ADR-081; the attack and S5's fix are in `docs/reviews/security/20261220-M18-T1801.md`, S5-20261220-01, the same defect):

- `apps/web/src/amazon.ts:266-272`: the callback checks only the shape of `selling_partner_id`. Nothing in web ties it to the code.
- `apps/worker/src/amazon.ts:160-175`: when `sellsInUk` is false, `isSeller` is never called. The handler returns `no_uk_marketplace` with the seller ID and the token still in place. Only the `!own` branch (line 176) calls `refuseSeller`.
- `apps/worker/src/amazon.ts:166-167`: an `AuthFailed` at the first call goes to `callFailed`, which throws `PermanentJobError`. The claim stays until the revoked clock ends on day 10, and an attacker can repeat it.
- `apps/worker/src/amazon.int.test.ts:252`: the no-UK test checks `checkedAt` only, so the held ID goes unnoticed.

What S4 adds:

1. **The 25 limit is spent too (AMZ-2).** `app.amazon_authorisations()` counts every row whose `selling_partner_id` is not null (0080). Each held forged claim therefore takes one of the 25 Draft authorisations. A few repeated holds deny onboarding to every workspace, not only to the target. The fix below clears that as well; the test should assert the count.
2. **Order of checks.** The simplest correct shape: run `isSeller` before `sellsInUk` (or whatever the outcome), and give the claim up in every outcome that does not confirm an account that was never confirmed. This is S5's fix in a different order. Either is fine.

Required fix: S5's, plus a check that the authorisation count drops back.
Resolution: fixed by S3 (#243, commit `8e3967f`, tests first in `f3a27ec`; merge `e19a26a`). The first call gives an unconfirmed claim up, seller ID and token, when the seller has no UK marketplace or Amazon refuses the token (`releaseUnconfirmed`, `apps/worker/src/amazon.ts`). The health code stays. The no-UK test now asserts the seller ID, the token and that `authorisationsUsed()` drops back; a new `[AMZ-7][AMZ-2]` test covers the refused token. An account confirmed earlier keeps both. To verify: S4 (M18 milestone), S5 (re-check).

## F-M18-T1801-02 — Major — an Amazon stock write of 6 to 20 SKUs can stall: after a governor wait, every attempt starts again at the first SKU

Area: Rate limits / Correctness. IDs: INV-8, RL-1, AMZ-9 (supports INV-4).
Evidence:
- `apps/worker/src/outbound.ts` (`amazonStockPush`): up to 20 levels go one `patchListingsItem` each, in a loop, each through `write.call`. `write.call` (`packages/providers/kit/src/outbound.ts`, `attempt.call`) runs `admit(api)` first, and that throws `Wait` as soon as the seller's bucket is empty.
- `runOutboundSend` turns `Wait` into a deferral with `attempted: false`. No attempt is spent and nothing is kept of the patches already made, because `progress` is set only by `ProviderPending`. The next attempt starts again at level 1.
- The bucket is `listings.patchListingsItem: { rate: 5, burst: 5 }` (`packages/governors/amazon/src/governor.ts`). Starting full, a run of N patches has about 5 + 5·N·L tokens, where L is one call's round trip in seconds. It stops at N ≈ 5 / (1 − 5L): about 10 SKUs at 100 ms, about 6 with a fast answer.
- Each retry comes after the bucket's short wait (about 200 ms). It refills only part of the bucket, spends it again on the SKUs already sent, and stops at about the same place.
- On a quiet account nothing joins the write to push it past 20 into the feed path. The SKUs past the stop point therefore never reach Amazon, the write stays `pending` and never dead-letters, and the account can oversell.
- A probe of the same bucket rule as `AmazonBucketRepository.take`, a 1 s dispatch delay and a restart at SKU 1 (a scratch script, not committed) gives these results over 50 attempts:
  - 5 ms answers, as from the mocks: each attempt stops after 5 SKUs, so any write of 6 or more stalls on the dev and staging stacks.
  - 100 ms answers: each attempt stops after 9.
  - 150 ms answers: 20 SKUs stop after 17.
- The tests pass only because they use a stub governor that always admits (`apps/worker/src/amazon.int.test.ts:492`, 2 levels). No test runs the patch path against the real bucket.

Required fix (tests first): a later attempt must never send again what an earlier one already got through. Either of these:
- **(a), preferred.** When the governor says wait partway through the loop, throw `ProviderPending` with `progress` holding the SKUs already answered and their outcome, for example `{ patched: [{ sku, outcome }] }`, IDs and codes only, 7a. The next attempt patches only the rest, then returns all the results together. The stock engine already leaves a write with `progress` alone.
- **(b)** Await a governor wait inside `write.call` when it is short (≤ 2 s) instead of throwing.

Test, citing `[INV-8][RL-1]`: the real `AmazonGovernor` (`burst 5`) and an adapter that answers at once. A 12-level write settles with 12 results within a bounded number of sends, and each SKU is patched exactly once.
Resolution: fixed by S3 as option (a) (#243, commit `8e3967f`, tests first in `f3a27ec`; merge `e19a26a`). SKUs Amazon has answered stay in `progress` and are never sent again. Test: `[INV-8][RL-1] with the real governor (a burst of 5), a 12-level write patches each SKU exactly once…` (`apps/worker/src/amazon.int.test.ts`). To verify: S4.

## F-M18-T1801-03 — Major — the route walker does not reach the real Amazon handlers

Area: Tenancy / Requirement coverage (invariant 4). IDs: AT-1, AT-2, SEC-3 (supports AMZ-6, AMZ-7).
Evidence:
- `apps/web/src/isolation.int.test.ts:1037-1045` walks `connectAmazon`, `getAmazonConnection`, `amazonConnectLogin` and `amazonConnectCallback`.
- The walker's `connections` options (lines 723-790) have no `amazon` part, so `app.ts:281-285` builds `amazonHandlers(undefined, …)`.
- That stub answers 404 or 503 to every caller: owner, cross-tenant, a child with no ticks, or anonymous. The walk passes without running the company check, `AmazonAccountRepository.get` under RLS, or the state rules.
- `getAmazonConnection` is also given `b.account`, which is not an Amazon account.
- The behaviour itself is proven elsewhere (`apps/web/src/amazon.int.test.ts:361, 534`) and the code reads correctly, so this is missing coverage, not a leak.

Required fix: give the walker's `connections` a real `amazon` part (`AmazonAccountRepository`, `ChannelAccountRepository`, a `firstCall` stub) and an authorised Amazon account in workspace B. Then pass B's Amazon account to `getAmazonConnection` and B's company to `connectAmazon`. Expect 404 for A, 403 for a child without the Connections tab, and 401 for anonymous. The two public pages should then run the real state rules (a state A did not create: `state_invalid`, nothing stored).
Resolution: fixed by S3 (#243, commit `8e3967f`, tests first in `f3a27ec`; merge `e19a26a`). The walker's `connections` has the real `amazon` part, and workspace B has an authorised Amazon account (`apps/web/src/isolation.int.test.ts`); `getAmazonConnection` and `connectAmazon` are aimed at it and at B's company. To verify: S4.

## For S1 (not scored)

- **PS-044 (1), what day 10 keeps.** AMZ-13 and 7.3 ask for all of the Amazon account's data to go, except the statutory finance subset. As built, day 10 deletes the vault records, the tokens and the seller ID. db-main keeps the orders and order lines, plus the listings read from Amazon's report (titles, ASINs, quantities), sync cursors, stock writes and their payloads.
  - S4's view: orders with their VAT and money snapshots are the finance subset, and the ended listings that order lines point to may stay as IDs. Listing titles, report data, cursors and the outbound payloads are not statutory and should go on day 10.
  - Please rule before Amazon goes live (M22), because it changes what DEL-3's certificate says.

## Verdict

FIX REQUIRED: 0 Blockers, 3 Majors, 0 Minors. Under ADR-077, S3 fixes the Majors in the first commit of its next task. F-01 is fixed once, together with S5-20261220-01. The M18 milestone review verifies all three.
