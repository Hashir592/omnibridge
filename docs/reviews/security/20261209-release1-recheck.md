# Security re-check 20261209 — scope: Release 1 findings S5-20261204-01 to -03, and the eBay limits after T-1503 and T-1504

Commit audited: 6cb0712 (main, #215 merged; #216 after it is docs only)   Environment: local (code and migrations read by hand; no probe needed)   Tooling: Cloudflare security-audit skill @c1c8a8c (light mode)
Summary: Critical 0, High 0, Medium 0, Low 0. New findings: none. Open from 20261204: none.

**Verdict for the Release 1 deploy (M22): clear from S5.** Two conditions, neither a finding:

1. main's CI is green on the deploy commit. The last two finished runs on main (5c58b44, 8159eeb) failed the dependency audit on cross-spawn 7.1.0 (GHSA-w3gc-668g-rf8f, CVSS 8.1). #215 moved it to 7.1.2 (`pnpm-lock.yaml`); the runs for 6cb0712 and 9a65345 had not finished when I wrote this.
2. The edge checks of 20261204 "Needs validation 2" are done on the server at M22: a body limit at the edge, no `trusted_proxies` on the edge Caddy, how admins reach the console, and a forged `X-Forwarded-For: 10.0.0.1` from outside answering 403 on the console. They live outside this repo, so code cannot prove them.

S1 asked for this re-check (9 Dec 2026), so it is not a new audit.

## S5-20261204-01 — website request bodies: fixed, holds

- `apps/web/src/contract.ts:465-492`: the website `preParsing` hook refuses a declared `Content-Length` over `WEBSITE_BODY_LIMIT` (512 KB) before reading, and otherwise counts while it reads and throws 413 at the first chunk past the limit, with `Connection: close`. At most the limit plus one stream chunk is kept in memory, and `Buffer.concat` only ever joins what is under the limit.
- A non-number `Content-Length` gives `NaN`, which is not over the limit, so the counting path still caps it.
- The eBay webhook route has no `preParsing`, so Fastify's own `bodyLimit` (`WEBHOOK_BODY_LIMIT`, 64 KB) applies while it streams.
- The optional UUID check in `onRequest` was not added. Nothing is read past the limit before the 413, so it is not needed.

## S5-20261204-02 — label buys and the switches: fixed, holds

- Worker `apps/worker/src/labels.ts`: `held()` (lines 199-204) reads `OutboundWriteRepository.gate` (maintenance, and the carrier account's `paused_at`; an account the context cannot see counts as paused) and throws `GovernorWait` for a minute, so no attempt is spent.
  - It runs before the buyer record is read (line 241, F-M15-T1503-02), so a held job decrypts nothing.
  - It runs again inside the slot, just before `parcelSending` and `createParcel` (line 271), for each parcel. That is the guard invariant 20 asks for.
- Web `apps/web/src/shipping.ts:250-258`: `notInMaintenance` answers 409 with plain words, and `createLabels` (line 741) calls it before `requestLabels`. That is the only caller of `requestLabels`; reprints (`labels.fetch`) stay allowed, as the finding asked.
- The carrier kill switch is covered too (ADR-098), which closes 20261204 "Needs validation 3".

## S5-20261204-03 — what a website signature covers: fixed, holds

- `websiteSignedPrefix` (`packages/contract/src/routes/website.ts:35-42`) is `METHOD \n path \n timestamp \n Idempotency-Key \n`, followed by the raw body.
- Inbound (`apps/web/src/website.ts:188-201`) uses `request.url` up to the `?`, which is the path as sent, with the connection and order IDs in it, and the request's own `Idempotency-Key`. The order Fastify routes to is taken from that same path, so a seen call cannot be moved to another order or replayed under a new key.
- Outbound (`packages/providers/website/src/index.ts:136-157`) signs the same way with `url.pathname`.
- No inbound website route takes a query string. Only one outbound call has a query (`GET omnibridge/orders?updatedSince=…`), and it is a read. That is hardening note 1 below.

## eBay limits after T-1503 and T-1504 (20261204 "Needs validation 1"): hold, no finding

Checked against RL-2, RL-3, EBAY-8 and EBAY-9:

- **Counted before each send, app-wide (RL-2, EBAY-8):** `app.ebay_budget_reserve` (0069) adds the calls in one conditional `UPDATE … WHERE (calls + n) * 100 <= cap * percent` per API and US Pacific day. A refused reservation counts nothing, and the worker sends nothing. Two workers racing for the last call cannot both pass.
  - Caps from `getRateLimits` can only lower the stored cap. They take the smallest daily limit of the resources OmniBridge calls (`capsFromRates`).
  - Non-urgent work stops at 80% and everything at 95% (`EBAY_THRESHOLDS`).
- **Per listing (EBAY-9):** `EbayRevisionGuard.admit` (`packages/db/src/ebay-revisions.ts`) locks every row of each listing the write carries, in id order. It counts one revision per eBay item ID (variations share the count), commits before the send, alerts at 200, and holds at 240 until eBay's reset. The guard serialises writers, so the count cannot pass 240.
  - A retry of a failed send counts again, which errs on the safe side.
  - The guard runs only for `ebay.stock_push` and `ebay.trading_stock_push`. Those are the only eBay writes that revise a listing in Release 1.
- **No budget spent on a held write (F-M15-end-02):** in `packages/providers/kit/src/outbound.ts:337-345`, `heldUntil` runs before the governor, so a listing already on hold reserves nothing. Only the write that reaches 240 reserves one unit and sends nothing. That is wasted, not over-spent.
- **Batching (F-M15-T1503-01, T-1504 `c02bbf0`):** `joinWaiting` (`packages/db/src/stock.ts`) never joins a listing that is on hold or at 200 revisions today. It joins only a write that is still inside its debounce minute, has not been tried, and carries no such listing, under `FOR UPDATE … SKIP LOCKED`. So one held listing cannot hold back the others in a batch, and a batch cannot carry a listing that is about to hold.
- **Separate governors (RL-3, invariant 16):** `packages/governors/ebay` imports only `@omnibridge/core` and its own files. The dependency-cruiser rule `governors-share-nothing` enforces this in the gate.
- **The webhook's key-fetch budget** (`DailyCallBudget`, UTC day) is far under eBay's limits, as recorded in 20261204. No change.

## Needs validation

1. The edge checks for M22, carried from 20261204 "Needs validation 2" (see condition 2 above).

## Hardening notes

1. **The outbound website query is not signed.** `updatedSince` on the order read is outside the signature. Someone who could change TLS traffic could only narrow a read, and the nightly read repeats it. If the website plugin is ever changed, adding the query string to the signed path costs one line on each side. Optional.
2. The three hardening notes of 20261204 (eBay endpoint limiter, website egress checked by name only, no freshness check on eBay deletion notices) are unchanged and still optional. Egress by address belongs to M22's nftables work.
