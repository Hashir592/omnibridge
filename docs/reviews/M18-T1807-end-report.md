# M18, T-1807 end report: S5's findings on Amazon buyer messages

S3, 24 Dec 2026. High tier (ADR-113). Synthetic data and the mock mailbox only.

The two Majors are named by ID only until this is merged (ADR-074, ADR-081). Their text then moves into `docs/reviews/security/20261224-T1803.md`, with all four Resolution lines.

## S5's findings

| Finding | Done | Tests |
|---|---|---|
| S5-20261224-01 | All 4 points | `mocks/provider-mocks/src/mailbox.contract.test.ts`, `apps/worker/src/amazon-mail.int.test.ts` |
| S5-20261224-02 | Both points, migration 0097 | `packages/db/src/amazon-inbox.int.test.ts`, `apps/worker/src/amazon-mail.int.test.ts` |
| S5-20261224-03 | Points 1 to 3 | `mocks/provider-mocks/src/mailbox.contract.test.ts` |
| S5-20261224-04 | The new link rule, with every example of S5's | `packages/core/src/links.test.ts` |

Each test failed on the old code first, for the reason S5 gives.

## What a suspended workspace does (S5 asked)

A suspended workspace goes on receiving buyer messages, as its orders do today: suspension ends its users' sessions, and the scheduled reads go on. So nothing is missing when it is opened again. A closed workspace's address is nobody's: its email is deleted at the next read and counted as `unknown_address`.

## What a seller may notice

- A message with more than 256 KB of HTML text arrives with one line in place of that text: "This message is too long to show here. Read it in Seller Central."
- A reply is refused for more kinds of link than before, among them any name that ends like a country's websites. A missing space before a lower-case word ("friday.it") now counts as a link too. The seller sees why, and can write it another way.

## Review

One `/code-review` (high): four bugs, all in the new code and all fixed, each with a test that failed first.

1. A vault that refuses the worker itself (401, 403) let every run end as a success. It now stops the run, as a vault that is away does.
2. An email somebody had answered in the webmail counted as tried twice, and was deleted unread.
3. An email that was read, but whose note could not be taken off because the mailbox went away, counted as a try.
4. A time written "10.30.am" counted as a link.

## Limits

- **Three new checks for a real account:** 7 to 9 of point 15 in `docs/ops/runbooks/amazon.md`. Until 7 is known, an account's address may also stand in `Cc`, or in the lines Zoho itself adds.
- **The notes on an email are two of IMAP's own flags.** That Zoho keeps them is not checked yet (check 9).
- **No "new address" action** (ADR-113).
