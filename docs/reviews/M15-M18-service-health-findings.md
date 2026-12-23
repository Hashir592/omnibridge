# Customer service and health milestone findings — round 1 (ADR-108, ADR-110)

Reviewed: T-1802 (#251), T-1502 (#257), T-1505 (#267), T-0327 (#249), T-0328 (#256), T-2203 (#254), S4's Minors 02 to 05 (#262) and PS-050 (#258), all on `main` at `83634c7`. T-1805 has its own verdict in `M18-T1805-findings.md`. Not reviewed here: T-1803, T-0329 and the finances reads. verify.sh: PASS (CI full gate green on `83634c7` and on each PR, Semgrep included). Locally: 1,013 unit tests and 295 integration tests PASS (both parts together); a real stack built from `83634c7`, with the mocks; the same stack again from an empty database. Lint rests on CI.
Acceptance re-run: 15/15 PASS

**Verdict: APPROVED.** No Blocker or Major. Two Minors, which can wait.

## Acceptance

| # | Task | Item | Result | Evidence |
|---|---|---|---|---|
| 1 | T-1802 | [CS-5] one request per order, ever | PASS | On the stack: 4 orders, 4 requests at the mock, and no more over three simulated days. Fault 1 caught. |
| 2 | T-1802 | CI full gate green at merge | PASS | #251 |
| 3 | T-1502 | Message content only in the vault, gone at 30 days | PASS | `ebay-messages.int.test.ts` 21 of 21. A dump of db-main holds neither the buyer's words nor our reply. |
| 4 | T-1502 | CI full gate green at merge | PASS | #257 |
| 5 | T-1505 | Tests as S5 lists them, seen red | PASS | S5's two findings, below. |
| 6 | T-1505 | [CS-2] gone at 90 days in a conversation that stays active, also after a full read | PASS | Fault 3 caught by three tests. |
| 7 | T-1505 | CI full gate green at merge | PASS | #267 |
| 8 | T-0327 | Tests cite HLT-1 and AT-22 | PASS | `apps/ui/src/routes/health` |
| 9 | T-0327 | CI full gate green at merge | PASS | #249 |
| 10 | T-0328 | Tests cite CS-1 and HLT-3 | PASS | `apps/ui/src/routes/service`, `ebay-health.test.tsx` |
| 11 | T-0328 | CI full gate green at merge | PASS | #256 |
| 12 | T-2203 | [PLAT-1] from an empty database to a first workspace with its admin invited; a normal user's email is refused; the link works once and is in no log | PASS | By hand, point 5 below; `operator.int.test.ts` |
| 13 | T-2203 | [TEN-7] a taken-back invite no longer works; a workspace with an admin is refused | PASS | `operator.int.test.ts`, `people.int.test.ts`, `auth.int.test.ts` |
| 14 | T-2203 | [NFR-3] a crashed and a timed-out last try reach the dead-letter queue, and the account's next job runs | PASS | `jobs.int.test.ts`; on the stack, point 5. Fault 4 caught. |
| 15 | T-2203 | CI full gate green at merge | PASS | #254 |

## S1's points

1. **Review requests.** The order is marked as asked, and that is saved, before the request goes out. A lost answer or a crash never frees it.
2. **Messages.** A reply whose answer from eBay was lost, and which was also submitted twice, reached the buyer once: the second try found it in the conversation. If it is not found there, it ends as failed and is not sent again.
3. **T-1505: both S5 findings are closed.**
   - S5-20261223-01: on the stack, an erasure request by username cleared the buyer's 4 feedback comments and our 2 replies, and a dump of db-main held none of those words afterwards.
   - S5-20261223-02: a phone number in a buyer's comment is stored as "[removed]", and a reply with one is refused with 422 and a clear sentence.
   - Refused operator commands are kept with their reason and never the email (seen: three refusals, three rows).
4. **The screens, on the real stack.** Amazon and eBay have separate pages for health and for customer service; no page shows both.
   - Unknown is never 0: an account not read yet shows "on its way" or dashes, a missing metric shows a dash and no dot on its scale, and Amazon's positive counts, which its report leaves out, show dashes. A real 0 shows as 0.
   - A child without the tab gets 403 on all five routes tried.
5. **T-2203.** The runbook was followed from a database with no user: `add`, the link, a password, two-step sign-in, the terms, the console, a workspace, a company and the first admin's invite. That admin then signed in to their own workspace with an empty Orders page. (That page says "No orders match these filters" and offers "Clear filters", although no filter is set and there are no orders yet: worth one better sentence when S2 is there next.) `new-link` and `remove` work as written, and `remove` ended the operator's session at once. An order read failed the way pg-boss fails one was released within a minute, and the account's next read ran 2 s later.
6. **S4's Minors 02 to 05 (#262): resolved and verified.** Each has a test that fails without its fix (faults 5 to 8).
7. **PS-050.** The public site built with the new version is the same, byte for byte, as the build of 15 December. All 10 pages open at desktop and phone width. The only screen with charts, Sales & Profit, passes its browser test and looks right by eye, tooltip included. It has no older picture to compare with.

## Fault runs (ADR-085; each planted alone, then reverted)

| # | Fault | Caught by |
|---|---|---|
| 1 | a lost answer frees the review request | `amazon-reviews.int.test.ts` (1 failed) |
| 2 | a retried reply is sent without looking first | `ebay-messages.int.test.ts` (3 failed) |
| 3 | no 90-day limit on message text | same file (3 failed) |
| 4 | jobs failed by pg-boss are not released | `jobs.int.test.ts` (2 failed) |
| 5 | Re-authorise ignores the 25 places (Minor 02) | `amazon.int.test.ts` in web (1 failed) |
| 6 | the open page never reads the list again (Minor 03) | `connections/amazon.test.tsx` (1 failed) |
| 7 | an Evri answer without our parcel is a refusal (Minor 04) | `evri/src/index.test.ts` (1 failed) |
| 8 | the card does not follow a saved secret (Minor 05) | `connections/amazon.test.tsx` (1 failed) |

## F-SH-milestone-01 — Minor — Connecting eBay before its app keys are set gives a server error

Area: Correctness. IDs: EBAY-1 (since T-0701, not this milestone).
Evidence: on a new stack, `POST /connections/:id/authorise` for an eBay account answered 500 `internal_error`. `flows.consent` throws `OAuthNotConfigured` (`apps/web/src/oauth-exchange.ts`), and the route (`apps/web/src/connections.ts`) catches only "no consent page". Every environment is in this state until an operator saves the eBay keys, and the user is told only to try again. Amazon in the same state sends the seller to Amazon's page first, and the exchange fails when they come back.
Required fix: both channels answer 409 before the consent page, with a sentence such as "eBay is not set up yet. Ask OmniBridge support."; one test for each.
Resolution: fixed in T-1808 (S3, 24 Dec 2026). While an app key is missing, both channels answer 409 `not_set_up` before the consent page: "eBay is not set up yet. Ask OmniBridge support.", and the same for Amazon, which then takes none of its 25 places. The Connections screen showed every 409 as "This account uses an API key"; it now says that the channel is not set up. Tests: `[EBAY-1]` in `apps/web/src/connections.int.test.ts`, `[AMZ-2]` in `apps/web/src/amazon.int.test.ts`.

## F-SH-milestone-02 — Minor — The public home page breaks its own security policy, and its drawing loses its timing

Area: Correctness (site). IDs: none of its own (since T-0321, `eb1171a`; not PS-050).
Evidence: the seven `style="--i:…"` attributes in `apps/site/src/pages/index.astro` (lines 107 and 118) are refused by the site's `style-src 'self'`. Each visit logs seven errors, and the lines of the drawing appear at once instead of one after another. The finished drawing is right.
Required fix: put the delays in the stylesheet, by `nth-child`. Do not loosen the policy.
Resolution: fixed in T-1808 (S3, 24 Dec 2026). The seven delays are in the page's stylesheet, by `nth-of-type`; the policy is unchanged. `apps/site/src/policy.test.ts` refuses an inline style on any page, and `tests/e2e/site.spec.ts` fails when a page logs an error.
