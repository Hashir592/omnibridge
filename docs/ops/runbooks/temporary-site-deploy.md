# Temporary public site: guide for the devops person

Written by S1 (the project's lead architect) for Hashir's devops person, 1 Dec 2026. Read all of it before you touch a server. If something here is unclear or does not match what you see, stop and ask Hashir. Do not guess.

## 1. What this job is, in one paragraph

You put the **public marketing website** of OmniBridge live on a server, over HTTPS, as a **temporary** deployment. The client wants to show it now. Nothing else of OmniBridge runs on that server: no app, no database, no customer data. Later (around the end of December), the whole product moves to its own production servers, and this temporary deployment is switched off. **We will not continue from this server.** It is a snapshot: what you deploy is frozen. Code merged to the repo after your deploy does **not** appear on the live site, and that is intended.

## 2. Your role, and what you must not do

You deploy. You do not build features.

You **may**:
- set up the server, Docker, the firewall and DNS
- run the deploy commands in this guide
- make a **small deploy-only change** if the deploy truly needs one, and only in these places: `infra/early-deploy/`, `infra/docker/site.Dockerfile`, `infra/docker/site-sws.toml`, and this guide or `docs/ops/runbooks/early-deploy.md`

You **must not**:
- change anything in `apps/`, `packages/`, `mocks/`, `scripts/`, `.github/` or the other `docs/` files (requirements, architecture, decisions, backlog, state). Those belong to the build sessions. If you think one of them is wrong, tell Hashir.
- push to `main`, force-push, or merge anything yourself. A deploy-only change goes on a branch named `deploy/<short-name>`, in a pull request to `main`, with a plain description. Hashir merges it once CI is green.
- put any secret, password, token, key or `.env` file in the repo, a pull request, a chat, a ticket or a log. `infra/early-deploy/.env` and `infra/early-deploy/.secrets/` are git-ignored on purpose: they live only on the server.
- install or run anything else from this repo on the server (the app, the worker, the databases, the vault).
- touch other apps if the server is shared (see step 4).

The repository is **public**. Assume anyone can read whatever you commit.

## 3. The project, in short (so you know what you are looking at)

OmniBridge is a back office for UK sellers on Amazon, eBay and their own website: stock, orders, shipping labels, profit and VAT. It is a monorepo:

| Path | What it is | Your concern? |
|---|---|---|
| `apps/site` | The public website (Astro, static HTML) | **Yes**, it is what you deploy |
| `infra/early-deploy/` | The ready-made deploy kit: Docker Compose, Caddy (HTTPS), smoke checks, a local dry run | **Yes** |
| `infra/docker/site.Dockerfile` | Builds the site into a small static web server image | Yes |
| `docs/ops/runbooks/early-deploy.md` | The detailed runbook this guide builds on | Yes, read it |
| `apps/web`, `apps/worker`, `apps/pii-vault`, `apps/ui` | The product itself | No. Not deployed now. |
| `packages/`, `mocks/`, `docs/` (other files) | Shared code, test servers, plans | No |

The build is done by two "sessions" (S3 builds, S4 and S5 review) working through modules. They are currently at module M12 of the plan. The website you deploy does not depend on that work, so their progress does not affect you.

## 4. What goes live

**Phase A (now):** the public site at `https://omnibridge.co.uk`, with `www` redirecting to it. The pages:

| Page | Path |
|---|---|
| Home | `/` |
| Features | `/features` |
| Security | `/security` |
| For Amazon sellers | `/amazon` |
| For eBay sellers | `/ebay` |
| Privacy policy | `/privacy` |
| Terms | `/terms` |
| Cookies | `/cookies` |
| Contact | `/contact` |

**Phase B (later, only when Hashir says):** the eBay account deletion endpoint at `https://app.omnibridge.co.uk/webhooks/ebay/account-deletion`. eBay needs it live before it activates our developer keys. It needs eBay values that do not exist yet. Until Phase B, the `app.` domain serves nothing.

**Never on this server:** the OmniBridge app, its databases, any customer or buyer data.

## 5. When to start, and what you need first

You can start as soon as you have these. The build sessions do not need to finish anything for you.

| Item | From | Blocks |
|---|---|---|
| A Linux server with SSH access, and its public IPv4 (and IPv6 if any) | Hashir | everything |
| Access to the DNS for `omnibridge.co.uk` at GoDaddy, or Hashir adds the records you give him | Hashir | HTTPS |
| **The operator company's legal name, company number and registered office address** | Hashir (from the client) | the site build: it **refuses to build** without them, because every page footer and the legal pages name the company. This is a legal requirement and Amazon and eBay check it |
| The commit to deploy: **`d4624ff`** (main on 1 Dec 2026), unless Hashir gives you a newer one | this guide / Hashir | |
| Phase B only: the eBay verification token, client ID and client secret | Hashir, when the eBay developer account exists | Phase B |

The privacy, terms and cookie texts are still waiting for the client's legal review. If they change, Hashir gives you a new commit and you redeploy (section 9).

## 6. Before the server: a dry run on your own machine

You need Docker and Git Bash (or any Linux/macOS shell). From the repo root:

```bash
git clone https://github.com/Hashir592/omnibridge.git
cd omnibridge
git checkout d4624ff
bash infra/early-deploy/dry-run.sh
```

It builds everything with synthetic values, starts it on `https://localhost:9444`, runs the smoke checks and stops. It must end with `smoke: all checks passed`. If it does not, stop and send Hashir the output (it contains no secrets).

## 7. Phase A: deploy the site

**7.1 Server basics.** A current Ubuntu LTS (or Debian), unattended security upgrades on, SSH by key only (password and root login off). Docker Engine with the Compose plugin from Docker's own apt repository. A non-root deploy user in the `docker` group. The build needs about 2 GB of free memory; on a smaller server, add swap for the build.

**7.2 Firewall.** Allow inbound 22 (from your addresses if you can), 80 and 443. Deny everything else.

**7.3 Shared server?** If another app on the server already uses ports 80 and 443, **do not start this Caddy**. Add the site's routes from `infra/early-deploy/Caddyfile` to the existing web server instead, point them at the site container, and tell Hashir what you did.

**7.4 DNS at GoDaddy.** Only these records. Do not touch the mail records (MX, SPF, DKIM, DMARC).

| Type | Name | Value |
|---|---|---|
| A | `@` | the server's IPv4 |
| A | `www` | the server's IPv4 |
| AAAA | `@`, `www` | the server's IPv6, only if it has one |

Leave `app` without a record until Phase B. Wait until `dig +short omnibridge.co.uk` shows the server before 7.7.

**7.5 Get the code (as the deploy user):**

```bash
git clone https://github.com/Hashir592/omnibridge.git ~/omnibridge
cd ~/omnibridge
git checkout d4624ff
```

**7.6 Settings, on the server only.** Create `infra/early-deploy/.env` (git-ignored):

```ini
OB_SITE_OPERATOR_LEGAL_NAME=<legal name, from Hashir>
OB_SITE_OPERATOR_COMPANY_NUMBER=<company number, from Hashir>
OB_SITE_OPERATOR_REGISTERED_ADDRESS=<registered office, from Hashir>
ACME_EMAIL=developer@omnibridge.co.uk
APP_VERSION=d4624ff
```

The Compose file also expects the three eBay secret files, even though Phase A does not start the eBay service. Create them with a harmless placeholder (these are not secrets):

```bash
mkdir -p infra/early-deploy/.secrets && chmod 700 infra/early-deploy/.secrets
for f in ebay_verification_token ebay_client_id ebay_client_secret; do
  printf 'not-used-until-phase-b' > "infra/early-deploy/.secrets/$f"
done
chmod 644 infra/early-deploy/.secrets/*
chmod 600 infra/early-deploy/.env
```

**7.7 Start the site and Caddy only:**

```bash
docker compose -f infra/early-deploy/compose.yaml --env-file infra/early-deploy/.env \
  up -d --build --no-deps --wait site caddy
```

Caddy fetches the certificates from Let's Encrypt on the first HTTPS request. Because `app.` has no DNS record yet, Caddy logs that it cannot get a certificate for that name. That is expected in Phase A and harmless.

**7.8 Check it.**

```bash
EBAY_VERIFICATION_TOKEN_FILE=infra/early-deploy/.secrets/ebay_verification_token \
  bash infra/early-deploy/smoke.sh
```

In Phase A every check must pass **except the two eBay checks** ("eBay challenge" and "unsigned eBay notice"), which fail because the endpoint is not running. Then open `https://omnibridge.co.uk` in a browser:
- every page in section 4 opens, with a valid padlock
- the footer shows the real company name, number and address, never `[OPERATOR_...]`
- `https://www.omnibridge.co.uk/privacy` lands on `https://omnibridge.co.uk/privacy`

## 8. Phase B: the eBay endpoint (only when Hashir says)

1. Hashir gives you the eBay verification token, client ID and client secret. Write each into its file in `infra/early-deploy/.secrets/` on the server, replacing the placeholders (never anywhere else).
2. Add the `A` record for `app` (and `AAAA` if the server has IPv6).
3. Start the whole stack: the same command as 7.7 but without `--no-deps site caddy`.
4. Run `smoke.sh` again: now **every** check must pass.
5. Subscribe the endpoint in the eBay developer portal, as in step 8 of `docs/ops/runbooks/early-deploy.md`.

## 9. Updates, rollback and switching off

- **No automatic updates.** Nothing is redeployed when the repo changes. Redeploy only when Hashir asks, with the commit he names: `git fetch && git checkout <commit>`, then the 7.7 command (or the Phase B one), then `smoke.sh`.
- **Rollback:** check out the previous commit and run the same command.
- **Switch off:** `docker compose -f infra/early-deploy/compose.yaml down`. Keep the `caddy_data` volume while the site is still meant to be live; it holds the certificates.

## 10. The move to the real servers (later, not your job unless asked)

When the product goes live on its own production servers (module M22, planned for late December), the public site and the eBay endpoint are deployed there by the proper pipeline. Then:
- the DNS records are pointed at the new server
- the eBay endpoint URL stays the same, so eBay needs no change
- this temporary stack is switched off and the server is cleaned of it (`down -v`, delete `~/omnibridge`, `.env` and `.secrets`)

Nothing from this server is copied over.

## 11. When you finish, tell Hashir

- the commit deployed and the date
- the server's IP and which phase is live
- the smoke output (it holds no secrets)
- any deploy-only change you made, with its pull request link
- anything in this guide that was wrong or unclear, so S1 can fix it
