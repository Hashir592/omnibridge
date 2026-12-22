# M15, T-1502 end report: eBay messages, feedback and health

S3, 23 Dec 2026. High tier. All on the mock: no real eBay account was read. It is part of the "customer service and health screens" milestone, so S4 reviews it in Release 3, as T-1802 (S1 to confirm).

## S1's points (part C)

- **C1. Build it as the backlog lists it: done but for the finances reads**, with the halfway pause (ADR-080). Message content is only in the vault. The finances reads are not built: eBay wants a Digital Signature key for them that nothing in our plan covers (PS-048).
- **C2. End report, PR with auto-merge, one block for Session 1: done.**

## What it does

- **Messages (CS-1, CS-2):** each account's conversations every 15 minutes, all 30 days once an hour. Text and usernames go to pii-vault and nowhere else; db-main holds who, when and what about. Everything of a conversation goes 30 days after its last message.
- **Replies, read and archived** go through the one outbound path, so the kill switch and the eBay budget hold for them. eBay has no key against sending twice: a reply that may have arrived is looked up in the thread and never sent again by itself.
- **Feedback (CS-3):** 12 months of ratings and comments with eBay's own counts, every 2 hours; a notice for new neutral or negative feedback; one public reply. eBay is asked how the feedback stands before every reply, so another reply is never written over.
- **Health (HLT-2 to HLT-5):** eBay's current and projected standards once a day per account, a notice when the seller level or a projected rate gets worse, its age on the card, and nothing beside Amazon's figures.
- **S5's hardening 4 and key-reader note, and S4's ADR-101 test:** done.

## Acceptance

- Message content only in the vault, gone at 30 days: PASS (`apps/worker/src/ebay-messages.int.test.ts`, `[CS-2][DEL-1][AT-8]`, with a scan of all of db-main).
- `[AT-22]` no eBay and Amazon metrics side by side: PASS (`apps/web/src/ebay-service.int.test.ts`).
- `[EBAY-8][INV-8]` ADR-101: PASS (`packages/db/src/stock.int.test.ts`); it failed when the rule was taken out.
- Full gate, Semgrep included: runs in CI on this PR.

## Review

One `/code-review` (high). Five findings fixed, each with a test that failed first:

1. A token refused first and then a lost answer sent a reply twice.
2. One message without a readable ID or date stopped the account's whole inbox.
3. Feedback could be missed if eBay lists the oldest first.
4. A standards read put off by the budget cost the next day's calls twice.
5. A reply of several lines was not recognised when eBay shows it on one line.

CI then found one more, fixed: the three new tables did not carry the origin tag of INT-6.

The sixth is a ruling, not a fix: what of T-1502's rows an eBay termination must delete (PS-049, 3).

## Decisions made

- The buyer's username of a feedback is kept 30 days (PS-049, 1). Emails and phone numbers are taken out of comments before they are stored.
- Feedback that eBay removed goes after two full daily reads without it. Notices are only for feedback of the last 14 days.
- The seller-level notice follows eBay's current level; the rate notices follow the projected rates. A first reading gives a notice only when it is below standard.

## Limits

- **About 40 eBay accounts across the whole app** for standards: eBay allows 100 of these calls a day, we stop at 80%, and an account needs two. More accounts wait a day.
- **The daily limit of the Message API** is a careful guess until eBay's own figure is read (`developer.analytics`).

## To check on a real account

The order in which eBay lists feedback and messages; the names of the standards metrics; the resource names in the rate-limit answer; that the seller's own username reads as in the messages.
