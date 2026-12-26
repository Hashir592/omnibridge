# M19 milestone findings — round 1

Reviewed: M19 T-1901 (#304, #312), T-1902 (#316), T-0333 (#310, #313), T-0332 (#303), the fixes #305 and #311, at **`a771b236`** (merge of #318, 26 Dec 2026). T-1903 (#317) has its own file: `M19-T1903-findings.md`. verify.sh: PASS (CI full gate green on `main` at `a771b236`, Semgrep included).
Acceptance re-run: 14/15 PASS

**Verdict: BLOCKED** by one Blocker and one Major here, and by the two Majors of `M19-T1903-findings.md`. They are narrow, and everything else holds.

**The newest commit approved is `ae6357f7`** (merge of #311, 25 Dec 2026): #303, #304, #305 and #311 are in it, and no Amazon Ads code yet. It is not the tag: T-1705's money fixes come later. The next approval is the commit with T-1705 and the four fixes.

T-0334 (#315) and T-0335 (#314) were still open, so they are left for the next milestone.

## Acceptance

| Task | Lines | Evidence |
|---|---|---|
| T-1901 | 5/6 | "Ad spend counts once, also after deletion" fails when the **seller** account is deleted: F-01. The rest: `ads-warehouse.int`, `ads.int`, `ads-connect.int`, `ads-figures.int`, `account-deletion.int` and `profit.int` pass. The replay of Ads deletions after a restore was read, not run |
| T-1902 | 4/4 | `ads-edits.int` and the unit tests of the provider, the files and the screens pass; the code was read |
| T-0333 | 3/3 | Unit tests pass; axe at 375 px and desktop rests on CI; a ratio without sales or spend is a dash |
| T-0332 | 2/2 | Unit tests pass; the 409 answers keep the typed text; no share, rank or chart across channels |

## S3's list

| Point | Result |
|---|---|
| 1 ad spend counts once | F-01. Payout charges, a marked bill, both, and the days before the first report: PASS |
| 2 one report at a time, under the cap | PASS. One row holds the slot and the count, and the count goes up before each send |
| 3 nothing made twice | PASS. A lost answer is looked for at Amazon first. A new campaign stays paused until every part is there |
| 4 uploads | PASS. The same file twice changes nothing; one wrong row refuses the file and is named |
| 5 nothing left after day 10 | PASS at the size of the tests. At a large size it does not finish: F-02 |

## Tests and earlier findings

- **Integration:** 123 of 124 in 8 files. The other is the speed of a year of 100,000 orders.
- **Unit:** 831 of 831 (Ads provider, core, screens, private files).
- **Speed:** alone on this PC the summary took 2.4 s on `a771b236`, and 3.3 s on `ae6357f7`, before Amazon Ads. One run each on a busy PC, so rough numbers, but no sign that Ads made it slower. M21's load test on the server settles it, as S1 ruled.
- **F-M17-T1702-01 (#305):** resolved. The trigger of 0111 refuses every move of an invoice total, and its test passes.
- **F-M20-01, -02, -03 (#311):** resolved. Code and tests read; the unit and integration tests pass, and the browser test of -02 rests on CI.
- **Waivers in 0109 to 0117:** one, in 0115, with the line ADR-045 asks for.
- **Requirement coverage:** 335 of 335 IDs owned, none unmapped.
- No faults were planted.

## F-M19-milestone-01 — Blocker — Past advert charges count twice once the seller account is deleted or connected anew

Area: money   IDs: AD-6, PRF-2, PL-2, ADR-116 (11)

This is the seventh money point S1 asked for. It is narrow and changes no VAT, but the profit shown is wrong.

Evidence: `pnlRows` (`packages/db/src/figure-rows.ts`, `adCharge`) leaves a payout's `ProductAdsPayment` out of the fees when the profile is linked to that seller account, or has its seller ID. Day 10 of a seller account clears its seller ID (`markDeleted`, `packages/db/src/amazon.ts`), while its channel entries stay. The link holds one account only, so pointing it to the new account lets go of the old one.

Own probe, with the app's own `markDeleted` and `setProfiles`: reports say 4.01 was spent, the payout charged 7.00 for adverts.

| Step | Profile linked to the seller account | Profile never linked, only the same seller ID |
|---|---|---|
| Start | fees 0, net −4.01 | fees 0, net −4.01 |
| Seller account deleted (day 10) | fees 0, net −4.01 | **fees 7.00, net −11.01** |
| Same seller connected again, profiles saved | **fees 7.00, net −11.01** | **fees 7.00, net −11.01** |

The left column is the likely one: a seller disconnects, connects again after day 10, and the admin picks the new account under "Choose Ads profiles". Every past month then shows its adverts twice, in the P&L and in Sales & Profit. The right column needs a profile that was not linked while the seller account was there, which `linkAdsProfiles` normally prevents. Read, not run: an upload (`linkSeller`, `packages/db/src/ads-import.ts`) points its profile to the only open seller account each time, so it has the same gap.

Required fix: remember every seller account whose payouts belong to a profile, and match a charge against all of them. Record it when the link is made or changed, and before `markDeleted` clears the ID. The channel account's own ID is enough; the seller ID still goes. Then the two rows above and the upload as tests, in `profit.int.test.ts`, seen red first, with the P&L and Sales & Profit equal.

Resolution: fixed in T-1705. Migration 0118 adds `app.ads_profile_sellers`: every seller account a profile belonged to before, as IDs only. A trigger keeps the old account when a profile is pointed elsewhere after its seller left, whoever changes it (Choose Ads profiles or an upload), and `markDeleted` keeps it before the seller ID goes. `pnlRows` matches a charge against all of them. A wrong account that is still connected is let go, so its charges count again. Five tests in `profit.int.test.ts` (both columns of the table, the upload, picked before day 10, a wrong pick put right); four were red first.

## F-M19-milestone-02 — Major — Deleting a large Ads account does not finish in time

Area: performance, deletion   IDs: AD-5, DEL-3

The same kind as F-M19-T1903-02, in the tables of T-1901.

Evidence: `ads_term_days_target_fk` (0112) has no index that starts with the target. For each target the purge deletes, PostgreSQL searches all search-term rows of the profile. Own measurements of `app.ads_profile_data_purge`:

| Targets | Search-term rows | Time |
|---|---|---|
| 100 | 50,000 | 0.36 s |
| 200 | 50,000 | 3.1 s |
| 200 | 200,000 | 8.3 s |
| 200 | 200,000, with an index on `(workspace_id, profile_id, target_id)` | 0.93 s |

By calculation, 10,000 targets (negatives count too) and 1 million rows need about 30 minutes. The purge may take 9 minutes and is one transaction, so it would start again from nothing each time, and day 10 is missed. 2,000 targets and 500,000 rows need about 3 minutes; leaving out one profile (`setProfiles`) runs the same function under the ordinary, shorter limit.

`ads_target_days` has no such index either, but was fast: 200 targets and 73,000 rows in 0.6 s.

Required fix: an index for `ads_term_days_target_fk`, `ads_term_days_campaign_fk`, `ads_product_days_campaign_fk`, `ads_changes_target_fk` and `ads_changes_ad_group_fk`, built concurrently, together with those of F-M19-T1903-02. One test for both that lists the foreign keys between Ads tables without a usable index. Measure the purge once at the largest size expected.

Resolution: fixed with F-M19-T1903-02. Migration 0119 builds eleven indexes concurrently: the five named here, the five of T1903-02, and `ads_targets_ad_group_fk`, which the test found. One test in `schema-rules.int.test.ts` lists every key between Ads tables without a usable index; it was red with exactly these eleven. Measured once (local PostgreSQL 18, a busy PC): 10,000 targets, 1,000,000 search-term rows, 600,000 target rows, 5,000 changes and 250,000 of 500,000 run log rows were deleted in 23 s; the limit is 9 minutes.
