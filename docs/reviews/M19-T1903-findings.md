# M19 T-1903 findings — round 1 (critical PR, ADR-116 (15), PS-057)

Reviewed: T-1903 (#317, merge `f17d149b`), read on `main` at `a771b236`. verify.sh: PASS (CI full gate green on the PR and on `a771b236`, Semgrep included). Locally: 38 unit tests of `ads-rules` and the 54 integration tests around rules and edits PASS, plus the probes below. No faults were planted.
Acceptance re-run: 5/5 PASS

**Verdict: FIX REQUIRED.** No Blocker. Two Majors, both for the first commit of S3's next task. The caps, the order of rules, the dry run and "once" hold.

## Acceptance

| # | Item | Result | Evidence |
|---|---|---|---|
| 1 | No run goes past a cap, a minimum or a maximum; zero never matches ACOS by accident | PASS | Own arithmetic: 400,000 random bids and 200,000 budgets, none past the percentage, the cap, the lowest or the highest. Zero clicks, zero sales and no data match no ACOS, ROAS or CPC condition in any direction. |
| 2 | Started twice or killed half way: once. Old data, 101 changes, a switch: nothing changes and the admin is told | PASS | The run, its edits and the next time are one transaction, and `ads_rule_runs_once` is unique. Own check: one run for each London day over 730 days, for 7 times of day, clock changes included. S3's tests cover the rest. F-01 is what happens after a run. |
| 3 | An edited rule is off until its new dry run; two rules follow the order | PASS | Switching on needs the version of a finished dry run. Pause wins, then the position. |
| 4 | A normal user cannot make or switch on a rule | PASS | All writes, the order, the switch and the dry run are admin-only in the contract. The route walker aims each of them at another workspace. |
| 5 | CI full gate green at merge | PASS | #317, all checks. |

## S3's list

- **(4) Left alone for 7 days:** yes. One wrinkle: when Amazon took our edit but its answer was lost, and the daily list is read before the retry, our own edit is marked as changed at Amazon. The 7 days count from our edit anyway, so nothing else follows from it.
- **(6) Weekday budgets come back:** yes, after a missed day, a switch-off and a refusal. F-03 is about the days they are set.
- **(8) Another company:** row-level security and company scope are on all five tables.
- **(9) Migrations 0115 to 0117:** expand only, `NOT VALID` then validated, the index built concurrently. One waiver, `ban-drop-constraint` in 0115: the check comes back wider in the same step, so the older app version keeps working. It has the line ADR-045 asks for. The purge names all five tables; F-02 is about its time.

## F-M19-T1903-01 — Major — A rule's edit with a lost answer is sent again after the rule is switched off

Area: correctness   IDs: AD-3, SAFE-2, ADR-116 (15), PS-057 (8) and (13)

Evidence: `withdrawRuleEdits` in `packages/db/src/ads-changes.ts` takes back only edits with `sent_at IS NULL`. When the first answer is lost, `sent_at` is set. The retry in `apps/worker/src/ads-edits.ts` (`changeValues`) looks at Amazon, sees the old value and sends the edit again without asking whether the rule still wants it.

Own probe on the mock: a rule wants a bid of 55p to become 60p. The first request is lost and Amazon does not apply it. Then the retry runs. In all four cases Amazon got a second `update/targets` and the bid became 60p:

| Before the retry | Should happen | Happened |
|---|---|---|
| The rule was switched off | Nothing sent | Sent, 60p |
| The rule was deleted | Nothing sent | Sent, 60p |
| The Advertising module was switched off | Nothing sent | Sent, 60p |
| 48 hours passed | Nothing sent | Sent, 60p |

In the same way Wednesday's weekday budget (1500) was still open for sending on Thursday. The hourly care put 1000 back afterwards. Retries normally end within about half an hour, but a kill switch or maintenance can hold a write for days without using up an attempt. An admin who stops a rule because it does harm then sees it act once more.

Required fix: after the look at Amazon, a rule's edit that was sent and is not there is sent again only if the same tests still hold as for an unsent one: rule on, same version, module on, not older than a day, its weekday not over. Otherwise it ends with a result. `restore` edits always go on, as now. The text of `rule_stopped` says "Nothing was sent", which would not be true here: use `not_confirmed` or change the text. Tests for the four cases and the weekday.

Resolution: fixed. `AdsChangeRepository.open` says for each change whether its rule still wants it (rule on, same version, module on, not older than a day, weekday not over: the one condition that also withdraws an unsent edit). After the look at Amazon, an edit that was sent, is not there and is no longer wanted ends with `not_confirmed`. `markSent` checks it again just before the send. `restore` always goes on. Seven tests in `ads-edits.int.test.ts`: switched off, changed, deleted, module off, 48 hours, weekday over (all red first), and the one that is still wanted and is sent again.

## F-M19-T1903-02 — Major — The run log makes deleting an Ads account slower every day

Area: performance, deletion   IDs: AD-5, DEL-3

Evidence: `ads_rule_run_items_change_fk` (0115) points to `ads_changes` and has no index on `change_id`. For each edit the purge deletes, PostgreSQL searches the run log. Own measurements of `app.ads_profile_data_purge`, 200 edits each:

| Run log | Time |
|---|---|
| Empty | 0.08 s |
| 50,000 items of the same profile | 0.84 s |
| The same, with an index on `(workspace_id, change_id)` | 0.05 s |
| 50,000 items of another profile in the workspace | 5.0 s |
| 100,000 items of another profile | 10.2 s |

The time grows with edits times items. The log is never shortened: up to 200 items left alone and every change, for each rule, each day. Five busy rules write about 1,000 items a day. By calculation, 5,000 edits and 500,000 items of another profile need about 20 minutes. The purge may take 9 minutes, and it is one transaction with the deletion, so it would start again from nothing each time. Day 10 and Amazon's 72 hours would be missed. Leaving out one profile (`setProfiles`) runs the same function under the ordinary, shorter limit.

Required fix: an index on `app.ads_rule_run_items (workspace_id, change_id)` where it is not null, and on every other foreign key of 0115 that a purge has to check: `campaign_id` of the run items and of `ads_rule_campaigns`, and `rule_id` and `change_id` of `ads_rule_budgets`. A test that fails when a foreign key to an Ads table has no index. S1 may want to say how long the run log is kept.

Resolution: fixed with F-M19-milestone-02, by migration 0119 and one test for both. How long the run log is kept is still S1's question.

## F-M19-T1903-03 — Minor — A weekday budget waits 7 days after a daily rule changed the same budget

Area: correctness   IDs: AD-3, PS-057 (6)

Evidence: `planBudgets` in `packages/db/src/ads-rule-runs.ts` leaves a campaign alone (`changed_recently`) when a rule changed its budget in the last 7 days and no schedule holds it yet. Own probe: a daily rule sets 1100 on Thursday; the schedule for Friday and Saturday changes nothing on either day. PS-057 (6) says weekday budgets are free of the 7 days. It fails to the safe side and the log says why.

Required fix: S1 says which is right. Then either the code or PS-057 (6) and the runbook change, with a test.

Resolution: closed by T-2104. S1 ruled in ADR-121 (7) that the code stays: a budget by day of the week waits the 7 days after a daily rule too. The test in `packages/db/src/ads-rules.int.test.ts` ("a schedule leaves a budget alone for 7 days") and the runbook now say so.
