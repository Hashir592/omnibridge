# M16 Finance I: end report (S3, 15 Dec 2026)

Module: M16 (ADR-102). One task, T-1601 (high), plus the contract PRs. S2 built the screens as T-0322 (#224). S4 reviews M13 and M16 together later, so there is no S4 round now.

## PRs

- **#222 and #223, the contract** (merged 9 Dec): every finance route, the import columns and the prompt text.
- **#225, T-1601** (merged 15 Dec, full gate green in CI): everything below. It also wires S2's import page to the typed reason S2 asked for (`docs/handoffs/20261215-1740-S2-to-S1.md`).

## What is built

- **Expenses (EXP-1, EXP-4, EXP-7):** net, VAT and gross in pence and the rate in basis points, always gross = net + VAT. The typed side stays as typed. The purchasing company is the default; another company, or a move, needs a typed reason. A stock purchase moves no stock.
- **Suppliers and categories (EXP-2, EXP-3):** typed once, then offered. Payroll and Intercompany are reserved. Bank details are ciphertext under the workspace's data key, bound to the supplier's row, for admins only. The audit log says only whether a supplier has them.
- **Attachments (EXP-6):** PDF, JPG or PNG by content, 10 MB, unreadable until clamd says clean. An infected file goes at the next purge.
- **Recurring (REC-1 to REC-3):** the daily job makes each entry once per template and day, and a day missed by an outage is made too. An edit changes future entries only. Resuming starts from today, with no back-fill.
- **Reminders (EXP-5):** 3 days before the due date, on it, then every 7 days while overdue. One notice per bill, resolved when it is paid, deleted, moved or due on another day.
- **Import (IMP-1 to IMP-4):** CSV and pasted tables go through one check, run again on save. All kept rows are saved, or none. VAT may be a penny out, no more.
- **Payroll (PAY-1 to PAY-6, USR-10):** one record per employee and month, in the employee's company. There is no column for the data PAY-3 forbids and no link to a user.
- **Retention (PRD 7.3):** expenses and their files go 6 years after the invoice date, payroll 6 years after its month, and leavers 6 years after their end date once no payroll is left. A record already past its 6 years is refused on entry.
- **Audit (FIN-3, FIN-4):** every change has before and after values; purges record counts only. The marker scan covers all seven finance tables.

**Tables:** 0076 `expense_categories`, `suppliers`, `recurring_expenses`, `expenses`, `expense_attachments`; 0077 `employees`, `payroll_records`. Forced RLS on all. The company policies name `ob_tenant_rw`, so they bind web and worker alike.

**Jobs:** `finance.daily-sweep` at 06:15 London queues `finance.daily` (recurring entries, then reminders) and `finance.retention` per workspace.

## Acceptance

- `[FIN-1]` property tests for the VAT sums: PASS (`packages/core/src/expense-vat.test.ts`).
- `[AT-19]` a monthly template makes its entry once and notifies: PASS (`packages/db/src/finance-daily.int.test.ts`, `apps/worker/src/finance.int.test.ts`).
- `[AT-20]` the import refuses VAT more than £0.01 out and flags a duplicate supplier and invoice number: PASS (`packages/core/src/expense-import.test.ts`, `packages/db/src/finance-daily.int.test.ts`).
- `[PAY-5][PERM-3]` a child without Finance, or without the company, sees no payroll: PASS (`apps/web/src/finance.int.test.ts`).
- `[EXP-6]` an infected file cannot be opened, and purges run at 6 years: PASS (`apps/web/src/finance.int.test.ts`, `packages/db/src/finance-daily.int.test.ts`).
- Route walker and RLS coverage with the new tables: PASS (`apps/web/src/isolation.int.test.ts`, `packages/db/src/tenancy.int.test.ts`).
- Full gate, Semgrep included: PASS (CI on #225).

## Checked on the local stack

The finance screens ran against the real web app, worker and database, with the seeded data: the five lists, an import with two bad cells and a reason, a template due today (the worker made its entry within a second) and the two notice types. An upload was stored and waited for its scan; clamd was not running, so the scan itself was not seen here. One answer was filled in by hand, the shell's `/api/mock/session` (F-M03-r2-01, still open): without it every signed-in page is empty on the real stack.

## Review

One `/code-review` at high effort: six findings, all fixed, each with a test that failed first (`20dbe5d`, `a1726c4`).

1. An import row priced without VAT could pass the £10,000,000 limit and then break the expense list.
2. A one-character supplier VAT number passed the preview and failed the save with a server error.
3. A date already past its 6 years was taken, then deleted by the next morning's purge.
4. An entry deleted today was made again when its template was resumed the same day.
5. An upload that failed half way left its encrypted bytes on disk.
6. The import's body limit was below its own text limit for non-Latin text.

The migration linter then refused three 32-bit columns in 0076; they are `bigint` now, as in the other tables.

## Decisions made

- Uploads are base64 in JSON with a body limit per route, so no multipart dependency.
- A saved supplier and invoice number is an error in the import; the same supplier, date and amount is a warning.
- A past start date, and a resume, make nothing for days before today.
- `finance.bill_due` is emailed by default and can be switched off (PS-042).
- The worker's files volume is now writable, because the daily purge deletes files.
- An employee with payroll cannot change company, so past costs stay where they were paid (PAY-4).
- A name shared by two companies matches neither in an import.
- The workspace data-key code moved out of the credential store into `WorkspaceDataKeys`, which both use.

## Open points

- PS-042, for S1: the email default and the writable volume.
- A private note for S1 and S5: `docs/private/20261215-S3-to-S1-worker-company-policies.md`.
- If the database commit itself fails after an upload, the encrypted bytes can stay on disk with no row. A sweep of files without a row would close it.
