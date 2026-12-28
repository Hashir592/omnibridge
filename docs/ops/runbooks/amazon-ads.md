# Amazon Ads runbook (ADS-1 to ADS-6, AD-2, AD-3, AD-5, T-1901 to T-1903)

For Hashir and for whoever is on call. OmniBridge reads a seller's campaigns and daily advertising reports from Amazon Ads, shows what adverts cost and earn, and counts that cost in profit once. Only the worker calls Amazon Ads; web calls it only to finish a sign-in (invariant 17). Development and CI call only the mock (`mocks/provider-mocks`). Amazon's own documents are kept out of git.

**Never put a client secret, a token or a download link of a report in chat, a ticket or a file.** A download link opens the seller's report for anyone who has it.

## 1. Before the first real connect

All of these must be true. The order matters.

1. **Amazon has approved our Ads application** (`docs/ops/external-checklist.md`, item 6), and the approval is given to our own Login with Amazon app for Ads. That is not the app we use for orders. We have one app for all sellers: a second one to get round a limit is not allowed (ADR-116).
2. **The privacy address** in that app is `https://omnibridge.co.uk/privacy` (ADS-1).
3. **The return address** is on that app's list of allowed return addresses, letter for letter: `https://app.omnibridge.co.uk/connect/amazon-ads/callback`. There is no `/api` in it. On another server, only the host name changes.
4. **The app's two values** are saved in the platform console under App secrets, by a platform admin: `ads.client_id` and `ads.client_secret`. They go from Amazon's page straight into the console. Without them, Connect answers that it is not set up.
5. **The confidentiality terms are signed** by everyone in the dev team who will see live Ads data (ADS-6, external checklist item 21).
6. **The Advertising module is on** for the seller's workspace (platform console). While it is off, the whole module answers "not found".

## 2. Connecting an account

An admin of the workspace does this. Best on a call the first time.

1. Connections, then Connect Amazon Ads. Choose the company and a name.
2. Sign in at Amazon with the user that manages the adverts, and agree. Amazon may offer a choice of accounts: the UK one must be among them. OmniBridge can do only what that user may do.
3. Back in OmniBridge, the list of **UK profiles** appears, usually within a minute. A profile is Amazon's word for one seller account's adverts in one country.
4. Tick the profiles of this company. For each, choose the Amazon seller account it belongs to. OmniBridge suggests one by the seller ID. This link matters: it tells OmniBridge which payouts hold the charges for these adverts.
5. Save.

| It says | What it means | What to do |
|---|---|---|
| No UK profile | This sign-in has no UK adverts, or the UK account was not chosen at Amazon | Check in Amazon's advertising console that the account has at least one campaign, then connect again and choose it |
| Already connected | Another company has this profile. It never says which | One profile belongs to one company. If that is wrong, find out who connected it |
| The list could not be read | Amazon did not answer | Read the profiles again; if it stays, see section 4 |

**Taking a tick away deletes that profile's Ads data at once, for good.** The screen asks first.

### What happens then

1. The campaigns, ad groups and targets are read.
2. The last 60 days come in, up to yesterday: four reports (campaigns, products, targets, search terms).
3. Older days follow, newest first, back to 24 months: about 24 more reports.
4. Every day the last 14 days are read again, because Amazon still corrects them. They are marked Provisional. On Sundays it is the last 60 days.

From the first day OmniBridge holds, the P&L and Sales & Profit count the advertising cost from these reports. The same charges in the payouts, and expenses marked as Amazon's invoice for these adverts, are then shown under "Left out". That first day moves back while history comes in, so **the profit of old months can move between sources until the history is done**.

### How long it takes

Amazon lets our app make one report at a time, and about 100 a day, for **all sellers together**. OmniBridge stops at 90 a day (`ADS_REPORTS_PER_DAY`, a setting of the worker). The day starts at midnight UTC. Daily reports always go before history.

| Profiles connected | Daily reports | Left for history | One new seller's history |
|---|---|---|---|
| 1 | 4 | 86 | Within a day |
| 10 | 40 | 50 | About half a day |
| 20 | 80 | 10 | 2 to 3 days |

- Amazon can take about 15 minutes for one report. The first 60 days are therefore there within an hour or so when nothing else waits.
- Connect new sellers on different days if you can.
- **At 12 profiles,** ask Amazon for a higher limit (S1, ADR-116). Raise `ADS_REPORTS_PER_DAY` only after Amazon has said yes in writing.

## 3. Verify live, on the first day

Amazon's guides disagree with each other in places, so some of what the code expects is our best reading. Check each point with the first real account, then correct the code and this list. S3 does the code changes. The names and values are in one file, `packages/providers/ads/src/names.ts`.

First look at the queue (section 4 has the command). A report that Amazon refused has a code there.

1. **The names of the report fields.** Do this first: a wrong name means no figures at all, or a wrong figure.

   | What | Our name | Another guide says | Name in `names.ts` |
   |---|---|---|---|
   | Target ID | `adGroupTarget.id` | `target.value` | `targetId` |
   | Target words | `targeting.value` | (may not work for every kind of advert) | `targetText` |
   | Match type | `targetingMatchType.value` | `target.matchType` | `matchType` |
   | Seller's SKU | `advertisedProductSku.value` | `advertisedProduct.sku` | `sellerSku` |
   | Currency | `budgetCurrency.value` | `campaign.currencyCode` | `currency` |
   | Ad group ID | `adGroup.id` | (seen in examples only) | `adGroupId` |
   | Ad ID | `ad.id` | (seen in examples only) | `adId` |

   How to check:
   1. All four reports of the first 60 days are stored. If only `targets` and `search_terms` fail, suspect the first three rows; if only `products` fails, the SKU and the ad ID; if all four fail, the currency.
   2. Choose one campaign and one finished week, at least 3 weeks ago. Compare impressions, clicks, spend, orders, units and sales with Amazon's console, to the penny. Do it for one keyword, one search term and one product too.
   3. Do it for a Sponsored Brands or Display campaign if there is one. There, orders and sales may include people who only saw the advert.

   What to change: the name in `FIELD`. If the target words or the match type are refused, take them out of `REPORT_FIELDS`: the target list has them already.
2. **Where finished reports are downloaded.** The host in `packages/providers/kit/src/http.ts` (`amazon_ads`, `documents`) is a guess. If it is wrong, every report is built and none is stored, and the worker's log says that Amazon Ads may not reach a host, with the name of that host. Check that the host is Amazon's own, then put it there. Add only the exact name, never a pattern.
3. **The consent page.** Connect must open Amazon's page at `https://eu.account.amazon.com/ap/oa` and come back to OmniBridge. If Amazon shows an error about the address, check point 3 of section 1 first. The page address is in `http.ts` (`CONSENT`); what is asked for is `ADS_CONSENT` in `names.ts`. Press Cancel once too: it must come back with a plain message.
4. **The account that reports are asked for.** Reports use another account number than profiles do, and OmniBridge matches the two. Check that the picked profile got one (`advertiser_account_id` in `app.ads_profiles` is not empty). If it is empty, Amazon does not count this seller as a global account, and no report can be asked for: tell S3 (`packages/providers/ads/src/accounts.ts`).
5. **The header with our app's ID.** Amazon's guides use two names for it. If every call but the profile list is refused, change `CLIENT_ID_HEADER` in `names.ts`.
6. **An archived campaign.** Archive an old test campaign at Amazon. After the next daily read it must show as archived here and keep its figures. It is asked for by name (`STATES`). A state that OmniBridge does not know stops the whole list on purpose.
7. **Pounds only.** A seller's account can cover other countries. Check that no campaign of another country shows, and that spend is right when the seller also advertises in Germany or France. Rows not in GBP are dropped and counted (`report-file.ts`).
8. **The day.** Compare one day around midnight, and one day in summer time, with Amazon's console. A day must be the London day. The date in the file must look like `2026-12-25`: any other form is refused (`report-file.ts`).
9. **The report limit.** Check in the first week that Amazon does not refuse a report before the 90th, and whether the limit is for our whole app or for each seller. If it is for each seller, tell S1: the queue can then be much faster.
10. **How far back.** Check that history ends near 24 months and shows as done. Amazon may keep less for some kinds of advert.
11. **Budgets.** Check that a daily budget shows as daily and a Sponsored Brands lifetime budget as lifetime, in pounds (`BUDGET_PERIODS`). An unknown period shows no budget.
12. **Targets.** Compare the number of keywords, products and negatives of one campaign, the ones at campaign level too. An automatic campaign's own targets must show as automatic (`TARGET_KINDS`).
13. **A report without rows.** For a profile without adverts on those days, the days must show as read, with zeros, and not as failed.
14. **Provisional days.** After a month, compare a week that was read 3 weeks ago with Amazon's console. If it still moved after day 14, raise the setting for Provisional days.
15. **The size.** Look at the largest seller's search term report. A file that is too large is asked for again in two halves by itself.

**Edits (T-1902).** Use a paused test campaign with a budget of £1.00. The code is in `packages/providers/ads/src/` (`edits.ts`, `lookups.ts`, `names.ts`).

16. **A campaign is found by its exact name.** Make a new campaign here, then look for it at Amazon: one campaign, with our reference `(OB-…)` in its name. A lost answer is repaired by a search for that name, capitals included (`EXACT_NAME`). If the search finds nothing, a new campaign stops and says so; it never makes a second one.
17. **The SKUs of a new campaign.** The product must be the right one at Amazon, in the UK only. The SKU goes as `PRODUCT_AD` with a SKU, for a single marketplace.
18. **Something that is there already.** Add the same negative here and at Amazon's console. It must show "already there", not "refused" (the codes in `names.ts`).
19. **An item that is gone.** Archive a keyword at Amazon, then change its bid here. It must show "not found".
20. **How many at once.** Send 100 bids in one go, and 10 or more state changes of Sponsored Brands. We send 100 and 10 a time; pages of adverts are read in the same way.
21. **The start day.** Make a campaign that starts today, once in the morning and once after 23:00. Amazon must accept it, and show the London day.
22. **Negatives of the whole campaign.** A campaign's own negatives must not mix with those of its ad groups.

## 4. When reports are late or fail

**What the seller sees.** Beside every figure: when it was last read, from which day the figures are Provisional, and how far back the history is. When yesterday is not there although it should be, the screen says that the figures are late. Old figures stay, and nothing is shown as 0 because it is missing.

**What to look at,** on the server. This shows numbers, days and codes only:

```bash
docker compose -p omnibridge -f infra/compose/compose.yaml exec -T db-main psql -U postgres -d omnibridge \
  -c "SELECT day, sent, refreshes, holder, held_until, paused_until FROM app.ads_report_slot" \
  -c "SELECT profile_id, kind, dataset, state, error, tries, from_day, to_day, not_before FROM app.ads_reports ORDER BY kind DESC, not_before LIMIT 50"
```

- `sent` is today's count. At 90, everything waits for midnight UTC. That is normal while history comes in.
- `holder` is the one report that runs. If its job died, the place is free again by itself after `held_until`, 15 minutes at most.
- `paused_until` in the future: Amazon asked us to wait. Leave it.
- A report that was stored has no line any more. A `waiting` line with a code is tried again by itself, after 10 minutes at first and after 12 hours at most.

| Code in `error` | What it means | What to do |
|---|---|---|
| `ads_too_large` | Amazon cannot build it, or the file is too big for us | Nothing: it is asked for again in two halves. If a report of **one day** says `failed`, tell S3 |
| `ads_too_far_back` | Amazon keeps no days that old | Nothing: the history ends there and is done |
| `ads_no_access` | Amazon refuses the reports of this account, though the sign-in works | The seller checks that the user who connected may still see the adverts and reports, then Re-authorise |
| `ads_no_account` | Amazon names no advertiser account for this profile, so no report can be asked for. It is tried again a day later | Section 3, point 4 |
| `ads_report_failed` | Amazon could not build it this time | Nothing: it is asked for again |
| `ads_stale` | Amazon had not built it after 3 hours | Nothing: it is asked for again |
| `ads_day_full`, `ads_place_lost` | The day's reports were used up, or the job had stopped for more than 15 minutes | Nothing: it is asked for again |
| `ads_job_lost` | The job that read it stopped, at a restart or by an error of ours. It waits longer each time, up to 12 hours | Nothing the first time. If it comes back on the same report, tell S3 and give the report's row |
| `disconnected` | The account needs its consent again, or is being deleted | The admin re-authorises |
| `ads_blanked` | The report came with figures left out, as that user may not see them. It is never stored as 0 | Give the user full rights at Amazon, or connect with another user |
| `ads_unknown_report` | Amazon does not know the report any more | Nothing: it is asked for again |
| `ads_refused`, `http_400` | Amazon refused our request. On the first day: a wrong field name | Section 3, point 1. Tell S3 |
| Anything about the download host | The file is somewhere else than we expect | Section 3, point 2 |
| A parser failed | The file or list looks different from what we expect. Nothing of it was stored | Tell S3, with the parser's name and field from the log |
| Amazon is unavailable | Amazon's side, or our network | Nothing for a few hours. If other Amazon calls fail too, look at the server |

**"Too many requests" (429).** Amazon tells us to slow down. OmniBridge stops asking for the time Amazon gives and goes on by itself. A few a day are normal. If they come all day: check that no second copy of OmniBridge uses the same app (staging must use the mock), then lower `ADS_REPORTS_PER_DAY` and restart the worker. Never make a second app at Amazon.

**Failed jobs** are in the platform console under Jobs. Fix the cause, then re-send. Reading a day twice changes nothing: a day is replaced, never added.

## 5. Consent, Disconnect and deletion (AD-5, ADR-116)

Amazon ends every consent **365 days** after the seller agreed. The seller must agree again each year.

1. **30 days before,** the admins get a notice. They open the account and choose Re-authorise. Nothing is lost.
2. **If the consent ends or is taken back,** the account shows Needs re-authorisation and a 10-day clock starts. Amazon sends no message about it: we notice when the next sign-in is refused.
3. **Days 1, 5 and 9:** the admins are warned.
4. **Day 10:** all data of the Ads account is deleted.

Re-authorising before day 10 stops the clock. **Disconnect** starts the same 10 days, and Re-authorise does not stop that one: the seller connects again as a new account. When they pick the same profile there, the old account's copy of it is deleted at once, and the new one reads its figures from Amazon again. Under another company the profile is free on day 10.

**What is deleted:** the profiles, campaigns, ad groups, targets, all daily figures and search terms, waiting reports, unsent edits, notices about the account, and the sign-in. Nothing of it must be kept by law. What stays is the entry of the archived account, the audit log and the deletion certificate, which an admin can download. Backups keep 14 days, so the last copy is gone by day 24.

**What happens to profit.** The advertising charges in the seller's payouts, and the expenses marked as Amazon's invoice for adverts, count again by themselves from that moment. No cost is lost and nobody has to change anything. The cost per SKU is gone, as payouts do not name one.

## 6. When Amazon asks us to delete everything

Amazon can ask for all Ads data of all sellers to go. We have **72 hours** from the request. Start the same day.

1. Write down when the request came, from whom, and when the 72 hours end. Check that it really is from Amazon: call or write to our contact there, not to an address in the email.
2. Tell Hashir and S1. Only Hashir says "go": this cannot be undone.
3. **First** switch the Advertising module off for every workspace (platform console). From then on nobody connects or uploads, and a sign-in that is under way at Amazon at that moment is turned away when it comes back.
4. On the server, from the OmniBridge folder, the way `first-operator.md` runs its command:

   ```bash
   docker compose -f infra/compose/compose.yaml --profile ops run --rm operator ads-delete-all --yes
   ```

   It says how many accounts it ended. It ends every Ads account of the platform at once, without the 10 days. Nothing more is read from Amazon.
5. The data goes with the next hourly run. After 2 hours, check that nothing is left. All seven numbers must be 0:

   ```bash
   docker compose -p omnibridge -f infra/compose/compose.yaml exec -T db-main psql -U postgres -d omnibridge \
     -c "SELECT (SELECT count(*) FROM app.ads_accounts WHERE deleted_at IS NULL) AS accounts, (SELECT count(*) FROM app.ads_profiles) AS profiles, (SELECT count(*) FROM app.ads_campaign_days) AS days, (SELECT count(*) FROM app.ads_changes) AS edits, (SELECT count(*) FROM app.ads_campaign_drafts) AS drafts, (SELECT count(*) FROM app.ads_rules) AS rules, (SELECT count(*) FROM app.ads_reports) AS reports"
   ```

   If a number is not 0, look for failed jobs in the console. Profiles filled by uploaded files (`source` is `csv`) also count here: ask S1 whether the request covers them.
6. Download the deletion certificates.
7. **Then the backups** (ADR-120). The main backups of the last 14 days still hold the data. After this step we cannot go back to a day before the deletion; Hashir's "go" of step 2 covers that. Do it well before the 72 hours end.

   1. Write down the time in UTC at which step 5 showed only zeros, for example `2027-03-01T14:05:00Z`.
   2. **Wait at least one full minute after that time.** The time a backup carries and the moment it reads the database can be some seconds apart; the minute makes sure that the fresh one holds nothing old. Then, on the server, make a fresh main backup, and check that it restores. The drill must end with `drill: done`:

      ```bash
      infra/backup/main-6h.sh
      infra/backup/restore-drill.sh
      ```

      If the drill fails, stop here: the older backups are all we have. Tell S1.
   3. From the place that runs `retention.sh` (GitHub Actions, environment `backup-admin`; the server's keys cannot delete), look at what would go. Each line says `old` or `keep`:

      ```bash
      infra/backup/forget-main-before.sh 2027-03-01T14:05:00Z
      ```

   4. When only backups from before that time say `old`, remove them. This cannot be undone:

      ```bash
      infra/backup/forget-main-before.sh 2027-03-01T14:05:00Z --go
      ```

   5. Its last line must begin with `forget-main-before: done`. If it stopped before that, run the same command again until it does: a backup can be off the list while its data is still there.

   The script does nothing when there is no backup from after that time, or when `pg_restore` cannot read the newest one to its end. It leaves the buyer data backups and the deletion journal alone: neither holds Ads data. The rehearsal is `tests/backup/forget-main-before.int.test.ts`.
8. Answer Amazon with the time it was done. Tell the sellers that their advertising figures are gone and that the payouts' charges count again.

### A security incident with Ads data

If somebody may have seen or taken Ads data, a token or the app's secret, write to `3p-security@amazon.com` **within 24 hours** of finding out, even when not everything is known yet. Say what happened, when, and which data. Then replace the app's secret at Amazon and in the console. This comes on top of the other steps of the incident plan.

## 7. After a restore

A copy from before a deletion still holds the deleted Ads account. Step 5 of `restore.md` applies every account deletion again, before any app starts. Never skip it.

Then check:

1. The accounts that were deleted are still deleted.
2. For the others, the missing days come in with the next daily reports, by themselves.
3. An account that was connected after the copy was made is not there any more. The seller connects it again.
4. A profile that an admin had left out after the copy was made is back and is read again. The admin leaves it out once more.
5. Advertising rules are off until their admins switch them on again (section 10).

## 8. Edits and new campaigns (AD-2, T-1902)

**How an edit travels.** Nothing goes to Amazon straight from a click. Every edit is a row in `app.ads_changes`, and up to 100 of them (10 for Sponsored Brands) travel together as one write in `app.outbound_writes`:

- `amazon_ads.changes`: states, budgets, bids, new keywords and new negatives.
- `amazon_ads.campaign_create`: one new campaign. It is made paused, part by part, and switched on last, if that was asked for.

**The kill switch and the maintenance switch hold both.** While one is on, writes wait with no attempt spent, and go by themselves once it is off. A campaign that is half made stops before its next part. An edit that is at Amazon already is not taken back.

Just before it sends, OmniBridge reads what Amazon has now. If Amazon does not answer, the write is tried 6 times over about half an hour, and then given up.

**What to look at,** on the server. This shows IDs, times and codes only:

```bash
docker compose -p omnibridge -f infra/compose/compose.yaml exec -T db-main psql -U postgres -d omnibridge \
  -c "SELECT id, operation, state, paused_reason, attempts, next_attempt_at, last_error_code FROM app.outbound_writes WHERE operation LIKE 'amazon_ads.%' ORDER BY created_at DESC LIMIT 20" \
  -c "SELECT created_at, kind, campaign_id, sent_at, problem, write_id FROM app.ads_changes WHERE done_at IS NULL ORDER BY created_at DESC LIMIT 50"
```

- A write that says `sent` is finished, but an edit in it can still have failed. The result of each edit is in `app.ads_changes`.
- `done_at` is set: done. `problem` is set: failed. Neither: it waits, or is being sent.
- `paused_reason` names the switch that holds the write.

**A failed edit is never sent again by itself,** and nobody should send it again from the database. Look at Amazon's console first, then make the edit again in OmniBridge.

| `problem` | What it means | What to do |
|---|---|---|
| `changed_at_amazon` | Amazon had another value than the person saw, so somebody changed it there. Nothing was overwritten, and the screen shows Amazon's value now | Look at the new value. If the edit is still wanted, make it again |
| `refused_by_amazon` | Amazon said no to this one. Others in the same write can be done | Try it in Amazon's console, which says why. Correct it and make the edit again. If Amazon takes there what it refused from us, tell S3 |
| `not_confirmed` | Amazon never said what became of it, or could not be reached. **It may have been done** | Look at Amazon. If it is not there, make the edit again. A new keyword can take a while to show |
| `read_only` | The connection has ended, or its user may not edit adverts any more | The seller checks that user's rights at Amazon, then Re-authorise. Then make the edit again |
| `not_found` | The campaign, ad group or keyword is archived or gone at Amazon | Nothing: it cannot be changed any more |
| `already_there` | Somebody else had added the same keyword or negative | Nothing |
| `out_of_range` | Amazon does not allow this amount here | Make the edit again with another amount |
| `rule_stopped` | A rule asked for it, and was switched off, changed or deleted before it was sent, or it waited more than a day | Nothing: it was never sent |

`not_supported` and `no_change` are said on the screen before anything is sent. They should not be in this table: if one is, tell S3.

### A new campaign that stopped

It has the same codes, on its `campaign_create` row. What was made **stays paused at Amazon**, so it spends nothing. **One exception:** with `not_confirmed` at the very last step, switching on, the campaign may be on. Look at Amazon the same day.

**Resume** goes on from the part where it stopped. It first looks for what Amazon has already, so nothing is made twice. Do not rename the campaign at Amazon before it is done: OmniBridge finds it by its name, which ends in `(OB-` and a reference.

- After `not_confirmed`: wait a few minutes, then Resume.
- After `read_only`: Re-authorise first, then Resume.
- After `refused_by_amazon` or `out_of_range`: Resume sends the same part again, so it helps only when the cause is gone at Amazon. If not, finish the campaign in Amazon's console, or archive it there and make a new one.
- After `changed_at_amazon`: somebody changed its budget before it was switched on. Resume stops again while the budget is different. Put the budget back at Amazon and Resume, or keep the new budget and switch the campaign on as a normal edit.

## 9. Uploaded reports (ADS-5)

A company without an Ads connection can upload the daily reports of Amazon's console as CSV.

- **One set per company.** All its files go into one profile (`source` is `csv` in `app.ads_profiles`), also when it has several seller accounts.
- **A file replaces days, it never adds to them.** Every day from its first to its last is replaced, for that kind of report. The same file twice changes nothing. A day between them that is missing in the file is empty afterwards.
- **All or nothing.** One bad line, or a day after today, and nothing of the file is stored. The screen names the line and the column.
- **With a connection, uploads are refused** (`ads_connected`). The files from before do not count while an Ads connection of the company has a picked profile. They are kept, and count again by themselves when no profile is picked any more.

**Profit.** Only the campaign report counts as advertising cost. An advert charge in a payout is left out only when an uploaded day lies in the 14 days up to that charge. Otherwise the charge counts as before. An expense marked as Amazon's invoice for adverts follows the same rule, by its invoice date.

One uploaded day is enough to leave a charge out. So **upload whole months without holes**: with days missing, the advertising cost is too low. If a seller says that the cost is wrong, compare the days first:

```bash
docker compose -p omnibridge -f infra/compose/compose.yaml exec -T db-main psql -U postgres -d omnibridge \
  -c "SELECT p.company_id, date_trunc('month', d.day)::date AS month, count(DISTINCT d.day) AS days, min(d.day), max(d.day) FROM app.ads_campaign_days d JOIN app.ads_profiles p ON p.workspace_id = d.workspace_id AND p.id = d.profile_id WHERE p.source = 'csv' GROUP BY 1, 2 ORDER BY 1, 2"
```

## 10. Rules (AD-3, T-1903)

A rule changes bids, budgets, states or negatives by itself, on the figures of the last days. Only admins make, change, order, try and switch them. Everybody with the Advertising tab can read them and their run log, which is kept for 13 months.

**A run changes nothing at all when something is not right.** The run log and a notice say why. The rule stays on and runs again at its next time.

| `stopped` | What it means | What to do |
|---|---|---|
| `old_data` | The figures end more than 2 days ago, or the list of campaigns and bids is older than 2 days | Section 4: why no reports come in |
| `missing_data` | The rule looks further back than the days we hold | Wait for the history, or let the rule look at fewer days |
| `too_many_changes` | It would change more items than the setting allows (100) | Read what it wanted with a dry run. Make the rule narrower, or raise the setting on purpose |
| `paused` | The account's kill switch or the maintenance switch was on | Nothing, once the switch is off |
| `rule_changed` | A dry run only: the rule was edited or deleted while it was tried | Try it again |
| `failed` | The profile cannot be edited, or the job failed every time | Re-authorise if the connection has ended. Else look for the failed `ads.rule_run` job in the console |

**What a rule leaves alone:** an item that anybody changed in the last 7 days here or at Amazon, one that a rule changed in the last 7 days, and one that another rule has (pause wins, then the first in the list). The log says which. A setting holds the 7 days.

**Its edits go the way of section 8,** with the same codes. When Amazon refuses one, the admins are told once, within the hour. An edit that waited more than a day is not sent any more.

**Budgets by day of the week.** On its days, from midnight London time, the rule sets its budget. After them, and when it is switched off, changed or deleted, the usual budget goes back. If Amazon does not take that, it is tried again each day. A budget that a daily rule changed is left alone for 7 days here too (ADR-121): the rule's day passes without its budget, and the log says "changed in the last 7 days".

- **The Advertising module is off for the workspace:** no rule runs, what a rule asked for and is not sent is not sent any more, and the usual budgets go back within about an hour. The rules stay on: they go on when the module is on again.
- **The workspace is suspended:** the same as with the module off, and the rules go on by themselves when it is active again. Reading, stock numbers and tracking go on meanwhile.
- **A client leaves: suspend the workspace first, close it the next day** (`support.md`, "A client leaves"). Once it is closed nothing is written to Amazon any more, so a budget that a weekday rule had set would stay.
- Somebody changed the budget on one of those days: the rule leaves it, and that amount is the usual one from then on.
- **After Disconnect or lost rights OmniBridge cannot put a budget back.** Tell the seller to look at the campaigns below in Amazon's console.

What the rules hold now, and their last runs. IDs, amounts and codes only:

```bash
docker compose -p omnibridge -f infra/compose/compose.yaml exec -T db-main psql -U postgres -d omnibridge \
  -c "SELECT campaign_id, rule_id, usual_pence, now_pence, set_pence, left_alone, restored_on FROM app.ads_rule_budgets" \
  -c "SELECT started_at, rule_id, dry, state, stopped, items_checked, items_matched, changes FROM app.ads_rule_runs ORDER BY started_at DESC LIMIT 30" \
  -c "SELECT id, is_on, next_run_at, version FROM app.ads_rules WHERE position IS NOT NULL ORDER BY next_run_at"
```

A rule that is on with a `next_run_at` more than an hour ago does not run: look for failed jobs, and tell S3.

**After a restore** the rules are as they were in the copy: one that was switched off since is on again. Before the worker starts, switch all of them off, and let each admin try and switch on what is still wanted:

```bash
docker compose -p omnibridge -f infra/compose/compose.yaml exec -T db-main psql -U postgres -d omnibridge \
  -c "UPDATE app.ads_rules SET is_on = false, next_run_at = NULL WHERE is_on"
```

The budgets they held go back by themselves within the hour.

**Verify live (after section 3).** With one paused test campaign: make a rule that changes one bid, try it, switch it on, and compare the log with Amazon's console after its run. Then one budget by day of the week, over the end of its day.
