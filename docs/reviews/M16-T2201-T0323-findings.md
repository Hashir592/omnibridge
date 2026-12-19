# M16, T-2201 and T-0323 pre-deploy findings — round 1 (ADR-103)

Reviewed: M16 (T-1601 #225 at `91186c8`, T-0322 #224 at `3924fd6`), T-2201 (#228 at `e485103`, #229 at `bb3b1e2`), T-0323 (#230 at `dd133db`) and the list layout #232, all on `main` at `24cfa85`. verify.sh: PASS (CI full gate green on `24cfa85`, run 50143474032; Semgrep passed on the #230 and #232 PR runs). Locally: `verify --quick` PASS (454 s); unit fault runs below. Docker Desktop was not running, so no integration suite or real-stack run was repeated locally; those items rest on CI.
Acceptance re-run: 9/9 PASS.

## Acceptance

| # | Task | Item | Result | Evidence |
|---|---|---|---|---|
| 1 | T-1601 | [FIN-1] VAT sums; gross = net + VAT in every path | PASS | `expenseAmounts` rounds once, half up (`packages/core/src/expense-vat.ts`); `expenses_adds_up` and `recurring_expenses_adds_up` CHECKs in 0076 hold it for entry, edit, override, import and recurring alike. Fault run 5 caught. |
| 2 | T-1601 | [AT-19] a monthly entry is made once | PASS | `expenses_occurrence UNIQUE (workspace_id, recurring_id, occurrence_date)` in 0076, plus the job key `finance.daily:<day>`; CI `finance-daily.int.test.ts`. |
| 3 | T-1601 | [EXP-4] another company or a move needs a reason, kept in the audit entry | PASS | `bookedCompany` (`finance-shared.ts:150`), `moveExpense` (`finance.ts:469`) audits `finance.company_moved` with the reason; `updateExpense`'s body is `.strict()` and has no company. |
| 4 | T-1601 | [EXP-3] bank details ciphertext, admins only | PASS | `bank_details bytea` + `bank_key_version` FK to the data keys (0076:41); both routes `adminOnly: true` (`contract/routes/finance.ts:36`); lists and audit carry `has_bank_details` only. |
| 5 | T-1601 | [PAY-3][PAY-5] payroll | PASS | 0077 has no column PAY-3 forbids; company policies on `employees` and `payroll_records`; CI `finance.int.test.ts:273`. |
| 6 | T-1601 | [EXP-6][PAY-6] the 6-year purge takes the file with the row | PASS | `finance.retention` purges expenses, payroll, then `files.purgeExpired`; the new `files.unlisted` sweep removes anything left with no row. |
| 7 | T-2201 | [PERM-3][TEN-5] a child gets only its ticked tabs, companies and their accounts | PASS | `#visible` reads in `runMember` (RLS, restrictive `channel_accounts_scope`) (`apps/web/src/auth/service.ts:941`); CI `auth.int.test.ts:1294`. |
| 8 | T-0323 | The real-stack test was red before the change | PASS (by code) | At `bae700c` the shell read `mockApi.session` (`/api/mock/session`), which a production build does not serve, so the menu was empty. Not re-run on a stack here. `tests/e2e/shell.spec.ts` passes in CI's stack job for the admin and the child. |
| 9 | all | CI full gate green at merge (Semgrep included) | PASS | PR checks of #225, #229, #230, #232 and `main` run 50143474032. |

## Focus points

**M16.** All five points from S3's paste hold (rows 1 to 6). No finding.

**T-2201.**
- 0078 moves only restrictive policies on `ob_app` that read `app.company_ids`. The three left alone are reasoned in its header and pinned by `schema-rules.int.test.ts:70`. Every job runs in `runWorkspace` (`packages/queue/src/runtime.ts:350`). The `companyIds: []` contexts in the worker are enqueue contexts only, so no job sees fewer rows.
- Backups: `retention.sh` treats db-pii first (3 days, by count and by absolute age). Then db-main: 14 days both ways, `db-main-6h` 2 days by age, the journal 31 daily. `expired-snapshots.mjs` fails closed on bad input.
- File sweep: only `<uuid>.bin(.tmp)` files at the workspace folder's top level, older than 24 h, with no `app.files` row. `app.files` is workspace-scoped only, so the job's context sees every row. Key files live in a subfolder and do not match. No finding.
- EVRI-7: I read it the same way. The contacts are for the runbook, so the operator's `carrier.auth_lost` log alert is the right place, not the seller's notice.

**T-0323.**
- `BUILT` drives the menu, the start page and notice links. The shell's tabs, companies and accounts come only from `GET /auth/session`. A company taken away falls back to Combined (`permittedCompany`).
- Change password and both sign-outs call the real `/auth/password/change`, `/auth/sign-out` and `/auth/sign-out-all`.
- The production-build test builds with the image's command and finds no `/api/mock`, no `mockServiceWorker`, no demo names and no unbuilt screen's chunk.
- The dev seed's child is synthetic, and `refuseOutsideDev` guards it.
- F-M03-r2-01 (the production SPA's session from the mock route) is **resolved and verified**.
- #232 is layout only and was approved by Hashir. No finding.

## Fault runs (ADR-085; each planted alone, then reverted)

| # | Fault | Caught by |
|---|---|---|
| 1 | `permittedCompany` keeps a company that was taken away | `session-data.test.ts` (1 failed) |
| 2 | menu ignores the child's ticked tabs | `nav.test.ts` (2 failed) |
| 3 | admin-only items shown to a child | `nav.test.ts` (2 failed) |
| 4 | every screen counted as built | `nav.test.ts` (5 failed) |
| 5 | inclusive VAT divided by 10,000 instead of 10,000 + rate | `expense-vat.test.ts` (3 failed) |
| 6 | session tabs not filtered by the server's answer | `session-data.test.ts` (2 failed) |
| 7 | a `/api/mock/` path in a built screen | `production-build.test.ts` (1 failed) |
| 8 | `home` added to `BUILT` | **not caught**: see F-T0323-01 |

## F-T0323-01 — Minor — The router does not follow `BUILT`, so "one list" is really two
Area: Correctness (maintainability)  IDs: NFR-8 (supports PERM-1)
Evidence: `apps/ui/src/router.tsx` picks Home and `mockupRoutes()` by `import.meta.env.DEV`, not by `isShown`. With `'home'` added to `BUILT` (fault run 8), the production build is unchanged and all three build tests pass. A production menu would then show Home, whose `/` route is still `StartPage`. In the other direction, a screen taken out of `BUILT` keeps its production route, reachable by URL; the server still enforces the tab. ADR-103 and T-0323's scope say the routes follow the one list. The comment in `nav.ts` asks for a second edit by hand instead.
Required fix: derive the production routes from `BUILT`. Either build `mockupRoutes()` and the Home choice with `isShown(key)` on a build-time constant, or add a unit test that checks every `BUILT` key has a production route and every production route belongs to a `BUILT` key, so the two cannot drift. It can wait until the next screen is added to `BUILT`.
Resolution: accepted, deferred as S4 allows. S2 fixes it in the PR that next adds a screen to `BUILT` (T-0324 or later): a unit test that every `BUILT` key has a production route and every production route belongs to a `BUILT` key, or routes derived from `BUILT`.
