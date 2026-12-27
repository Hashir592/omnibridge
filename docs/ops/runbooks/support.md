# Runbook: support answers

Short answers for the `support@` mailbox. Add a line when the same question comes in twice.

## Sign-in

- **"My account is locked" / "I keep getting locked out"** (USR-5): 10 wrong attempts lock the email for 15 minutes, and anyone who knows the email can cause it, so a repeated lock may be someone else guessing. The answer is to wait 15 minutes or reset the password by the emailed link; support cannot unlock it early. At most one lock email reaches the user per day (S5-20261117-03), so a missing second email is expected.

## A client leaves

Closing a workspace is final, and nothing is written to Amazon or eBay from that moment. So it takes two days (ADR-122):

1. **Suspend the workspace** in the platform console. Its people cannot sign in any more. Advertising rules stop, and budgets that a weekday rule had set go back to the usual ones within about an hour. Orders are still read, and stock numbers and tracking still go out, so nothing is oversold.
2. **The next day,** check that no budget is left behind. This shows IDs and amounts only; put the workspace's ID in place of the zeros. There must be no line:

   ```bash
   docker compose -p omnibridge -f infra/compose/compose.yaml exec -T db-main psql -U postgres -d omnibridge \
     -c "SELECT campaign_id, usual_pence, now_pence, left_alone FROM app.ads_rule_budgets WHERE workspace_id = '00000000-0000-0000-0000-000000000000'"
   ```

   A line that is still there is a budget Amazon did not take back, or that somebody changed there. It is tried once a day. If the client cannot wait, tell them which campaign it is, so that they set it in Amazon's console.
3. **Close (archive) the workspace** in the platform console. Its sign-ins at Amazon, eBay and the carriers, its rules and its buyers' details go at once, and the marketplace data on day 10. No recurring bill is made for it any more. Finance records stay for 6 years, as the law asks.
