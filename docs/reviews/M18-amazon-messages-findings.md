# Amazon messages milestone findings — round 1 (the last review before the first release tag)

Reviewed: T-1803 (#269), T-0329 (#265), T-1807 (#273) and T-1806 (#274), at **`05138ef`** (merge of #276, 24 Dec 2026), the last commit on `main` before T-1701. Since the last approved commit, `83634c7`. verify.sh: PASS (CI full gate green on `05138ef`, Semgrep included). Locally: 1,087 unit tests, 47 contract tests of the mail mock and 116 integration tests in the 11 files this milestone touched PASS; a real stack built from `05138ef` with the mail mock; the restore drill. Lint rests on CI.
Acceptance re-run: 4/4 PASS

**Verdict: APPROVED. The commit for the first release tag is `05138ef3a70fadcf10481359be185ced76626efe`.** No Blocker or Major is open. The two Minors below do not block the tag.

## Acceptance

| # | Task | Result | Evidence |
|---|---|---|---|
| 1 | T-1803 [AT-28]: a bad signature, an unknown address and another account's order are refused; a reply goes to the relay address only; the text is gone after 30 days | PASS | `amazon-mail.int.test.ts`, and the same on the stack (points 1, 2 and 4). Another account's order waits an hour for its order first, then goes: that hour rests on the test |
| 2 | T-0329 [CS-6]: inbox, thread, reply and set-up on the real routes | PASS | Real browser on the stack: no failed call, no console error; a double click on Send gives one email |
| 3 | T-1807: S5's four findings, tests first | PASS | Red `cf31f93`, fix `fc0b6b7`; see "S5's four findings" |
| 4 | T-1806 [HLT-6][DEL-4]: tests first | PASS | Red `d436d73`, fix `16c7870`; point 5 |

## S1's points

1. **In, read, answered, sent once: PASS.** On the stack:

   | Case | Emails sent | The reply ends as |
   |---|---|---|
   | Five requests at once with one `client_ref`, and one more after it was sent | 1 | sent |
   | The mail server takes the email and its answer is lost | 1 | failed, never sent again |
   | The worker is killed after the email left and before the answer | 1 | failed after the restart, never sent again |
   | The mail server cannot be reached, then is back | 1 | sent |

2. **The words are only in the vault: PASS.** Both databases were dumped whole and every container's log was searched for the texts, subjects, file names and addresses used: 0 hits outside the vault, and none readable in the vault's own dump. A refused email leaves one line with its reason and a count. The file with a virus was not kept, and its download answers 409.
3. **One company never sees another's: PASS.** A member of company two with the Customer Service tab gets 404 on the other company's list filters, conversation, reply, change and file, also when the file is asked for through their own conversation. Set-up answers them 403: it is for admins. They read their own company's conversation and file.
4. **30 and 90 days: PASS.** In a conversation that went on, a message written 80 days earlier had 9.2 days left and a new one 30. After the hourly run the old one was gone and the thread said so. An ended conversation lost its words, its file and the masked address, in both databases; a reply to it gets 409.
5. **An erased buyer's Amazon comment: PASS.** The erasure removed it, the next day's report did not bring it back, and the other buyers' comments stayed. A backup taken before the erasure was restored: the drill cleared the comment again (1) and deleted the 7 vault records again; the marker scan had 0 hits.
6. **Earlier findings: PASS.** No Blocker or Major in `docs/reviews/` or `security/` is open. The six Minors of M04 and M05 without a Resolution line were fixed in T-0411, T-0311, T-0412 and migration 0041, each with a test. **Four Minors are open at `05138ef`:** F-M18-T1805-01 and -02, F-SH-milestone-01 and -02. Their fix (T-1808, #279) came after T-1701, so it is not in the tag. None blocks it (ADR-114). F-M18-T1805-01 must be live before eBay is.
7. **The commit: `05138ef`.** T-1701 (#278) reached `main` inside #279 (`c4b3bd4`), whose own CI run on `main` failed; the next runs passed. M17's contract is in `05138ef`: all 31 of its routes answer 404 to an admin with a valid request.

Also after the tag: #282, a change to one test only. Without it, one Amazon mail test fails between 00:00 and 02:00 UTC, so a CI run on the tag at that hour would be red for that reason alone.

## S5's four findings (T-1807)

| Finding | Result | On the stack |
|---|---|---|
| S5-20261224-01 | Resolved, verified | Unsigned emails of 14 MB and 8 MB were refused in one run with everything else; the worker peaked near 121 MB of 512 and did not restart. 200,000 spaces in a signed email: stored and readable |
| S5-20261224-02 | Resolved, verified | Four emails to a closed client's address were deleted in one run, and the message behind them came in |
| S5-20261224-03 | Resolved, verified for points 1 and 2 | An email sent on with our address in the sender's own lines: refused. Two `From` lines: refused. Point 3 is a check with the real mailbox (`amazon.md`) |
| S5-20261224-04 | Resolved, verified | `https://…`, a bare `evil.co.uk`, `//name` and `mailto:` get 422 |

## Waivers

Two `squawk-ignore ban-drop-constraint` in db-pii 0015: each names its reason and T-1803, and the wider rule is added before the old one goes. In line with ADR-045.

## Fault runs (ADR-085; each planted alone, then reverted)

| # | Fault | Caught by |
|---|---|---|
| 1 | a reply already handed over may be taken again | `amazon-mail.int.test.ts` "a reply that may have gone ends failed…" |
| 2 | a closed workspace keeps its address | the same file, "a closed workspace’s emails go at once…" |
| 3 | every refusal by the vault counts as "away" | the same file, "emails the vault refuses never stop the ones behind them" |
| 4 | feedback that first comes after an erasure keeps its comment | `amazon-reports.int.test.ts` (1 failed) |
| 5 | HTML becomes text before the checks | `mailbox.contract.test.ts` (the 14 MB and 8 MB cases) |
| 6 | a `Delivered-To` the sender added counts | `mailbox.contract.test.ts` (1 failed) |
| 7 | no 90-day limit | `message-text.test.ts` (1 failed) |
| 8 | conversations without the company policy | `amazon-messages.int.test.ts` (a member without the company no longer gets 404) |
| 9 | an expired buyer record clears the comment too | `amazon-reports.int.test.ts` (1 failed) |
| 10 | the next report brings an erased comment back (both guards removed) | `amazon-reports.int.test.ts` (2 failed) |

## F-M18-messages-01 — Minor — Two settings that connecting Amazon and eBay needs are in no deploy file or runbook

Area: Operations. IDs: AMZ-5, AMZ-6, EBAY-3.
Evidence (read in the code; only live mode needs them, so neither the stack nor a test shows it):
- web reads `AMAZON_APPLICATION_ID` and `EBAY_RUNAME` (`apps/web/src/main.ts:241-244`). Neither name is in `infra/`, `docs/ops/` or `docs/ARCHITECTURE.md`.
- Without the first, Connect Amazon answers 409 "Connecting this provider is not available here yet" (`apps/web/src/oauth-exchange.ts`, `consent`). Without the second, the seller is sent to eBay with our plain address in place of the RuName, and nothing here says so.
Required fix: with the server set-up (M22): pass both to web from the deploy settings, name them in the runbook, and let web name a missing one in its log at the start in live mode.
Resolution: fixed in 6843963. Both reach web through `infra/compose/compose.yaml` and stand in `amazon.md` and `ebay.md`; in live mode web logs `provider.setting_missing` with the name. Tests: `apps/web/src/oauth-exchange.test.ts` "[AMZ-5][AMZ-6][EBAY-3] in live mode a missing or empty one is named; the mocks need none" and the one after it.

## F-M18-messages-02 — Minor — After an erasure the list says "Text deleted after 30 days"

Area: Correctness of what the user reads. IDs: CS-6, CS-2, DEL-4.
Evidence: a conversation erased on the day it came in reads "Text deleted after 30 days" in the list and "deleted under the 30-day rule" in the thread. `apps/ui/src/routes/service/amazon-messages.tsx:176`, `amazon-thread.tsx:59`, `thread-parts.tsx:209`; the eBay inbox has the same words (`ebay-messages.tsx:162`).
Required fix: words that are true in both cases, for example "Text deleted". Trivial lane.
Resolution: fixed in 6843963. Both inboxes say "Text deleted", and the thread "The text of this conversation was deleted". Tests: `apps/ui/src/routes/service/amazon-messages.test.tsx` and `ebay-service.test.tsx`.
