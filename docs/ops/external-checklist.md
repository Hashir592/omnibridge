# Outside items checklist

For Hashir, written by S1 on 9 Dec 2026. Corrected 20 Dec 2026: OmniBridge runs under a new Ltd, and Hashir does the Amazon steps. Everything OmniBridge needs from outside the code: accounts, approvals, documents and people. Some take weeks, so start them early. Tick each one and tell S1 when it is done.

**One rule for every item:** never paste a password, key, token or secret into a chat with any session, a ticket or the repo. Keys go to the devops person, who stores them on the server. S1 only needs to hear "done".

## A. Start now (these take the longest)

| # | Item | Why we need it | Where and how | Who | Tell S1 when |
|---|---|---|---|---|---|
| 1 | **The new Ltd** that runs OmniBridge (a new company, kept apart from the trading companies; the client has applied), then its legal name, company number and registered office | Every page footer, the legal pages, every Amazon and eBay application and the agreements must name it | Companies House; the client sends the details once it is registered | Client | It is registered and you have the details (send them to the devops person too) |
| 2 | **Mailboxes** on `omnibridge.co.uk`: 2 Zoho users with `support@`, `privacy@`, `developer@`, `security@`, `notifications@` | Amazon and eBay send everything to `developer@`; the site links to the others | zoho.eu (EU data centre), Mail Lite, 2 users. Before Amazon messages go live, add a third user, `amazon-msg@`, for OmniBridge only (ADR-111). Steps: `docs/ops/mailboxes.md` | You | All five addresses receive mail |
| 3 | **Public site live**, open with no password, at `omnibridge.co.uk`, with the eBay deletion endpoint at `app.omnibridge.co.uk` | Amazon and eBay only review a public site with the company details. The password preview does not count | The devops person, after 1 and 2. S1 then gives him a short addendum to his guide | Devops | It opens without a login |
| 4 | **eBay developer account** under the company in 1 | eBay is our first marketplace | developer.ebay.com: sign up as a business, create a production keyset. Activating it needs item 3. Then set the RuName (values in PRD EBAY-3) and apply for the **Growth Check** (raises our daily call limits; can take weeks) | You | Account exists; then keyset active; then Growth Check sent |
| 5 | **Amazon Solution Provider Portal**: developer profile with all roles in one submission | Amazon is our second marketplace; approval is the slowest item (often weeks) | The new Ltd's owner registers at sellercentral (Solution Provider Portal) and passes the ID check, then adds Hashir as an employee with Admin rights. Hashir passes his own ID check and submits the developer profile, these six roles in one go (adding one later makes every seller connect again): Product Listing, Inventory and Order Tracking, Direct-to-Consumer Shipping, Finance and Accounting, Buyer Solicitation, Selling Partner Insights, and the security questions. Needs items 1 and 3 | Client owner, then Hashir | Registered; then submitted; then approved |
| 6 | **Amazon Ads API** application | The Ads module (Release 3) | After item 5: a Login with Amazon security profile with the privacy URL `https://omnibridge.co.uk/privacy`, then the Ads API application as a tool provider. Say in it that each seller sees its own ad cost in its own profit report, and nobody else's (ADR-116) | Hashir | Submitted; then approved |
| 7 | **Hashir's ID documents** ready | Amazon's identity check in item 5 | Passport and proof of address, as Amazon asks | Hashir | Ready |
| 8 | **DPD API access** on the client's DPD account | Labels with DPD (Release 2) | S1 is researching DPD's official spec now. The client only has to ask DPD to switch on API access for their MyDPD account; DPD issues a username, password and account number | Client | API access is on |

## B. For the Release 1 deploy (aim: order by 10 to 15 Dec)

| # | Item | Why | Where and how | Who | Tell S1 when |
|---|---|---|---|---|---|
| 9 | **Production server**: netcup VPS 2000 G12.5, plus a **failover IPv4** | Runs the real app. The failover IP is the fixed address carriers allowlist | netcup.de, German data centre | You | Ordered; give the devops person access |
| 10 | **Staging server**: netcup VPS 1000 G12.5 | Test copy, synthetic data only | netcup.de | You | Ordered |
| 11 | **Backblaze B2**, region EU Central | Off-site encrypted backups | backblaze.com. Buckets and settings: `infra/backup/b2.md` | You, with devops | Account ready |
| 12 | **Scaleway Transactional Email** (EU) | Sends invites, password resets and alerts from `notifications@` | scaleway.com. Verify the domain with the DNS records it shows (`docs/ops/mailboxes.md`) | You, with devops | Domain verified |
| 13 | **UptimeRobot** (free) | Tells us if the site or app goes down | uptimerobot.com | Devops | Set up |
| 14 | **GoDaddy DNS** access for the devops person, or you add the records he sends | Every address above | GoDaddy account | You | Agreed |
| 15 | **Evri**: switch to a **credit account**, then send Evri the failover IP (item 9) to allowlist, and the redirect address to allowlist | Real labels | Client's Evri account manager; IT.integration@evri.com and evriclientdesk@evri.com (PRD EVRI-7). Also ask for Evri's test (SIT) address | Client, then you | Credit account on; IP and redirect allowlisted |
| 16 | **GitHub production approval** | You approve every production deploy with one click | Repo Settings, Environments: add `production` with required reviewer = you. Free, because the repo is public. The devops person can set it up with you | You | Set up |

## C. Before any real customer data (go-live)

The app runs on test data only until all of these are signed (PRD DP-9).

| # | Item | Where and how | Who |
|---|---|---|---|
| 17 | **Data processing agreements**: each company with the operator company; the operator with the dev team's company; Sidson and Kyyz with Jeez for fulfilment | A solicitor or a standard DPA template | Client and you |
| 18 | **UK International Data Transfer Agreement (IDTA)** and a transfer risk assessment, for access from Pakistan | ICO's IDTA template. Needs item 19 | Client and you |
| 19 | **Pakistan company registration** of the dev team | Needed to sign 17 and 18 | You |
| 20 | **netcup's data processing agreement** | Accept it in the netcup customer panel | You |
| 21 | **Confidentiality agreements** for every developer, including Amazon's Ads terms | Simple NDA | You |
| 22 | **ICO fee**: each company checks if it must pay | ico.org.uk self-assessment, a few minutes each | Client |
| 23 | **Legal review** of the privacy policy and terms, and the adviser's OK on the general transfer wording (ADR-092) | The client's adviser | Client |

## D. Release 2

| # | Item | Status |
|---|---|---|
| 24 | **Accountant's five answers** (A2X or Link My Books; one Xero organisation per company; the cost basis for profit and loss; the order date as the tax point for Amazon; each company's VAT quarter cycle) | Sent by Hashir on 9 Dec; waiting. They no longer hold up the build (ADR-112), but we need them before the first real VAT figures |
| 25 | **DPD** official spec | S1 researching (item 8 covers the account side) |

## Order in one line

1 and 2 → 3 → 4, 5, 6 at once; 9 to 16 in parallel; 17 to 23 before real data.
