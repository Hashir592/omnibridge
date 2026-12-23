# Platform operators runbook (PLAT-1, T-2203)

An **operator** is a person who may open the platform console: they create workspaces, add companies, invite each client's first admin and see the health of the system. An operator belongs to no workspace and sees no client's orders, customers or finance.

A new database has no users at all, so the first operator is made with a command on the server. The same command gives an operator a new link and takes the console away from one who leaves. No page or API can do any of this.

## Who runs it

The devops person, signed in to the server, from the OmniBridge folder. Do it together with the operator, on a call:

- the link works for **30 minutes**, and works once
- whoever opens the link sets the password, so give it only to that person, in a direct message or read out; never in a ticket, a group chat or an email to several people

The link is shown on your screen and is stored nowhere: not in the database, not in a log. If it is lost, make a new one. Clear the terminal when you are done.

## Before the first time: the VPN address

The console opens only from the addresses in `PLATFORM_IP_ALLOWLIST`. Empty means **nobody**, and that is the default in production.

1. Find the address the server sees when the operator is on the VPN. For a WireGuard VPN on the server this is the VPN's own range, for example `10.8.0.0/24`.
2. Set it for `web`, with several values separated by commas: `PLATFORM_IP_ALLOWLIST=10.8.0.0/24`.
3. Restart `web` so that it reads the new value.

Never put a Docker gateway address or `0.0.0.0/0` there: that would open the console to everyone.

## Add an operator

```bash
docker compose -f infra/compose/compose.yaml --profile ops run --rm operator add --email person@example.com --name "First Last"
```

It prints a link. The operator then does this, on the VPN:

1. Opens the link and chooses a password.
2. Signs in with their email and that password.
3. Sets up **two-step sign-in**: scans the code with an authenticator app and types the 6 digits. This cannot be skipped.
4. Saves the ten recovery codes in a password manager. Each works once if the phone is lost.
5. Accepts the terms, then picks **Platform console**.

The command refuses an email that already has an ordinary sign-in in a workspace. Use another address for the operator, so that the two stay apart. Every refusal is kept in the table `app.platform_operator_refusals`, with the command, the reason and the time, never the email.

Have at least **two** operators, so that one can still work when the other cannot.

## Give an operator a new link

The first link ran out, or the operator forgot the password:

```bash
docker compose -f infra/compose/compose.yaml --profile ops run --rm operator new-link --email person@example.com
```

Older links stop working. Their two-step sign-in stays as it is.

The phone is lost and so are the recovery codes. First make sure that it is really them, by voice or in person:

```bash
docker compose -f infra/compose/compose.yaml --profile ops run --rm operator new-link --email person@example.com --reset-two-step
```

This also clears the old password and signs them out everywhere. They choose a password they have not used before and set up two-step sign-in again.

## When an operator leaves

The same day:

1. Take the console away. It also signs them out everywhere and stops any open link:

   ```bash
   docker compose -f infra/compose/compose.yaml --profile ops run --rm operator remove --email person@example.com
   ```

2. Remove their VPN access.
3. If they had access to the server, remove that too, and rotate `ob_owner_password` and the other secrets they could read (`docs/ops/secrets-register.md`).
4. Check that another operator can still open the console.

If they come back, use `add` again: they start from a new password and a new two-step sign-in.

## What it says when it refuses

| Message | What to do |
|---|---|
| "this email already has an ordinary sign-in" | Use another address for the operator. |
| "this person is an operator already" | Use `new-link`. |
| "no operator has this email" | Check the spelling. |
| It prints how to use it | A word is missing or wrong. Nothing was changed. |

The operator sees "The console is not open to this account here": they are not on the VPN, or `PLATFORM_IP_ALLOWLIST` does not have its address.

## What is recorded

Every add, new link and removal writes a row in the platform's audit log with the time and the operator it is about, never the link. Who typed the command is not known to the database: the server's own sign-in log shows who was on it.
