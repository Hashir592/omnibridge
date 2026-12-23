# How releases and deploys work

For Hashir and the devops person. Written by S1 on 9 Dec 2026. The design is in ARCHITECTURE "Deploy (OPS-3)"; this page says it in plain words. The detailed step-by-step deploy task is written when the servers exist (module M22).

## The three places the app runs

| Where | What runs there | Data |
|---|---|---|
| Your laptop (local Docker) | Everything, for building and testing | Synthetic only, with mock Amazon, eBay, Evri and DPD |
| **Staging** server (netcup VPS 1000) | A full copy of the app, updated automatically | Synthetic only, always |
| **Production** server (netcup VPS 2000, shared with JeezMart) | The real app | Synthetic until every agreement is signed (checklist part C), then real |

The temporary password preview stays where it is, frozen, and is switched off at go-live.

## What a release is

A release is one **tagged version** of the code on `main`, for example `release-1.0.0`. The first tag is not cut yet. It is cut from `main` once the Amazon fixes (T-1804), the console set-up screens (T-0326), the first-operator command (T-2203), the deletion record (T-1805), S5's fixes (T-1505, T-1807) and the Amazon feedback fix (T-1806) are merged, S4 has approved everything that is on `main`, S5's checks are clear and the servers are ready (ADR-105, ADR-107, ADR-108).
- The build sessions keep merging new work to `main` every day. Nothing reaches production by accident: only a tag you approve is deployed.
- New modules that are not finished stay switched off by their module toggle, so a later release can carry half-built Release 2 code safely.

## How one deploy happens

1. A tag is pushed. GitHub Actions builds the images, runs the full quality gate and the scans, and stores the images.
2. Staging updates itself to that tag. It is checked there.
3. **You click Approve** in GitHub (the production environment). Nothing goes to production without that click.
4. The server, reached only over the private VPN, runs the database migrations first. They are always safe for the old version still running.
5. The app restarts on the new version. Users wait a few seconds. If the new version is not healthy, the old one is started again. (Running two versions side by side, with no wait at all, can be added later; it is not worth its extra parts at the start.)
6. If something is wrong: deploy the previous tag the same way. The database stays compatible, so going back is safe.

## Backups and safety

- Main database: every 6 hours. Buyer-data database: daily, kept only 3 days, so deleted buyer data is gone everywhere within 30 days.
- Deletion journal: every 15 minutes. All copies are encrypted before they leave the server, in Backblaze (EU).
- A restore drill and a load test run on production before any real data goes in.

## Release 1 go-live, in order

1. Public site live with no password, plus the eBay deletion endpoint (checklist items 1 to 3). This unlocks the eBay and Amazon applications.
2. Servers ordered, then hardened: VPN, firewall, SSH keys with a second factor, intrusion checks (checklist part B).
3. Staging and production deployed from the Release 1 tag, with synthetic data. The devops person runs one command on the server to make the first operator (the person who may open the platform console); that person sets a password, turns on two-step sign-in and signs in over the VPN. Then the client's workspace, companies and first admin are set up from the platform console.
4. Checks on the server: S5's edge checks, the restore drill, the load test, and live checks against real eBay and Evri test accounts as each approval arrives.
5. The agreements in checklist part C are signed.
6. Real accounts connected: the website, eBay, then Evri. Stock writes stay held until the first clean stock check, so nothing is pushed wrong on day one.

## Later releases

- **Release 2** (finance, DPD, Amazon) and **Release 3** (ads, profit, forecasting, the rest) go out the same way: a new tag, staging, your approval, production.
- S5 audits each release before its deploy; S4 has already reviewed each module.
