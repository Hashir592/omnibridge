# Amazon runbook (AMZ-1 to AMZ-14, T-1801)

OmniBridge reads orders and listings from Amazon UK, sends stock and tracking, and deletes an account's data when it is revoked or disconnected. It calls the Selling Partner API (SP-API) in the EU region, marketplace `A1F83G8C2ARO7P`, only from the worker, through the Amazon governor (invariants 15 and 17). Development and CI call only the mock (`mocks/provider-mocks`). Amazon's API models are kept out of git, in `docs/private/specs/amazon/`, downloaded once.

## Before go-live

1. **The app.** One SP-API app in the Solution Provider Portal, in Draft (unlisted). Amazon allows an unlisted app 25 seller authorisations (AMZ-2). The console shows how many are used. Platform admins are warned at 20. List the app on the Appstore (3 to 4 weeks of review) before passing 25.
2. **Roles, all in one submission (AMZ-3).** Adding a role later forces resubmission and every seller to authorise again. Check every operation below against Amazon's role-to-operation table before submitting.

   | Role | What OmniBridge uses it for | Operations |
   |---|---|---|
   | Product Listing | Stock quantities (INV-8) | `listings.patchListingsItem`, `listings.searchListingsItems`, `feeds.*` (`JSON_LISTINGS_FEED`) |
   | Inventory and Order Tracking | Orders, listings report, tracking | `orders.searchOrders`, `orders.getOrder`, `orders.confirmShipment`, `reports.*` (`GET_MERCHANT_LISTINGS_ALL_DATA`, `GET_FLAT_FILE_RETURNS_DATA_BY_RETURN_DATE`) |
   | Direct-to-Consumer Shipping (Restricted) | Delivery name, address and phone for labels | the recipient data of `orders.searchOrders` |
   | Finance and Accounting | Fees and payouts (FEE-1, FEE-4) | `finances.listTransactions` (2024-06-19), `finances.listFinancialEventGroups` (v0) |
   | Buyer Solicitation | Review requests (CS-5) | `solicitations.getSolicitationActionsForOrder`, `solicitations.createProductReviewAndSellerFeedbackSolicitation` |
   | Selling Partner Insights | Account health and feedback (HLT-1, HLT-6, CS-4) | `reports.*` (`GET_V2_SELLER_PERFORMANCE_REPORT`, `GET_SELLER_FEEDBACK_DATA`) |
   | Every role | The first call and the weekly keepalive | `sellers.getMarketplaceParticipations` |

   Not requested: Buyer Communication (buyer messages go by Amazon's email relay, CS-6), Tax Invoicing and Tax Remittance. See the verify-live list for the one condition on Tax Invoicing.
3. **Login and redirect pages (AMZ-5).** Register `https://app.omnibridge.co.uk/connect/amazon/login` and `https://app.omnibridge.co.uk/connect/amazon/callback` in the app. Both are HTTPS and send `Referrer-Policy: no-referrer`.
4. **App credentials.** A platform admin enters the LWA client ID and secret in the console as `amazon.lwa_client_id` and `amazon.lwa_client_secret` (`docs/ops/secrets-register.md`). They are never written in the repo, a ticket, a log or chat.
5. **The app's ID.** Put the app's ID from the Solution Provider Portal (it starts with `amzn1.sp.solution.`) in the deploy settings as `AMAZON_APPLICATION_ID`. It is public, and it is not the LWA client ID. Without it, Connect Amazon answers "not available here yet", and web names the missing setting in its log at the start (`provider.setting_missing`).

## The LWA client secret (AMZ-10)

The secret expires 180 days after it is set. Rotation is manual, in the Solution Provider Portal.

1. Platform admins are reminded on days 150, 165 and 173 (the `platform.amazon_secret_rotation` notices), and on every Amazon notice email. Rotate early in the week, never on a Friday.
2. Generate the new secret in the portal. Amazon keeps the old one working for 7 days.
3. Enter the new one in the console as `amazon.lwa_client_secret` **next**.
4. Promote it to **current**. The reminders clear, and the new secret's 180 days start.

## Connecting a seller (AMZ-4 to AMZ-8)

1. Connections, then Connect Amazon. Choose the company and a name.
2. The browser goes to Seller Central's consent page and back to OmniBridge.
3. The first call checks that the seller sells in the UK and that the token is that seller's own. Nothing syncs until it passes.
4. Then the listings report and the 2-minute order poll start.

One seller account belongs to one workspace (AMZ-7). A second workspace is told only that the account is connected elsewhere. Re-authorising keeps the old token, inactive, for 7 days (AMZ-8).

If OmniBridge refuses a return after the seller agreed (another seller account, already connected, the account limit, or no longer an admin), it keeps nothing. Amazon still lists OmniBridge among the seller's authorised apps until the seller removes it there. That is harmless.

## "Needs re-authorisation" (AMZ-12)

Amazon sends no revocation signal. An account is marked **Needs re-authorisation** when token refresh answers `invalid_grant`, or after 3 authorisation errors in an hour. Then:

- workspace admins get `channel.auth_lost`, and platform admins get `platform.amazon_reauth_needed`;
- within the hour, the account's 10-day deletion clock starts from the time it was marked (next section).

Admins are also asked to authorise again 330 days after the last authorisation (`channel.auth_expiring`), because Amazon's documents disagree on the refresh token's lifetime.

To fix it: open the account and choose Re-authorise. The notices clear, and so does the deletion clock.

## Deletion after revocation or Disconnect (AMZ-13, DEL-1, DEL-3)

Amazon requires an account's data to be deleted within 30 days of revocation or disconnection (DPP 1.7).

1. **Day 0.** The account is marked Needs re-authorisation, or an admin disconnects it.
2. **Days 1, 5 and 9.** Its admins get a warning (`channel.deletion_scheduled`). Each warning goes once.
3. **Day 10.** The hourly `amazon.watch` job queues one `amazon_revocation` deletion run through the one deletion service. It hard-deletes the account's buyer records in the PII store and writes the tombstones. In the transaction that queues it, the account is archived, as Disconnect does it, and its data goes from db-main, except the statutory finance subset below. Listing details, report data, stock and tracking updates with their content and feed records, same-buyer groups, label request lists, sync positions, counters, notifications, the tokens and the seller ID all go.
4. **By day 24.** Main-database backups keep 14 days, so every copy is gone (P-013).

After that:
- an admin can download the account's deletion certificate (DEL-3). It gives the counts per store of what went, and of every part of what stays;
- the seller can connect again only as a new account.

Re-authorising before day 10 stops the clock.

**What stays: the statutory finance subset (PRD 7.3).** None of it holds buyer data.

- order records and order lines
- VAT ledger entries
- refunds and refund lines
- the status history of each order
- fees, sales and refunds as the channel booked them, payouts, and the VAT totals entered from the channel's invoices
- shipments and parcels, with their tracking numbers and label costs (the record of labels bought from the carrier)
- the listings those order lines point to, as IDs only

The archived account entry, the workspace's own stock log and audit log, and the records of the deletion itself also stay. Everything else goes.

A stock movement no longer names a deleted listing, and a shipment no longer names a same-buyer group. The rule is in one place, the database function `app.account_data_purge`. An eBay termination (EBAY-11) uses the same function and the same list.

A restore of an older db-main brings the account back, so the restore runbook applies the deletion again (step 5).

If a deletion run fails after its retries, it waits in the dead-letter queue (console, Jobs). Fix the cause and re-send it. The run ID comes from the job's key, so a re-sent run is the same run.

## Keepalive (AMZ-11)

An account with no successful call for 7 days gets one `sellers.getMarketplaceParticipations` call, at most once a week. Accounts that poll every 2 minutes never need one.

## Stock and tracking

- **Stock (INV-8).** Up to 20 SKUs at once go as one `patchListingsItem` each. More go as one `JSON_LISTINGS_FEED`, checked every minute for up to 2 hours. Each SKU gets its own result. If Amazon has not finished after 2 hours, every SKU of the feed fails as `amazon.feed_timeout`. Only merchant-fulfilled (MFN) listings are pushed. FBA moves no stock and stores no buyer (INV-9).
- **Tracking (TRK-1, AMZ-14).** A label on an Amazon order queues one `confirmShipment` with its order items and one package reference, on TRK-2's schedule. Before a retry, the order's packages are read (`getOrder` with PACKAGES only), so a lost answer never confirms twice. Own Evri and DPD labels get no Buy Shipping claims protection, and the order page says so.

## Buyer messages (CS-6)

- **Coming in.** The seller adds the account's address (Connections, Amazon messages) under Buyer Messages in Seller Central. The worker reads the mailbox every 2 minutes. An email counts only when Amazon signed it, it comes from the relay domain, its address is known, and the order it names is the account's own. Every other email is deleted and only counted (`amazon_mail.refused` in the worker's log, with the reason).
- **Going out.** The seller adds `amazon-msg@omnibridge.co.uk` as an approved sender. A reply goes to the buyer's relay address only; the code refuses every other one.
- **"Not sent" on a reply.** The worker's log has the reason (`amazon_mail.reply_failed`):

  | Reason | What it means | What to do |
  |---|---|---|
  | `amazon.reply_refused` | The mail server refused it for good | Answer in Seller Central; look at the mailbox if it happens again |
  | `amazon.reply_unconfirmed` | The connection was lost while it was handed over: it may have been sent | Look in Seller Central first, then write again if it is not there |
  | `amazon.reply_not_sent` | The mailbox could not be used for about 5 hours | Check the password and Zoho's status, then write again |
  | `amazon.reply_text_gone` | Its text was deleted before it was sent | Nothing: the conversation was deleted |

- **"Send test"** proves that our mailbox and the address work. Only a real buyer message proves that Seller Central has the address.

## Verify live (M22)

Check each item against the live Amazon sandbox or production before go-live, then update the code and this list.

1. **Tax Invoicing (AMZ-3).** Check that the recipient name comes with the shipping address under Direct-to-Consumer Shipping alone. If not, add Tax Invoicing before the role submission goes.
2. **Role-to-operation table (AMZ-3).** Check every operation in the table above.
3. **Document host.** Feed uploads, report documents and feed results use links signed for `tortuga-prod-eu.s3-eu-west-1.amazonaws.com` (the egress list in `packages/providers/kit/src/http.ts`). Check that UK documents use no other host.
4. **The listings feed (INV-8).** Check the `JSON_LISTINGS_FEED` message (header version 2.0, `issueLocale` en_GB) and the processing report. The report's schema is not in the models; the parser was built from Amazon's documents (`FeedResultV1`).
5. **The seller check (AMZ-7).** Check that `searchListingsItems` with another seller's ID refuses the token, as the first call expects.
6. **Order totals (ORD-3, VAT).** Check that Amazon UK's order amounts include VAT, as the ingest assumes.
7. **Delivery fields.** Check the v2026-01-01 recipient fields (name, address lines, phone) as read for labels.
8. **Carrier codes (TRK-1).** Check that `confirmShipment` accepts `Evri` and `DPD` as carrier codes on Amazon UK, and that it still accepts v0 confirmations for MFN orders.
9. **Package read-back (ADR-090 2).** Check that `getOrder` with `includedData=PACKAGES` returns a confirmed package's tracking number at once, as the lost-answer check expects.
10. **Rate limits (RL-1, AMZ-9).** Check each operation's rate and burst against the `x-amzn-RateLimit-Limit` header. OmniBridge learns the rate from that header only on a 429.
11. **Refresh-token lifetime (AMZ-12).** Confirm it, so the 330-day warning can be kept or dropped.
12. **Unused keys (AMZ-11).** Confirm which keys Amazon deletes after 90 days unused, and that one weekly call keeps them.
13. **Daily reports (HLT-1, CS-4, ORD-7).** Read one real health, feedback and returns report. Check the column names, the dates (day first), the A-to-z values (`Y` or `N`) and the refunded amounts. Check whether the feedback report ever holds 4 or 5 stars: Amazon documents 1 to 3 only.
14. **Review requests (CS-5).** Check that `getSolicitationActionsForOrder` names the action `productReviewAndSellerFeedback`, and that orders carry `deliverByWindow`. An order without it is never asked about.
15. **Buyer messages, before the first seller uses them (CS-6).** With one real account and one real message:
    1. Seller Central accepts an address with a plus sign under Buyer Messages. If not: one Zoho alias per account, on the `amazon-msg@` user.
    2. The email's headers: Zoho writes one `Authentication-Results` line of its own (`mx.zohomail.eu`) above the sender's, and Amazon signs with `amazon.co.uk` or `marketplace.amazon.co.uk`. If anything differs, every message is refused: the code expects exactly this.
    3. Attachments come with the message.
    4. After it is read, the email is in no folder of the mailbox, Trash and Spam too.
    5. A reply reaches the buyer, shows in Seller Central, and is not in Sent.
    6. "Send test" arrives: Zoho may handle mail from a mailbox to itself in another way.
    7. The account's own address stands in `To`, and Amazon's signature covers `To` and `Subject` (the `h=` part of `DKIM-Signature`). If both hold, tell S1: the address is then taken from `To` only.
    8. How many of our addresses one email names. Two or more are refused: if Amazon writes to several at once, S1 decides.
    9. Zoho keeps the flags `\Flagged` and `\Answered` on an email from one connection to the next, and takes them off again when asked (an email that keeps both is deleted unread). If it does not take them, no message is read, and the failed jobs show in the console under Jobs.
16. **Fees and payouts (FEE-1, FEE-2, FEE-4).** With one real account and one closed settlement:
    1. The Finance and Accounting role covers both operations in the table above.
    2. Whether a fee's amount includes VAT, and whether Amazon gives the VAT as its own part. OmniBridge takes the known fee types as 20% VAT inside the amount (the smaller claim). Compare one month with Amazon's VAT invoice.
    3. The words used: transaction types, breakdown types and `FundTransferStatus`. An unknown one is shown and claims no VAT.
    4. Fees are negative and charges positive.
    5. A transaction keeps its `transactionId` when it goes from `DEFERRED` to released.
    6. A `Transfer` transaction is the payout itself, so OmniBridge leaves it out of the rows.
    7. `BeginningBalance` is in the payout and in none of its transactions.
    8. The line "not explained" is £0.00 for a paid payout.
    9. Codes and IDs hold no words (S5's V1, DP-5). List every distinct code: `SELECT DISTINCT code FROM app.channel_entries WHERE channel_account_id = '…'`. Each is one of Amazon's own words, never a name. Amazon's words may hold spaces; if on a real account none does, make its `Code` pattern as strict as eBay's (`packages/providers/amazon/src/finances.ts`). An ID with white space or an @ is refused: the notice "Fees or payouts set aside" says how many.
