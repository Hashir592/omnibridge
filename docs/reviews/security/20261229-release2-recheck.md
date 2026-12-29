# Security recheck 20261229 — scope: the Release 2 findings (#333, #334, #342) and what came with them (#335, #344)

Commit checked: `231ee9a7` (main, 28 Dec 2026)   Environment: local, synthetic data, mocks only   Tooling: Cloudflare security-audit skill @c1c8a8c (light mode, as guidance)
Summary of what is new: Critical 0, High 0, Medium 0, Low 1 (a Minor).

**Verdict: Release 2 is clear to deploy at `231ee9a7` while `public_signup` is off.** No Blocker or Major is open. Before the flag is switched on, T-0206 must be built and cleared by S5. S5-20261229-01 (Minor, below) must be fixed, or done by hand as described there, before a backup is ever restored over live data.

The verdict holds for this commit. T-2107 (which eBay shop signed in) is not on `main` yet and is not covered.

## The findings of 26 December

| Finding | Result |
|---|---|
| 01 (Major), a closed workspace | **Fixed.** Probe below. |
| 01 point 4, a suspended workspace | **Fixed.** Probe below. |
| 02 (Minor), the 72-hour clean-up | **Fixed.** S3's tests repeat my probe on a throwaway restic repository, and I ran them: a dump that dies half way stores nothing, and with a cut-off newest backup nothing is removed. |
| 03 (Minor), the sign-up counter | **Fixed**, points 1 to 4. With 400,000 rows in the last hour a refused call takes 1 to 2 ms (81 ms before), takes no lock and stores no row. Point 5, the limit at the edge, is M22's and a condition of the flag. |
| 04 (Minor), what strangers can use up | **Open, as ruled:** T-0206, a condition of the flag. |
| Note 2, the return from Amazon Ads | **Done** (read). The module is checked before the exchange and again in the transaction that would make the account. The runbook switches the module off first and counts seven kinds of data at the end. |
| Note 3, the minute before the fresh backup | **Done** (read), in the runbook. |

**03, the other way that S3 chose** (the link is not looked up first) is fine. An unknown link takes a lock for its own address only, and after 30 tries in an hour it takes none and stores nothing.

### My probe of 01, again

The real handlers on real PostgreSQL, with the Ads mock. The workspace had a rule that was due, one edit by hand that waited, one sign-in and one member.

| Workspace | The sweep | The rule | The waiting edit | At the mock | Left |
|---|---|---|---|---|---|
| suspended | queued nothing | did not run | not tried | nothing | everything, as it should |
| archived, after `workspace.close` and `workspace.end_accounts` ran | queued nothing | did not run | cancelled | nothing, the bid is still 55p | no sign-in, no rule that is on, no open account, no member |

Also read: nothing but the return from a marketplace's sign-in page stores a sign-in, so no job can put one back after the closing. If somebody comes back from that page in the seconds between the closing and the end of the memberships, the daily job removes what it stored.

## What is new since the audit

| Point | Result |
|---|---|
| `app.account_rejoin` (0132) | **Holds.** Details below. |
| `POST /v1/journal/feedback-cleared` | **Holds** (read). The deletion token only; two IDs and a provider, nothing else is accepted. |
| `GET /account-states` | **Holds** (read). Limited by company in the database. It gives no error text, usage or credential. |
| `orders.same_buyer_order_id` (0126) | **Holds** (read). An order ID of the same account. It goes with either buyer record, whatever deleted it, at the account's deletion, and again after a restore. |
| `app.ebay_termination_started()` for `ob_app` | **Holds.** One time, nothing else. |
| `GET /auth/signup` answers 200 | **Holds** (read). It says only whether the flag is on. |
| Three new actions in the platform's audit | **Holds** (read). They carry IDs only; the invited person's email is not in them. |

### `app.account_rejoin`

It runs with the owner's rights, so I looked for a way to use it for something else.

- **Who may call it:** of all database roles only `ob_worker`, and the owner itself (checked in the database).
- **Across workspaces or companies:** no. The workspace comes from the transaction, and both accounts must be of that workspace, of one company and of one channel.
- **To take a live account's records:** no. The old account must be archived or deleted **and** have the record that its data was deleted. The other way round is refused.
- **The setting `app.account_rejoin` alone** opens no guard: the guards also ask whether the owner is running. S3's test sets it as the worker, and every table refuses the change.
- **Buyer data:** a buyer who was deleted with the old account is not stored again, because the ingest looks at the old account's deleted records first. If the buyer records of the old account are still being deleted when the orders move, that deletion still finds them: the vault goes by its own record of the account.
- **A filed VAT period:** the function takes the finance lock before it moves anything, and deletes no copy that is in a filed period.

## Tests

I ran the seven integration files that prove these fixes, 77 tests, and 38 unit tests: all pass. CI ran the full gate on this same commit and is green.

I did not run the full gate, the load test, the restore drill on the stack or anything against a real provider. "Read" means that I read it and did not run it.

## Finding

## S5-20261229-01 — Low (maps to Minor) — A restore from before a closing opens the closed workspace again

IDs: PLAT-2, DEL-1 (7), DEL-2, AD-5, CAP-10   CWE-672   Not caused by the fixes: they made the gap visible

### Evidence

When a workspace closes, the vault writes `workspace_closed` into the off-site journal. After a restore, only `infra/backup/apply-tombstones.sql` (db-pii) reads that line. `infra/backup/apply-account-deletions.sql` (db-main) reads only `account_deleted`, which comes on day 10. Neither it nor `docs/ops/runbooks/restore.md` closes the workspace again in db-main. The daily `workspace.end_accounts` does not help: it runs only for a workspace that db-main calls archived.

Probe: a dump of db-main, then the closing by the real handlers, then the dump restored into a second database and `apply-account-deletions.sql` run on it with the `workspace_closed` line:

| | Before the closing | After it | Restored and replayed |
|---|---|---|---|
| Status | active | archived | **active** |
| Sign-ins, rules that are on, members | 1, 1, 1 | 0, 0, 0 | **1, 1, 1** |
| The rule, when it is due | | does not run | **1 change; `update/targets` at the mock** |

### Impact

It needs a restore of a dump that is older than a closing: normally up to 6 hours, at most 14 days. Then S5-20261226-01 is back for that client. Their rules spend their advertising money again, their stock and orders are read with sign-ins they think are gone, and their people can sign in. Nothing tells the operator. Buyer data stays safe: db-pii closes the workspace again, and the vault stores nothing for it.

There is no closed workspace and no real data yet, so it does not hold up the release.

### Required fix (tests first)

1. `apply-account-deletions.sql` also reads `workspace_closed`. For each such workspace in the copy it sets `archived`, switches the advertising rules off, deletes the sign-ins and removes the memberships, before any app starts. The daily job then does the rest.
2. The 10 days count from the journal's time of the closing, not from the restore.
3. The script prints how many workspaces it closed again, and `restore.md` and the drill's last lines name that number.

Test: a dump from before a closing, restored and replayed twice: the workspace is archived, no rule is on, no sign-in and no member is left, and another workspace is untouched.

**Until then, by hand:** look in the journal for lines of type `workspace_closed` that are newer than the dump. In step 7 of `restore.md` start pii-vault and web, but not the worker. Archive each of those workspaces again in the console, then start the worker: it closes them as the first time.

Resolution:

## Is ADR-122 (3) enough for open sign-up?

Nearly. Three things are missing, for T-0206:

1. **The names must be out of the invite's text too, not only its subject.** `renderInvite` prints the inviter's name and the workspace's name in the body as well, and a stranger chose both.
2. **A limit on stored data before approval.** A new workspace can upload files and import rows without any total. The disk is shared, and a full disk stops every client.
3. **An end for workspaces that nobody approves,** for example closed after 30 days, and one waiting workspace per person.

## Hardening notes (no finding)

1. **`account_rejoin` leaves no entry in the client's audit log,** only a line in the server's log. It moves VAT and money records to another account by itself. An entry with the two accounts and the counts would let an admin or an accountant see why.
2. **Two tasks in `docs/backlog.json` have the ID T-0206:** the sign-in audit of M02 (done) and the new one before open sign-up (todo). "T-0206 is cleared" can be read wrongly. Please give the new one another ID.
