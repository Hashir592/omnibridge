# eBay runbook (EBAY-1, EBAY-4, EBAY-6, FEE-1, FEE-4)

For the platform admin and the devops person. The account deletion endpoint is in `early-deploy.md`.

## The redirect name (EBAY-3)

eBay sends a seller back through a RuName, a name for our two addresses.

1. In eBay's developer portal, under User Tokens, make a RuName with the display title "OmniBridge", the privacy policy `https://omnibridge.co.uk/privacy`, the accept address `https://app.omnibridge.co.uk/connect/ebay/callback` and the decline address `https://app.omnibridge.co.uk/connect/ebay/declined`.
2. Put the RuName in the deploy settings as `EBAY_RUNAME`. It is public. Without it, eBay refuses the consent page, and web names the missing setting in its log at the start (`provider.setting_missing`).

## One eBay shop is one account (ADR-123)

After every sign-in the worker asks eBay which shop it was (`ebay.first_call`, one `getUser` call). Until eBay has answered, nothing else of the account is read, and its writes wait. The card in Connections says "Checking with eBay which shop this is". This usually takes under a minute. If a check is lost, a new one starts within 5 minutes.

A refused sign-in is deleted, and the card says why:

| It says | What to do |
|---|---|
| The shop is already here as another account | Use the account it names. If that one is disconnected, choose **Connect again** there |
| This eBay shop is already connected to OmniBridge | It is connected in another workspace. OmniBridge does not say which. The seller disconnects it there first, then signs in here |
| You signed in to a different eBay shop | Choose **Connect again** and sign in as this account's shop. Its data stays |

The log has one line for each refusal, `ebay.sign_in_refused`, with the reason and our own IDs. eBay's ID of the shop is never in a log. It is deleted with the account's data.

If a card says "Checking" for more than 10 minutes, open **Details**: the last error says if eBay did not answer. If there is none, look at API usage today on the card: the check waits for the next eBay day when the budget of `commerce.identity` is spent.

## The signing key (ADR-108 5)

eBay wants every call for a UK or EU seller's money signed. Without a signing key, OmniBridge reads no eBay fees or payouts, and the Finance tab says so.

There is one key per environment. The worker makes it at eBay and seals it. Nobody sees it, no answer or log holds it, and the database gives it to the worker only.

**Before go-live:**

1. Set `ebay.client_id` and `ebay.client_secret` in the console, under App secrets.
2. In the same list, on the row eBay signing key, choose **Make a new key**. It takes up to 2 minutes.
3. The row shows the date under Current. The next read, within 6 hours, fetches the fees and payouts of the last 90 days.

If it fails, the row says why:

| It says | Do this |
|---|---|
| Set the client ID and client secret first | Step 1 |
| eBay refused the client ID or client secret | Check both in eBay's developer portal |
| eBay refused to make a key | Check that the keyset is not disabled at eBay, and that it has the Key Management API |
| Today's eBay call limit is reached | Try again tomorrow |
| eBay did not answer | Try again |

**Every 3 years.** eBay ends a key after 3 years. The console's credential calendar shows the date, and platform admins are reminded 30, 15 and 7 days before (`platform.ebay_signing_key_ends`).

1. Choose **Make a new key**. It waits under Next.
2. Choose **Promote next**. The next read uses the new key, and the old one is deleted here. eBay lets the old key end by itself.

**If the key may have leaked,** do the same at once. eBay has no call that ends a key early: ask eBay's developer support to disable the old one.

## Fees and payouts (FEE-1, FEE-4)

The worker reads each account every 6 hours (`finance.read`), only reading. It keeps the amounts, the order number and eBay's own references. The buyer's name, memos and bank details never leave the reader.

A fee type OmniBridge does not know claims no VAT until an admin decides, under Fee types in the Finance tab. Every eBay type starts undecided, because eBay's documents do not say which fees carry UK VAT.

## Verify live (M22)

With one real account:

1. **The signature.** One signed `getTransactions` call works. OmniBridge signs the path without its query, as eBay's own SDK does.
2. **The scope.** An account connected before M17 has `sell.finances` in its consent.
3. **A sale's `amount`.** It is after fees, and `totalFeeAmount` is what was taken off. OmniBridge adds the two for the gross sale. Compare one sale with Seller Hub.
4. **VAT in the fees.** Whether each fee amount includes VAT, and which fees are reverse-charged. Compare one month with eBay's tax invoice, then decide each fee type.
5. **Refunds.** The amount and sign of a full and a partial refund, and whether the fees come back in the same transaction.
6. **Charity.** What a sale with a donation looks like.
7. **Many rows.** eBay pages through at most 5,000 rows of one question (`offset` plus `limit`). OmniBridge asks for shorter times above that.
8. **A payout adds up.** The line "not explained" is £0.00 for a paid payout.
9. **The key's end.** `expirationTime` is 3 years after the key was made.
10. **Codes and IDs hold no words (S5's V1, DP-5).** List every distinct code: `SELECT DISTINCT code FROM app.channel_entries WHERE channel_account_id = '…'`. Each is one of eBay's own words, never a name. An ID with white space or an @ is refused by the reader: the notice "Fees or payouts set aside" says how many. If there are any, look at the shape of the IDs in eBay's answer before the reader is changed.
11. **Which shop signed in (`getUser`).** The call works with our consent (`commerce.identity.readonly`), and `userId` is the same after the seller signs in again. Then see the refusals once: the same shop on a second account, and another shop on this one. Look at the names in the budget too: `getRateLimits` should report the API as `commerce` / `identity`.
