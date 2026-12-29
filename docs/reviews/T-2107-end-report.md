# T-2107, end report

S3, 29 Dec 2026, for `docs/handoffs/20261228-1500-S1-to-S3.md` (ADR-123). Risk: high. Synthetic data and our own mocks only.

## One eBay shop is one account

After every eBay sign-in the worker asks eBay one question first: which shop is this (`getUser`, eBay's fixed user ID)? Until eBay has answered, nothing else of the account is read, and its writes wait.

| The shop that signed in | What happens |
|---|---|
| New here, or the account's own | Confirmed. The first listing scan and order poll start |
| Another account of this workspace, connected or only disconnected | Refused. The card names that account and says to connect it again from there |
| Connected in another workspace | Refused: "This eBay shop is already connected to OmniBridge. Nothing was saved." Never where |
| Not this account's shop | Refused. Nothing of it is read. The account keeps its data and asks for its own shop |

A refused sign-in is deleted. Two unique indexes keep the rule, so of two sign-ins at the same moment only one passes, in one workspace and in two. eBay's ID is on the row that the deletion of the account's data already removes, so it goes with it.

| Point | Tests |
|---|---|
| 1 to 4 | `apps/worker/src/ebay-first-call.int.test.ts` (13), `apps/web/src/connections.int.test.ts`, `apps/worker/src/outbound.int.test.ts`, `apps/ui/src/routes/connections/connections.test.tsx` |
| 5 | `packages/db/src/account-deletion.int.test.ts` |
| 6 | `packages/governors/ebay/src/budget.test.ts`, `mocks/provider-mocks/src/adapters.contract.test.ts`; runbook `docs/ops/runbooks/ebay.md`, item 11 |
| 7 | `tests/config/ci.test.ts` |
| 8 | `packages/providers/amazon/src/orders.test.ts` |

Point 9: `apps/ui/src/routes/shipping/rules.ts` and the opening of the set-up page are untouched.

## Found on the way

1. **A disconnected eBay account could not come back.** The sign-in was stored, but the account stayed disconnected. Point 2 sends people there, so it is fixed here.
2. **No screen or route adds a new eBay account.** Only the seed makes one. S1 decides (PS-061, 7).
3. **The code review** left one point outside this task, in Amazon's first call. It went to S1 and S5.

## For the reviewer

1. The tests-first commit is `f30d8b35`. It was made after the code was written, because the commit hook's type rules refuse tests of types that do not exist. Before the code, the unit tests among them were run and failed for the expected reasons; the integration tests were not run then. One was checked with a planted fault: with the shared token cache back, the "other shop" test fails.
2. ESLint over the whole repo runs out of memory on this PC. I ran it on the changed files.
3. The browser tests did not run here. CI runs them.
4. `getUser` was never called live. It comes from eBay's documents.
