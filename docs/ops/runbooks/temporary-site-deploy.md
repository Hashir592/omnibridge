# Temporary site preview: guide for the devops person

Written by S1 (the project's lead architect) for Hashir's devops person, 1 Dec 2026. Read all of it before you touch the server. If something here is unclear or does not match what you see, stop and ask Hashir. Do not guess.

## 1. What this job is, in one paragraph

You put the **public marketing website** of OmniBridge on the existing shared server, behind its Coolify proxy, as a **temporary, password-protected preview** for the client. Nothing else of OmniBridge runs there: no app, no database, no customer data. Around the end of December the whole product moves to its own production servers, the real public site goes live there, and this preview is switched off. **We will not continue from this server.** What you deploy is a frozen snapshot of one commit: work merged to the repo afterwards does **not** appear on the preview, and that is intended.

## 2. Your role, and what you must not do

You deploy. You do not build features.

You **may**:
- set up the container, its network, the proxy route and DNS, as below
- make a **small deploy-only change** if the deploy truly needs one, and only in `infra/docker/site.Dockerfile`, `infra/docker/site-sws.toml` or this guide

You **must not**:
- change anything in `apps/`, `packages/`, `mocks/`, `scripts/`, `.github/`, `infra/early-deploy/` or the other `docs/` files. Those belong to the build sessions. If a page's text or look needs changing, tell Hashir: the design session changes it and Hashir gives you a new commit.
- push to `main`, force-push or merge. A deploy-only change goes on a branch `deploy/<short-name>`, in a pull request to `main`, with a plain description. Hashir merges it once CI is green.
- put any password, token, key, `.env` file or the basic-auth line in the repo, a pull request, a chat, a ticket or a log
- restart the Coolify proxy, run any `docker ... prune`, or change anything that belongs to JeezMart or the other app on the server

The repository is **public** (`https://github.com/Hashir592/omnibridge`): you can clone it without access, and anyone can read whatever you commit.

## 3. The project, in short

OmniBridge is a back office for UK sellers on Amazon, eBay and their own website: stock, orders, shipping labels, profit and VAT. It is a monorepo:

| Path | What it is | Your concern? |
|---|---|---|
| `apps/site` | The public website (Astro, static HTML) | **Yes**, it is what you deploy |
| `infra/docker/site.Dockerfile` | Builds the site into a small static-web-server image | **Yes** |
| `infra/docker/site-sws.toml` | The web server's settings and security headers | Yes |
| `infra/early-deploy/` | A Caddy-based kit for a dedicated server | **No**, not used on a Coolify server |
| `apps/web`, `apps/worker`, `apps/pii-vault`, `apps/ui` | The product itself | No. Not deployed now. |
| `packages/`, `mocks/`, other `docs/` | Shared code, test servers, plans | No |

The build sessions (S2 design, S3 build, S4 and S5 review) work through modules. Their progress does not affect you: you deploy only the commit Hashir names.

## 4. What goes on the preview

These pages, at `https://preview.omnibridge.co.uk` (S1's recommendation: a subdomain keeps the main domain free for the real launch). If Hashir names another hostname, use his.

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

Every request needs the basic-auth login, and the proxy tells search engines not to index it.

**Not on this preview:** the eBay account deletion endpoint (it must be public and comes with the real launch), the app, any customer or buyer data.

## 5. What you need first

| Item | From |
|---|---|
| **The commit to deploy.** Hashir gives it after his own final review of the pages. Do not deploy before you have it. | Hashir |
| Confirmation that this server may host a third project | Hashir (whose server it is) |
| The DNS record `preview` added at GoDaddy, or access to add it | Hashir |
| The basic-auth username and password. Hashir sends them to the client himself. | Hashir |
| The operator company's legal name, company number and registered office, if the client has sent them. The page footers show them. Without them the footer shows `[OPERATOR_...]` placeholders, which is acceptable **only** on this password-protected preview. | Hashir |

## 6. Build the image on your Mac, not on the server

Building needs the whole monorepo's packages and about 2 GB of memory. Do not do that on a server that runs live apps. Build on your Mac for the server's architecture (check it first with `uname -m` on the server: `x86_64` means `linux/amd64`):

```bash
git clone https://github.com/Hashir592/omnibridge.git
cd omnibridge
git checkout <commit from Hashir>
docker buildx build --platform linux/amd64 -f infra/docker/site.Dockerfile \
  --build-arg OB_SITE_OPERATOR_LEGAL_NAME='<from Hashir, or leave out>' \
  --build-arg OB_SITE_OPERATOR_COMPANY_NUMBER='<from Hashir, or leave out>' \
  --build-arg OB_SITE_OPERATOR_REGISTERED_ADDRESS='<from Hashir, or leave out>' \
  -t omnibridge-site:<commit> --load .
docker save omnibridge-site:<commit> | gzip | ssh <server> 'gunzip | docker load'
```

Do not set `OB_SITE_PRODUCTION=1` for the preview: with it, the build refuses to finish while any operator detail is missing. The image is static-web-server (not nginx) on port 8080, with a health path at `/health`.

## 7. Run it on its own network

```bash
docker network create omnibridge_preview
docker run -d --name omnibridge-site --network omnibridge_preview --restart unless-stopped \
  --read-only --tmpfs /tmp:size=16m --cap-drop ALL --security-opt no-new-privileges:true \
  --memory 24m --cpus 0.1 --pids-limit 32 \
  -e SERVER_THREADS_MULTIPLIER=1 -e SERVER_MAX_BLOCKING_THREADS=4 \
  omnibridge-site:<commit>
docker network connect omnibridge_preview coolify-proxy
```

- The two `SERVER_*` settings keep static-web-server to a few threads, inside the 32-process limit on a many-core server. Check the names with `docker run --rm omnibridge-site:<commit> --help` if the container does not start.
- The site never joins Coolify's shared network, so it cannot reach JeezMart or the other app.
- Connecting the proxy to the new network needs no proxy restart.
- If the proxy is not `coolify-proxy` (Traefik), stop and tell Hashir before going on.

## 8. The proxy route, with basic auth

Make the password hash on your machine (never commit it):

```bash
htpasswd -nbB <user> '<password>'
```

Put one file in Coolify's dynamic configuration folder (usually `/data/coolify/proxy/dynamic/`), for example `omnibridge-preview.yaml`. **Copy the entry point and certificate resolver names from a working file in that folder**; the names below are the usual Coolify ones, not guaranteed:

```yaml
http:
  routers:
    omnibridge-preview:
      rule: Host(`preview.omnibridge.co.uk`)
      entryPoints: [https]
      service: omnibridge-preview
      middlewares: [omnibridge-preview-auth, omnibridge-preview-headers]
      tls:
        certResolver: letsencrypt
    omnibridge-preview-http:
      rule: Host(`preview.omnibridge.co.uk`)
      entryPoints: [http]
      service: omnibridge-preview
      middlewares: [omnibridge-preview-https]
  services:
    omnibridge-preview:
      loadBalancer:
        servers:
          - url: http://omnibridge-site:8080
  middlewares:
    omnibridge-preview-https:
      redirectScheme:
        scheme: https
    omnibridge-preview-auth:
      basicAuth:
        users:
          - '<the htpasswd line>'
    omnibridge-preview-headers:
      headers:
        stsSeconds: 31536000
        customResponseHeaders:
          X-Robots-Tag: noindex, nofollow
```

Traefik picks the file up on its own. A mistake in it breaks only this route.

## 9. DNS at GoDaddy

Before adding the record, check the domain for an existing `AAAA`, wildcard (`*`) or `CAA` record; any of them can stop the certificate. Then add only:

| Type | Name | Value |
|---|---|---|
| A | `preview` | the server's IPv4 |

Do not touch the other records, mail included (MX, SPF, DKIM, DMARC).

## 10. Check it

- `https://preview.omnibridge.co.uk` asks for the login, and the padlock is valid.
- After the login, every page in section 4 opens.
- `http://` redirects to `https://`.
- `curl -sI -u <user>:<password> https://preview.omnibridge.co.uk/` shows `content-security-policy`, `strict-transport-security` and `x-robots-tag: noindex, nofollow`.
- JeezMart and the other app still answer as before.
- `docker stats omnibridge-site --no-stream` shows memory well under 24 MB.

## 11. Updates, rollback and switching off

- **No automatic updates.** Rebuild only when Hashir gives a new commit: repeat sections 6 and 7 with the new tag (`docker rm -f omnibridge-site`, then `docker run ...`).
- **Rollback:** run the previous tag the same way.
- **Switch off:** delete `omnibridge-preview.yaml`, then `docker rm -f omnibridge-site`, `docker network disconnect omnibridge_preview coolify-proxy`, `docker network rm omnibridge_preview`, `docker image rm omnibridge-site:<tag>`, and remove the `preview` DNS record.

## 12. Later (not your job unless asked)

When the product goes live on its own production servers (module M22, planned for late December), the real public site and the eBay endpoint are deployed there by the proper pipeline, at `omnibridge.co.uk` and `app.omnibridge.co.uk`. This preview is then switched off as in section 11. Nothing from this server is copied over.

## 13. When you finish, tell Hashir

- the commit deployed, the date and the hostname
- the output of the checks in section 10 (no passwords)
- any deploy-only change you made, with its pull request link
- the server's free memory and disk after the deploy
- anything in this guide that was wrong or unclear, so S1 can fix it
