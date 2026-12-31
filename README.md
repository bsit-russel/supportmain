# SupportMain

by [Byte Size IT](https://byte-size.co.za)

A self-hostable helpdesk: tickets, email-to-ticket, an agent workspace, a kanban board, recurring tasks with checklists, SLA timers, timekeeping for billing, a customer portal and a knowledge base. Built for one organisation first, with a data model ready for multi-tenant use. Released under the MIT licence.

See the [changelog](CHANGELOG.md) for what each release added.

## Personal data (POPIA and similar laws)

Super admins can export or delete a customer contact's data from the customer's page (Personal data), and export a staff member's data from Admin, People. Deleting a contact does not remove the original emails from the support mailbox, text your own team wrote about them (the screen lists where), or copies in older backups.

## Layout

| Folder   | What it is                                          |
| -------- | --------------------------------------------------- |
| `api`    | NestJS API                                          |
| `web`    | React app (Vite) for agents and admins              |
| `kb`     | Knowledge base site (placeholder, built in Phase 4) |
| `shared` | Types shared by the other packages                  |
| `docs`   | Setup guides for Microsoft 365 and Google Workspace |

## Installing on a server

On a fresh Ubuntu or Debian server, download `scripts/install.sh` from this repository and run it with `bash install.sh`. It checks and offers to install what it needs (git, openssl, curl, Docker with Compose), asks for your three web addresses and time zone, generates all secrets into a private `.env` (and records them in a private `.env.install.log` so an admin can find them again), downloads and starts everything, and ends by printing the link to the browser setup wizard. Run `bash /opt/supportmain/scripts/install.sh --update` later to update. The script contacts only the repository (git) and, if you allow it, your package manager; it sends nothing else anywhere. Everything is served over https only.

## Getting started

Requires Node.js 22 and pnpm 9.

```bash
pnpm install
cp .env.example .env   # then edit the values; the API reads them from the environment
pnpm check             # lint, format check, type-check and tests
pnpm --filter @supportmain/shared build
set -a; . ./.env; set +a             # load .env into this shell
pnpm --filter @supportmain/api db:migrate   # needs PostgreSQL at DATABASE_ADMIN_URL
pnpm --filter @supportmain/api dev   # API on http://localhost:3000/health
pnpm --filter @supportmain/web dev   # web app on http://localhost:5173
```

Tests that need a database are skipped without `TEST_DATABASE_URL`. Run `scripts/test-db.sh` for a throwaway PostgreSQL, then `TEST_DATABASE_URL=postgres://test:test@127.0.0.1:5433/postgres pnpm check`.

All configuration comes from environment variables; never commit `.env`.

## Running with Docker Compose

With a `.env` copied from `.env.example`, set real passwords, the three addresses `DESK_HOST`, `PORTAL_HOST` and `KB_HOST`, and `MFA_ENCRYPTION_KEY` (`openssl rand -base64 32`). Empty the `MS_TENANT_ID`, `MS_CLIENT_ID` and `MS_CLIENT_SECRET` placeholders unless you have real values. Then:

```bash
docker compose up -d --build   # start everything, including database migrations
docker compose logs -f api     # follow one service's log
docker compose down            # stop (data is kept in Docker volumes)
```

On a new install the desk shows a first-run setup screen that asks for a one-time code, printed in the API's log: `docker compose logs api | grep "setup code"`.

`CADDY_TLS_MODE=internal` (the default) uses Caddy's own certificates, so browsers warn about them and browser alerts need Caddy's root certificate installed (`docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt .`). Set `CADDY_TLS_MODE=acme` for Let's Encrypt certificates once DNS points at the server and ports 80 and 443 are open.

If someone loses their authenticator and recovery codes, reset their MFA with `docker compose exec api node dist/auth/reset-mfa.js person@example.com`.

## Backups and restoring

Settings, Admin, Backups (super admins) sets the backup password, the nightly time, how many copies are kept and an optional second copy on a Windows share or a folder under `/mnt`. One copy always goes to `backups/`. Without the backup password a backup can't be opened. A saved backup can also be downloaded from the same screen; it stays encrypted. Restore from the screen, or on the server:

```bash
bash scripts/restore.sh                      # lists the backups
bash scripts/restore.sh backups/<file>.smbk  # restores one
```

To move servers, install on the new one, copy the `.smbk` file across and restore it. After a restore, check who has access, pair desktop apps again, and copy over any settings that exist only in `.env`.

## Privacy of the setup wizard

The setup wizard (Admin, Setup) is for the admins who configure the platform. The Microsoft Entra, Exchange and Google Cloud steps are only written instructions and commands that you run yourself in Microsoft's and Google's own tools; nothing in them sends data to anyone. What you type into the wizard stays on your own server:

- The Microsoft 365 app details, the Google Workspace app details and mailbox sign-in, the DNS token and an uploaded certificate key are stored in your own database, encrypted, and are never sent back to the browser. The object ID typed to fill in the PowerShell commands is not saved at all.
- Nothing is sent to the SupportMain authors or any analytics or telemetry service. Only these buttons make outgoing connections, and only when you press them or switch the feature on: "Test the app details" asks your own Microsoft tenant for a token with the app's credentials, "Test the sign-in" and "Connect" talk to Google (Connect sends your browser to Google's own sign-in page, where you sign in as the support mailbox; SupportMain only receives a one-time code and then a token for that mailbox), email to ticket talks to Microsoft 365 or Google Workspace, whichever you chose, for the support mailbox, "Check DNS" asks your server's DNS resolver about your three addresses, and the Let's Encrypt and Cloudflare certificate options let the web server contact those services to get certificates for your addresses.
- The wizard changes the web server only through a private socket that no other container can reach.

## Privacy of the updater

Settings, Admin, Updates (super admins only) checks for new versions. The one outgoing connection is
to GitHub (`api.github.com` and `raw.githubusercontent.com`), once a day and when a super admin
presses Check now: it asks for the newest release number of the repository named in `UPDATE_REPO`
and reads its `CHANGELOG.md`. The request carries nothing about your installation (no address, no
version, no data). Set `UPDATE_CHECK=false` in `.env` to switch it off completely. Update now makes
`git` download the release from the same repository, only when a super admin confirms it.

## Licence

Copyright (c) 2026 Byte Size IT (Pty) Ltd. Released under the [MIT licence](LICENSE).

SupportMain is made by [Byte Size IT](https://byte-size.co.za). If you use or build on it, we'd appreciate you keeping the "by Byte Size IT" credit in the interface.
