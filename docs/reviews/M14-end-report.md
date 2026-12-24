# M14 Reminders and Notes, end report

S3, 24 Dec 2026. T-1401 (high). Contract: [#281](https://github.com/Hashir592/omnibridge/pull/281), merged. Synthetic data only.

## What is done

| IDs | What it does | Tests |
|---|---|---|
| TOOL-1 | Reminders: list, add, edit, complete, snooze (1 hour, tomorrow, next week), delete, for oneself or another member | `apps/web/src/tools.int.test.ts`, `apps/ui/src/routes/tools.test.tsx` |
| TOOL-1 | A repeating reminder keeps its day and time on the London clock: both clock changes, the 31st, 29 February | `packages/core/src/reminders.test.ts` |
| TOOL-1, MAIL-2 | One notice and one email for each due time, also when a job runs twice or stops half way. Neither holds the reminder's text | `apps/worker/src/reminders.int.test.ts` |
| TOOL-2 | Notes: private by default, shared by choice. Only the author edits; an admin may delete a shared one. Two edits at once: the second is refused, and its text stays on the screen | `apps/web/src/tools.int.test.ts`, `apps/ui/src/routes/tools.test.tsx` |
| TOOL-3 | The banner, and the warning for a postcode, a phone number or an email address. The user can still save | `apps/ui/src/routes/tools.test.tsx`, `apps/ui/e2e/preview.spec.ts` |

## How privacy works (migration 0103)

- The database decides who reads a row, for each request: a reminder's maker and the member it is for; a private note's author. An admin's request cannot read them either.
- The worker cannot read notes at all. No job needs one.
- A notice can now be for one member (`notifications.user_id`). Nobody else sees it, gets its email or can mark it read.
- The audit log says that a note was shared, unshared or deleted, and by whom, with IDs only. Private notes and reminders are not in it.

## What a user may notice

- Only the maker edits or deletes a reminder. The member it is for can complete and snooze it.
- A reminder can only be for a member with the Reminders tab. If that member leaves or loses the tab, its maker is told instead; if the maker may not see it either, nobody is.
- A repeating reminder that is not completed is told once, not again for each missed time. Completing it makes the next one in the future.
- A snooze never brings a reminder forward.
- The email is on by default and can be turned off in the notification settings.
- A suspended or closed workspace is told nothing.

## Review

One `/code-review` (high): three faults, all fixed.

1. Text typed into the note that opens by itself could be lost when the list changed. A test fails without the fix.
2. Completing or deleting the last row of a later page showed an empty list. A test fails without the fix.
3. The browser test on the real stack did not know the two new menu items.

## For S2

- "Simple formatting" of notes (TOOL-2) is plain text with new lines for now. An editor is a new component.
- A done reminder cannot be deleted on the screen; the route allows it to its maker.
- Page and rows per page of both lists are not in the address, unlike the other lists.
