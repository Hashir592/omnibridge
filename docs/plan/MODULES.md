# Modules: build order and requirement ownership

Owner: S1. Every ID in `requirements-index.md` has exactly one owning module here. Other modules may also touch an ID; for example, M18 must also respect HLT-3. The owner is the module whose S4 sign-off proves that ID.

Detailed tasks exist only for the next two modules (`docs/backlog.json`). Tasks for later modules are written two modules at a time.

## Build order and why

Replaced on 12 Nov 2026 after the architecture audit (ADR-054). Requirement ownership below is unchanged; only the order and the release cuts changed.

| # | Module | Release | Session | Starts after |
|---|---|---|---|---|
| 1 | M01 Platform foundations | 1 | S3 | done |
| 2 | M02 Identity, tenancy and audit (T-0205 moved to Release 3; on S3's list since ADR-120) | 1 | S3 | M01 |
| 3 | M06 Public site, legal pages and eBay deletion endpoint (**site first**, Hashir 14 Nov 2026: runs after the M02 halfway fixes and T-0208; the rest of M02 follows it) | 1 | S3 (+S2 design) | M02 halfway fixes |
| 4 | **Early public deploy** (devops person): the public site and endpoint on the shared VPS over HTTPS, then send the Amazon, Ads and eBay applications | 1 | devops | M06 |
| 5 | M04 PII vault and deletion (core), plus the backup and restore scripts from M01b | 1 | S3 | M06 |
| 6 | M05 core: notification centre and critical email alerts (console views come with the modules that feed them) | 1 | S3 | M04 |
| 7 | M07 Integration framework and provider mocks | 1 | S3 | M05 core |
| 8 | M08 Catalogue → M09 Inventory → M10 Orders and sales VAT → M11 Website connector → M12 Shipping desk, Evri and tracking | 1 | S3 | in order |
| 9 | First approved marketplace, core only (M15 eBay or M18 Amazon, whichever is approved first): connect, listings, orders, stock, tracking | 1 | S3 | M12 |
| 10 | **Release 1 hardening + production deploy** (M22, devops with S3): restore drill, S5 check of the Release 1 surface, observability | 1 | S3 + devops + S5 | step 9 |
| 11 | Second marketplace, M13 DPD, M16 Finance I, M17 Finance II | 2 | S3 | Release 1 live |
| 12 | M19 Ads, M20 Profit/forecasting/Home, customer service and health screens, M14 Reminders and Notes, the deferred items (P-013), then M21 full hardening | 3 | S3 | Release 2 |
| ∥ | M03 Design system and screens | 1 | S2 | parallel |

**Client changes (12 Nov 2026, ADR-055):** designs in `docs/plan/client-changes-20261112.md`. Release 1 gains the SKU column and same-buyer groups (M10), Ship together (M12) and manual allocation (M09); Release 3 gains the Home quick view and order profit card (M20), and Amazon feedback on health, the recovery estimate and Amazon buyer messages (M18 customer service part). Hashir can move CS-6 earlier once Amazon is approved.

**Why this order:**

1. **Value early.** Release 1 is what the business runs on every day: one stock number, one order list, labels and tracking (PRD §1.1 goals 1 and 2). It goes to production before finance and growth features.
2. **Public face early.** Amazon and eBay review an application only against a live site, and approvals take weeks. The public site, legal pages and the eBay endpoint ship right after M02, so the approvals run while the rest is built.
3. **Everything else stays local-first.** Features are built and tested on local Docker with mocks (ADR-029). A provider `sandbox` mode is allowed on a staging server only, once one exists.
4. **Checkpoints (ADR-077, from M07):** no halfway reviews. S4 reviews per milestone (below) while the next module starts; each critical task is reviewed on its own right after it merges. S5 audits once per release, plus the critical checks below. APPROVED is needed before any production deploy.

## Fast lane (ADR-077): critical tasks and review milestones

**Critical tasks** (the only ones with Hashir's "go" and an extra S4 review of their own PR). A wrong result here costs money, tax, buyer data or a seller account and is hard to undo:

| Module | Critical part | Why | S5 check too |
|---|---|---|---|
| M07 | Outbound pipeline, kill and maintenance switches, Amazon and eBay governors, concurrency caps | A wrong write or a blown limit hits live seller accounts and the app keysets | no |
| M09 | Stock engine: one stock number, allocation, oversell guard, channel pushes | Overselling damages account health | no |
| M10 | Order ingest (vault-first PII write) and sales VAT (snapshots, pennies, refund cap, cutover) | Money, tax and buyer data | yes |
| M12 | Label purchase and label files | Each label costs money; label files are PII | yes |
| M17 | VAT quarters, P&L and accountant exports | Tax filings | no |
| M18 | Amazon auth, LWA rotation, restricted data and AMZ-13 deletion | Seller account and buyer data | yes |
| M19 | Ads rule engine writes | Spends money automatically | no |
| M22 | Deploy | Production and secrets | yes |

Everything else is high, normal or light. M21 is itself the final review.

**S4 review milestones:** Release 1: M07 + M08, M09 + M10, M11 + M12, then the first marketplace core. Release 2: M18, M13 + M16, M17. Before the first tag: customer service and health (T-1802, T-1502, T-0327, T-0328) with T-2203 (ADR-108), then Amazon messages (T-1803, T-0329) with T-1806 and T-1807 (ADR-111, ADR-113). Release 3 (ADR-116): T-1702 with T-1703 and T-1808; then M14, M20, T-0902, T-1704, T-0330 and T-0331; then T-1903 alone; then M19 with T-0332 and T-0333 (ADR-118, ADR-119); then T-1705, T-1904, T-0205, T-2101 and T-0336 (ADR-120); then T-2103 and T-2104 (ADR-121); then T-2105 and T-2106 (ADR-122); then T-2107 (ADR-123). S1 reviews S6's pull requests (ADR-117). M21 is the final review.
**S5 audits:** Release 1 before its deploy, Release 2 (with T-1901's sign-in and deletion), then the M21 pen test and final audit.

## Modules

### M01 Platform foundations (local)

- **Purpose:** walking skeleton, contract pipeline, envelope crypto and secrets, job queue, files, scanning and email, basic logger. Runs fully on local Docker.
- **Owns:** NFR-1, NFR-2, NFR-3, NFR-4, NFR-5, NFR-6, NFR-7, OPS-7, OPS-8, OPS-9, OPS-10, OPS-11, SEC-2, SEC-4, SEC-5, SEC-6, SEC-16, MAIL-2
- **Depends on:** none.
- **External gate:** none. A GitHub repo is needed only to run the CI workflow; `scripts/verify.sh` runs locally.
- **Before the gate:** n/a.

### M02 Identity, tenancy and audit

- **Purpose:**
  - workspaces and companies
  - users with MFA
  - sessions
  - invites
  - Admin/Child roles with tab and company ticks
  - audit log
  - tenant isolation harness
- **Owns:** TEN-1, TEN-2, TEN-3, TEN-4, TEN-5, TEN-6, TEN-7, TEN-8, TEN-9, TEN-10, USR-1, USR-2, USR-3, USR-4, USR-5, USR-6, USR-7, USR-8, USR-9, PERM-1, PERM-2, PERM-3, PERM-4, PERM-5, PERM-6, PERM-7, AUD-1, AUD-2, AUD-3, AUD-4, SEC-1, SEC-3, AT-1, AT-2, AT-3
- **Depends on:** M01.
- **External gate:** none. The exit criteria include the S5 audit of T-0203.
- **Before the gate:** n/a. Email goes to Mailpit.

### M01b Ops stack (local)

- **Purpose** (all running in local Docker, no server):
  - full observability stack within the 500 MB budget, with the OPS-4 alert rules (alerts go to Mailpit locally)
  - backup and restore scripts. restic writes to a local repository that stands in for B2; the B2 settings (buckets, hide-only keys, lifecycle) are written as config, ready for M22.
  - restore drill script, with tombstone re-apply hook used by M04
  - the shared `edge` project config (Caddy + Coraza WAF + the single clamd), run locally
- **Owns:** OPS-4, SEC-11, CAP-10
- **Depends on:** M02.
- **External gate:** none.
- **Before the gate:** n/a.

### M06 Public site, legal and eBay deletion endpoint

- **Purpose:**
  - Astro public site with every PRD §10.2 page
  - privacy policy and terms drafts
  - Operator footer from platform settings
  - terms acceptance on first login
  - mailboxes
  - minimal compliant eBay account-deletion endpoint: challenge hash, signature check, 200 within 3 s, receipt with no identifiers. M04 wires in real deletion.
- **Owns:** WWW-1, WWW-2, WWW-3, WWW-4, WWW-5, WWW-6, WWW-7, MAIL-1, DP-1, DP-2, DP-3, EBAY-2
- **Depends on:** M01b, M02.
- **External gate:** none for building. Everything is tested on localhost.
  - Going live (HTTPS, eBay subscription, applications) happens in M22, or earlier only if Hashir asks for the early mini-deploy.
  - The signature check needs eBay's public-key API, which becomes a verify-live step once the keyset is active.
  - Operator legal details are placeholders until the client supplies them.
- **Before the gate:** challenge and signature handling are tested against the eBay mock with official sample payloads.

### M04 PII vault and deletion service

- **Purpose:**
  - pii-vault service with capability tokens
  - db-pii with field encryption and blind indexes
  - masking
  - access log
  - deletion service handling every DEL-1 trigger
  - tombstones in three places
  - erasure requests and subject access exports
  - completing the eBay deletion handler
  - canary records
  - user deletion also hard-deletes that user's rows in `app.terms_acceptances` (ADR-058b)
- **Owns:** DP-4, DP-5, DP-6, DP-7, DP-8, DEL-1, DEL-2, DEL-3, DEL-4, DEL-5, AT-8, AT-9, AT-10
- **Depends on:** M02, M01b (restore drill), M06 (endpoint).
- **External gate:** none.
- **Before the gate:** n/a.

### M05 Notifications, platform console and security alerts

- **Purpose:**
  - notification centre with deduplication and auto-resolve
  - email templates
  - per-type email preferences
  - platform console: workspaces, feature flags, jobs and dead-letter queue, usage, credential calendar
  - security alerts: unusual logins, mass exports, mass PII views, canary access
  - daily health digest
  - SEC-12 login alerts read `auth.login_failed` and `auth.locked` (ADR-061)
  - demoting a platform admin re-checks `platform_admin` per request or revokes their sessions (ADR-061)
- **Owns:** NTF-1, NTF-2, NTF-3, NTF-4, NTF-5, PLAT-1, PLAT-2, PLAT-3, PLAT-4, SEC-12, OPS-6, MAIL-3
- **Depends on:** M04.
- **External gate:** none.
- **Before the gate:** n/a.

### M07 Integration framework and provider mocks

- **Purpose:**
  - adapter interfaces
  - versioned response parsers
  - sync cursors
  - origin tags
  - Connections page
  - kill switch, maintenance switch and bulk confirmation
  - carrier and website concurrency caps
  - usage dashboard
  - `provider-mocks` with scenario switches
  - egress allowlist
  - lint rule separating the governors
- **Owns:** INT-1, INT-2, INT-3, INT-4, INT-5, INT-6, INT-7, INT-8, RL-3, RL-4, RL-5, SAFE-1, SAFE-2, SAFE-3
- **Depends on:** M05.
- **External gate:** none.
- **Before the gate:** everything is built against mocks.

### M08 Catalogue

- **Purpose:**
  - Master SKUs
  - VAT types and rate table
  - single-SKU bundles
  - COGS history and CSV import
  - listing discovery and mapping, with the unmapped queue
  - the money type
- **Owns:** CAT-1, CAT-2, CAT-3, CAT-4, CAT-5, CAT-6, FIN-1, AT-5
- **Depends on:** M07.
- **External gate:** none.
- **Before the gate:** listing discovery runs against mocks.

### M09 Inventory and stock engine

- **Purpose:**
  - on hand, reserved and available
  - movements and change log
  - safety buffers
  - push queueing
  - oversold flags
  - nightly reconciliation
  - sync-failed state
- **Owns:** INV-1, INV-2, INV-3, INV-4, INV-5, INV-6, INV-7, INV-8, INV-9, INV-10, AT-4, AT-27
- **Depends on:** M08.
- **External gate:** none.
- **Before the gate:** pushes go to mocks.

### M10 Orders and sales VAT

- **Purpose:**
  - unified order list and filters
  - normalised statuses
  - two-tier storage through the vault
  - masked lists and order detail
  - returns and refunds view
  - no-PII CSV export
  - VAT engine (test-first)
- **Owns:** ORD-1, ORD-2, ORD-3, ORD-4, ORD-5, ORD-6, ORD-7, ORD-8, ORD-9, VAT-1, VAT-2, VAT-3, VAT-4, VAT-5, VAT-6, VAT-7, AT-6, AT-15, AT-16, AT-26
- **Depends on:** M09, M04.
- **External gate:** none.
- **Before the gate:** orders come from mock channels and the website mock.

### M11 Website connector (JeezMart)

- **Purpose:**
  - signed inbound and outbound contract
  - idempotency
  - asynchronous processing
  - retries up to 24 h, then the dead-letter queue
  - nightly reconciliation
  - published OpenAPI for the JeezMart developer
  - module toggle `website_connector` (ADR-059): off by default, routes 404 when off, route-walker test with it off
- **Owns:** WEB-1, WEB-2, WEB-3, WEB-4, WEB-5, WEB-6, OPS-12, AT-14
- **Depends on:** M10.
- **External gate:** the JeezMart side is built by the dev team in the JeezMart codebase.
- **Before the gate:** a website mock that implements both directions.

### M12 Shipping desk, Evri and tracking loop

- **Purpose:**
  - `ShippingProvider`
  - Evri adapter: address re-flow, INVALID parcel handling, labels, reprint, void reconcile
  - shipping rules
  - batch labels and merged print files
  - packing slips
  - label cost table
  - partial dispatch
  - tracking push loop with the 4-hour alert
- **Owns:** SHIP-1, SHIP-2, SHIP-3, SHIP-4, EVRI-1, EVRI-2, EVRI-3, EVRI-4, EVRI-5, EVRI-6, EVRI-7, SHP-1, SHP-2, SHP-3, SHP-4, SHP-5, SHP-6, SHP-7, SHP-8, SHP-9, TRK-1, TRK-2, TRK-3, AT-12, AT-13
- **Depends on:** M11.
- **External gate:** Evri credit account live and the failover IP allowlisted (a verify-live task).
- **Before the gate:** an Evri mock built from myHermes spec v1.4.

### M13 DPD

- **Purpose:** DPD adapter covering session login, network codes, shipments and label formats, with DPD UK and DPD Local as variants.
- **Owns:** DPD-1, DPD-2, DPD-3, DPD-4, DPD-5
- **Depends on:** M12.
- **External gate:** the official DPD spec and account from the DPD account manager (verify-live).
- **Before the gate:** a DPD mock built from third-party evidence, marked [Third-party source].
- **Carried in (S5, 22 Dec 2026):** an unreadable 200 from `createShipment` is an unknown outcome, never "refused", as Evri's is; DPD's 400 answer (`packages/providers/dpd/src/index.ts`) is read through `readJson`.

### M14 Reminders and Notes

- **Purpose:**
  - reminders with recurrence, assignee and snooze
  - notes, private or shared
  - a warning check for PII-like text
- **Owns:** TOOL-1, TOOL-2, TOOL-3
- **Depends on:** M05.
- **Cut (ADR-114):** one task, T-1401. The screens exist on mock data (S2); S3 wires them.
- **External gate:** none.
- **Before the gate:** n/a.

### M15 eBay

- **Purpose:**
  - OAuth connect
  - listings and mapping
  - orders
  - stock push with revision guard
  - tracking
  - messages inbox
  - seller feedback
  - health screen
  - finances
  - daily call governor
  - restriction guards
- **Owns:** EBAY-1, EBAY-3, EBAY-4, EBAY-5, EBAY-6, EBAY-7, EBAY-8, EBAY-9, EBAY-10, EBAY-11, RL-2, CS-1, CS-2, CS-3, HLT-2, HLT-3, HLT-4, HLT-5, AT-7
- **Depends on:** M12, M10.
- **External gate:** none for building (mocks). Live checks wait for M22: deletion endpoint subscribed, keyset activated, Growth Check applied for.
- **Before the gate:** an eBay mock built from the official OpenAPI contracts and the Trading XSD. Cap and revision scenarios are simulated.

### M16 Finance I

- **Purpose:**
  - expenses with VAT inc/exc
  - suppliers
  - attachments
  - CSV and paste import with preview checks
  - recurring templates
  - employees and payroll records
  - finance audit
- **Carried in (ADR-097):** acceptance: no machine learning or AI on eBay data, and no eBay figures compared side by side with another channel's (EBAY-11), on the routes and the screens.
- **Owns:** EXP-1, EXP-2, EXP-3, EXP-4, EXP-5, EXP-6, EXP-7, REC-1, REC-2, REC-3, IMP-1, IMP-2, IMP-3, IMP-4, PAY-1, PAY-2, PAY-3, PAY-4, PAY-5, PAY-6, USR-10, FIN-3, FIN-4, AT-19, AT-20
- **Depends on:** M05, M08 (money type).
- **External gate:** none.
- **Before the gate:** n/a.

### M17 Finance II

- **Purpose:**
  - fees and fee VAT mapping
  - reverse charge
  - payouts
  - intercompany transfers with PDF records
  - VAT periods, locking and settlement
  - P&L
  - six exports and Xero journals
  - drill-down
  - marketplace VAT setting
- **Carried in (ADR-097):** acceptance: no machine learning or AI on eBay data, and no eBay figures compared side by side with another channel's (EBAY-11), on the routes and the screens.
- **Carried in (ADR-108):** eBay's finances reads (EBAY-6), with the signing key as ADR-108 (5) says and S5's check on it; fee and payout tables go on PRD 7.3's list of what a deletion keeps.
- **Owns:** FEE-1, FEE-2, FEE-3, FEE-4, ICT-1, ICT-2, ICT-3, ICT-4, ICT-5, VQ-1, VQ-2, VQ-3, VQ-4, PL-1, PL-2, PL-3, PL-4, XP-1, XP-2, XP-3, FIN-2, FIN-5, AT-17, AT-18, AT-21
- **Depends on:** M16, M10.
- **External gate:** none for building (ADR-112). The accountant's answers (§13.3) change settings only.
- **Cut (ADR-112, ADR-115):** T-1701 sources (fees, payouts, transfers), T-1702 figures (periods, settlement, P&L, exports; critical), T-1703 (S1's rulings on PS-052), T-1705 (six points of the money check, the reverse recharge draft; high, ADR-120).
- **Before the gate:** fee data comes from mocks.

### M18 Amazon SP-API

- **Purpose:**
  - OAuth connect with state rules
  - listings and mapping
  - orders
  - stock
  - shipment confirmation
  - finances and fees
  - health screen
  - returns report
  - feedback
  - review requests
  - keepalive
  - revocation handling and deletion on day 10 (P-013)
  - reactive governor
- **Owns:** AMZ-1, AMZ-2, AMZ-3, AMZ-4, AMZ-5, AMZ-6, AMZ-7, AMZ-8, AMZ-9, AMZ-10, AMZ-11, AMZ-12, AMZ-13, AMZ-14, RL-1, HLT-1, HLT-6, HLT-7, CS-4, CS-5, CS-6, AT-11, AT-22, AT-28
- **Cut (ADR-104):** T-1801 core now, in Release 2; health, feedback, returns, review requests and buyer messages later, in Release 3; finance reads with M17.
- **Fixes (ADR-105, ADR-108, ADR-114):** T-1804 and T-1805 (critical) before the first tag; T-1808 (S4's four Minors) before eBay goes live. The M18 milestone review covers T-1801, T-1804, T-0324 and T-0326.
- **Depends on:** M15 (the core no longer waits for M17).
- **External gate:** none for building (mocks). Live checks wait for M22: developer profile and roles approved (architecture review).
- **Before the gate:** an Amazon mock built from the official selling-partner-api-models. Each [Verify in testing] item becomes a verify-live task.
- **Carried in:** F-M10-end-23 (ADR-082): FBA lines move no own stock, with tests for ingest, back-fill and returns, before any Amazon order is read.

### M19 Amazon Ads

- **Purpose:**
  - OAuth connect and profile choice
  - warehouse with backfill and the provisional window
  - campaign manager and edits
  - rules engine with dry run
  - negative keyword finder
  - ad spend per SKU
  - CSV fallback
- **Cut (ADR-116):** T-1901 connect, reports, warehouse and ad spend in profit (high); T-1902 edits, campaign wizard, negative keywords and CSV upload (high); T-1903 the rules engine (critical: Hashir's go, S4 on its PR alone). One contract PR for all three first, for S2's T-0333.
- **Added (ADR-120):** T-1904, the list of unfinished new campaigns and the 72-hour step for backups (normal).
- **Ad spend counts once (ADR-116 (11)):** from the reports where OmniBridge holds them; the payout's advertising charges and a marked expense are then left out.
- **Owns:** ADS-1, ADS-2, ADS-3, ADS-4, ADS-5, ADS-6, AD-1, AD-2, AD-3, AD-4, AD-5, AD-6
- **Depends on:** M18.
- **External gate:** none for building (mocks). Live checks wait for M22: the Ads app approved. If it is refused, ship ADS-5 only.
- **Before the gate:** an Ads mock built from the official Ads API specs.

### M20 Profit, forecasting and Home

- **Purpose:**
  - Sales & Profit dashboard
  - forecasting and low-stock list
  - Home tiles
- **Owns:** PRF-1, PRF-2, PRF-3, PRF-4, PRF-5, PRF-6, FC-1, FC-2, FC-3, HOME-1, HOME-2, HOME-3
- **Cut (ADR-115):** T-2001 profit, T-2002 forecasting and Home. The screens exist on mock data (S2); S3 wires them.
- **Depends on:** M17, M18. Built before M19: ad spend says "not connected" until M19 fills it (ADR-115).
- **External gate:** none.
- **Before the gate:** n/a.

### M22 Deploy: staging and production (first VPS work)

- **Purpose:**
  - buy and set up the servers: production netcup VPS 2000 G12.5 + failover IPv4, staging VPS 1000 G12.5
  - host bootstrap and hardening (WireGuard, SSH key + TOTP, nftables, auditd, AIDE, fail2ban, auto-updates)
  - shared `edge` project live with TLS and WAF; failover-IP egress for carriers and websites
  - CI deploys: staging automatically, production on Hashir's approval, restarted in place (FA-20)
  - backups switched from the local restic repository to B2 EU Central (hide-only keys, off-server prune)
  - before the first tag: T-2201 and T-0323 passed by S4 with M16 (done, ADR-103); T-1804, T-0326, T-2203, T-1805, T-1505, T-1806 and T-1807 merged; S4's M18, customer service and health, and Amazon messages milestones APPROVED; S5 clear on T-2203 (done), T-1502 (after T-1505) and T-1803's mail intake (after T-1807); the tag is cut at the commit S4 names, whose merged work is all reviewed (ADR-105, ADR-107, ADR-108, ADR-111). All of this holds at `05138ef` (S4, 25 Dec 2026). The tag is cut on the day the servers are ready, at the newest commit S4 has named; it holds T-1808 and T-1704 before eBay goes live (ADR-116)
  - host timer for the 15-minute tombstone-journal restic run, before go-live (ADR-068)
  - restore, before real data (ADR-083): the order re-read after a restore; the drill migrates the restored copies first (tested with a copy one migration behind) and tests an address corrected, and an order stored, after the backup; deleted-buyer journal files of their own, trimmed after 181 days; deleted-buyer key rotation; the drill fails when a deletion entry has no key; master-key rotation re-wraps `vault.vault_keys` (ADR-084)
  - S5's Release 1 checks (ADR-098 4): the edge body limit, no trusted_proxies on the edge Caddy, the console reached over the VPN only, one forged X-Forwarded-For test on the server
  - every same-buyer match key from before T-1002 re-indexed, and a check that none is left, before real data (ADR-081)
  - production `PLATFORM_IP_ALLOWLIST` is the VPN range only; `TRUSTED_PROXIES` is the edge's pinned address; the shared edge sets no Caddy `trusted_proxies` (ADR-076)
  - public site live on HTTPS (AT-23); eBay deletion endpoint subscribed; Amazon, Ads and eBay applications sent
  - verify-live tasks for every provider, run as each approval arrives (PRD §13.4); for eBay also the four checks at the end of `docs/reviews/M15-T1502-end-report.md`; for Amazon and eBay money reads, list every distinct code and look at the shape of the IDs, because a name in one would stay after a deletion (S5 V1, ADR-116); for Ads, first on Amazon's test account
  - a higher eBay seller-standards limit asked for with the Growth Check, before about 40 eBay accounts are connected (ADR-108)
  - network diagram and asset inventory
- **Owns:** OPS-1, OPS-2, OPS-3, SEC-7, SEC-8, SEC-9, SEC-10, SEC-13, CAP-9, AT-23
- **Depends on:** M20 (all features built and APPROVED locally), M01b.
- **External gate (Hashir):**
  - both netcup servers + failover IPv4
  - DNS records at GoDaddy
  - Backblaze B2 account (EU Central), Scaleway TEM account, UptimeRobot free account (P-011)
  - Zoho Mail Lite mailboxes, if not already set up for M06
- **Before the gate:** every script and config was already run in local Docker (M01b). Host scripts are tested in a local Debian 13 container first.

### M21 Hardening and go-live

- **Purpose:**
  - load test and first restore drill, on the production box before real data
  - pen test
  - runbooks
  - written policies
  - incident plan, with both Amazon contacts, and the runbook for Amazon's 72-hour deletion of Ads data, backups included (ADR-116)
  - the load test measures By SKU over a full year and Home against CAP-7; if they fail, a stored daily total per SKU (ADR-116). It also measures Sales & Profit's summary, companies and accounts over a year of 100,000 orders: under 2 seconds (S4 measured 2.1 to 3.6 on Hashir's PC)
  - the platform-audit read route, with refused operator commands (PLAT-2, ADR-111)
  - an admin can clear the text of one feedback by hand, on eBay and on Amazon, for a buyer who points at it (DEL-4, ADR-111)
  - a "new address" action for Amazon messages, if a client asks (ADR-113)
  - people controls
  - DP-9 gate
  - go-live checklist (§13.5)
- **Cut (ADR-120):** T-2101, what needs no server: the platform-audit route, clearing one feedback text, the load test's scripts and data (high, S3); T-2102, everything else, after M22 (S1 cuts it further).
- **Added (ADR-121):** T-2103, the worker keeps up and the stock movements list is fast (high, S3, before the servers); T-2104, the server gaps from the check of every requirement (high, S3). Their screens: T-0337 to T-0339 (S6) and T-0340 (S2).
- **Added (ADR-122):** T-2105, the delivery service of an order, suspended workspaces and small points (high, S3); T-2106, a seller who leaves and comes back is counted once (high, S3, a pull request of its own). Screens: T-0341 (S6).
- **Added (ADR-123):** T-2107, one eBay shop is one account, and a UI change runs the full browser tests (high, S3, before the first deploy). Screens: T-0342 (S6).
- **After go-live (ADR-121):** SHP-8 for Amazon; the 6-year clean-up of order, VAT and transfer records.
- **Before `public_signup` is switched on for the first time (ADR-122):** T-0206, the request limit at the edge for `/api/auth`, and S5 clear on both. The flag stays off at go-live.
- **Owns:** SEC-14, SEC-15, SEC-17, SEC-18, OPS-5, DP-9, DP-10, DP-11, CAP-1, CAP-2, CAP-3, CAP-4, CAP-5, CAP-6, CAP-7, CAP-8, AT-24, AT-25
- **Depends on:** M22.
- **External gate (to real data):** every DP-9 agreement signed and the pen test passed.
- **Before the gate:** synthetic data only.

### M03 Design system and app shell (parallel, S2)

- **Purpose:**
  - design tokens and theme
  - shadcn/ui component set
  - app shell: top bar with company switcher, navigation by tabs
  - dense table, filter, form and chart patterns
  - auth screens
  - reference screenshots used by e2e tests
  - WCAG 2.1 AA
  - UK formats
- **Owns:** NFR-8, NFR-9
- **Depends on:** T-0102.
- **External gate:** the client chooses from mock-ups (NFR-8).
- **Before the gate:** S2 works from the contract with mock data.

Unmapped IDs: none
