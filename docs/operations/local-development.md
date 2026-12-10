# Local development runbook

Runs the verified-email Identity service from a clean local checkout without
depending on Cloudflare-hosted mutable resources (ticket #57, spec #8,
ADR-0008). Local persistence uses Wrangler/workerd local D1; no Dockerized
or standalone SQLite service is introduced. The same versioned `./drizzle`
migrations consumed by sandbox/production initialize local D1.

Ticket #247 binds `FILES` to the Wrangler-local `user-service-local-files`
bucket for local Worker tests and `wrangler dev`. This binding uses only local
R2 state; it never connects to or provisions a Cloudflare bucket. Photo uploads
are limited to 2 MiB JPEG/PNG/WebP and require the service-hosted session.

Canonical environments are **local / sandbox / production**. Never introduce
`staging` terminology into new configuration or documentation; the runtime
still accepts the legacy `staging` value as a sandbox context, but local
practice uses `local` only.

## 1. Configure local overrides and secrets

```bash
cp .env.example .env
```

`.env` lives at the repository root, is ignored by Git, and is loaded by
`npm run dev:local` (`wrangler dev --env-file .env`). Every `AUTH_*` name in
it is a local runtime variable. Remote sandbox and production commands read
only their complete files under `config/environments/`; they never read this
root file. Remote releases compile their non-secret profile through Wrangler's
bundle substitution instead of creating application `vars`. Sandbox/production
secrets are configured directly in Cloudflare and never belong in `.env`.

- Non-secret scenario toggles (for example `AUTH_REGISTRATION_ENABLED=false`)
  take effect on the next request; restart `wrangler dev` after editing.
- `BETTER_AUTH_SECRET` may stay empty locally (a documented dev-only value
  is used); sandbox/production fail closed without an explicit secret.
- The mail transport stays unset locally so the metadata-only development
  sink is used: no credentials, no network delivery. Real-delivery
  acceptance is owned by later tickets.

Invalid or incomplete effective configuration fails early with a redacted
configuration error (variable names and expected shapes only; values,
secrets, tokens and addresses are never echoed).

## 2. Persistent local-development path (ordinary restarts keep data)

Local D1 state persists under this worktree's `.wrangler/` across restarts.
From a fresh clone/worktree, apply the complete migrations and start the Worker:

```bash
npm run db:local:migrate
npm run dev:local
```

`db:local:migrate` applies the versioned migrations to local D1
(`wrangler d1 migrations apply DB --local`). It never takes `--remote` or
`--env`, so remote databases cannot be affected. Leave the Worker running
and iterate; local rows survive ordinary restarts until a reset is
requested.

This Identity cut uses separate `admin_*` and Reader tables. A local D1
created by the previous shared Admin/Reader implementation is incompatible and
must not be used with the new runtime. Start from an isolated fresh local D1
state for this worktree and bootstrap its first Administrator. Do not copy
credentials or rows from the old database. Any explicit disposal of an old,
disposable local database is a separate operator action; application startup
and migrations never reset it.

The local `FILES` binding is independent of root `.env`; photo bytes and the
D1 metadata/outbox stay local-only. `db:local:reset` clears D1 only; it does
not remove the separate local R2 simulation state.

## 3. Clean/reset path (reproducibility from an empty database)

`db:local:reset` deletes all persisted local D1 data for this Wrangler
worktree. It is an explicit manual action for a database already confirmed
disposable; it is not an upgrade step for the old shared Admin/Reader schema.
For the isolation cut, prefer a fresh worktree-specific D1 state and keep any
existing local data intact until its owner explicitly decides what to preserve
or discard.

```bash
npm run db:local:reset
npm run dev:local
```

`db:local:reset` (`scripts/reset-local-d1.ts`) deletes Wrangler's persisted
local D1 state and reapplies the versioned migrations to an empty database,
then the Worker starts against that fresh state. Only paths under the local
`.wrangler/` directory are removed; the script takes no remote flags. If a
previous `wrangler dev` is still running, stop that process first so the old
workerd does not keep serving on the same port.

## 4. Prove a clean boot through the real HTTP boundary

With the Worker running against fresh local D1:

```bash
curl -s http://localhost:8787/v1/health
# {"status":"ok", ...}

curl -s -i http://localhost:8787/v1/me
# HTTP/1.1 401 Unauthorized with an application/problem+json body whose
# machine code is "unauthenticated".
```

Both checks go through the real Worker HTTP boundary: health proves routing
and the composed application boot, while anonymous `/v1/me` proves the
unauthenticated identity boundary returns the stable RFC 9457 contract.
Authenticated and mail-delivery journeys are owned by the follow-up tickets
(#58 mail transports, #59 admin bootstrap, #60 full local acceptance).

To prove same-name local overrides work, set a single value in `.env` and
restart:

```bash
# in .env:
AUTH_REGISTRATION_ENABLED=false
```

```bash
curl -s -X POST http://localhost:8787/v1/auth/register \
  -H 'content-type: application/json' \
  -d '{"name":"Local Probe","email":"probe@example.com","password":"correct-horse-9"}'
# HTTP 403 with machine code "registration-disabled".
```

Remove the override (or restore `true`) and restart to return to the
profile defaults.

## 5. Real-delivery acceptance (SMTP or Resend)

The metadata-only sink above proves routing and contracts, not delivery.
Ticket #58 makes the local registration/verification and password-recovery
journeys runnable against a real transport through the running Worker. The
`AuthMailer` boundary, background-send behavior and redaction guarantees are
unchanged; only deployment configuration selects the concrete transport.

```bash
# in .env, either:
AUTH_MAIL_TRANSPORT=smtp
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=mailer@example.com
SMTP_PASSWORD=<local-only secret>
AUTH_MAIL_ALLOWLIST=<local test domain, e.g. @example.com>
# or:
AUTH_MAIL_TRANSPORT=resend
RESEND_API_KEY=<local-only secret>
AUTH_MAIL_ALLOWLIST=<local test domain, e.g. @example.com>
```

Non-production deliveries are allowlist-guarded for both transports, so the
allowlist must cover the local test address before anything is delivered.
The local default stays credential-free on the metadata-only development
sink; opt into real delivery only by setting the SMTP variables below in
the ignored root `.env`.

The current RCH sandbox acceptance uses Gmail submission through the same
provider-neutral SMTP variables (ticket #88). The equivalent optional local
real-mail setup selects the same transport with operator-owned credentials;
there is no Gmail-specific application branch:

```bash
# in .env, optional Gmail SMTP real-delivery acceptance only:
AUTH_MAIL_TRANSPORT=smtp
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=<local Gmail address>
SMTP_PASSWORD=<local-only Google App Password, never the normal password>
AUTH_MAIL_FROM="User Service <user@gmail.com>"
AUTH_MAIL_ALLOWLIST=<local Gmail address>
```

```bash
npm run dev:local
```

Then exercise the real journeys through the running Worker: register an
address the local transport may deliver to, open the verification action
received by email, sign in with the verified account, request password
recovery for the same address, open the reset action received by email, and
sign in with the new password. Automated tests never do this: they stay
credential-free on the in-memory transport, and the full scripted acceptance
(`npm run acceptance:local`, `docs/operations/local-acceptance.md`,
ticket #60) is the local release gate before sandbox promotion.

Password-reset mail targets the consumer action page configured by
`AUTH_RESET_PASSWORD_ACTION_URL`. Local development uses
`http://localhost:4321/usuario/restablecer`; the versioned sandbox and
production environment files point to their deployed RCH action page.

`AUTH_SOCIAL_PROVIDERS` is a non-secret comma-separated recognized-provider
display catalog. The application recognizes `google` and `facebook`; unknown
or duplicate values fail configuration validation. Catalog membership only
controls provider recognition/display in administrative projections. It does
not enable social authentication, provide a local social-login operation, or
make an associated account usable for login. All social associations are
currently projected as unavailable. The versioned sandbox and production
defaults may leave the catalog empty; recognized but unconfigured associations
use a generic safe display label. Projections never expose provider account
IDs, scopes, or tokens.

Verification mail follows the same pattern through
`AUTH_VERIFY_EMAIL_ACTION_URL`, using `http://localhost:4321/usuario/verificar`
locally and the deployed RCH verification page in sandbox and production.

SMTP notes:

- Host, port, implicit-TLS (`SMTP_SECURE=true`, typically 465) versus
  STARTTLS (`SMTP_SECURE=false`, typically 587), credentials and sender
  identity are plain configuration; there are no provider-specific branches.
- Port 25 and malformed host/port/mode values fail closed with a redacted
  configuration error.
- TLS certificate verification is always enforced and cannot be disabled
  through supported application configuration.

## 6. First Administrator invitation

Anonymous bootstrap has been removed, and remote issuance through Cloudflare
Access is retired. Remote creation of the first Administrator is the explicit
operator CLI `npm run admin:create-first -- --env sandbox --email
<operator-email>` (see the sandbox release runbook): it confirms environment,
destination and email, prompts for the deployment `SERVICE_KEY` secret and
the definitive password without echo, and creates the account directly — no
Access, invitation, SMTP or seeded password participates. The mailbox
confirmation is an administrative attestation by the account holder, not
mailbox verification, and it does not relax verification for any other
account. `npm run admin:invite-first` is local-only. Do not restore the old
bootstrap route as a rollback; rollback must preserve its durable guard.
It does require email/password authentication to remain enabled because the
operator-supplied bootstrap credential uses that mechanism.

The operation is first-admin-wins: repeats or conflicting identities fail
with explicit machine codes (`admin-already-bootstrapped`,
`admin-email-conflict`, exit code 2) instead of duplicating privileged
accounts. The script logs only method, path, status and stable codes —
never names, addresses, passwords, tokens or action URLs.

Administrator verification uses the service-owned
`/auth-actions/admin/verify-email` page and completes at
`POST /v1/admin/auth/verify-email`; it never uses the Reader verification
operation. The default local metadata-only mail sink does not deliver links.
Use an explicitly configured local mail transport when manual browser
verification is needed. Bootstrap output never prints an action URL or token.

For the approved local first-Administrator flow, use
`npm run admin:invite-first -- --env local --email <recipient> --persist-to
<isolated-state-directory>`. The isolated `--persist-to` path is mandatory;
the command refuses Wrangler's usual `.wrangler/` state. It obtains only the
local D1 binding through Wrangler `getPlatformProxy` with `remoteBindings:false`
and no environment files, calls the same initial-invitation operation used by
the local setup, and sends the ordinary invitation through the existing SMTP
protocol/template with Node's TCP/TLS connector. It adds no HTTP emission
route and no remote path. Certificate chain and hostname checks remain
enabled; there is no TLS-disable option.

### Single-command local setup (#373)

From the repository root, use the ignored local `.env` for local SMTP and
authentication settings. Keep shell tracing off; the command does not print or
edit `.env` and never stores its values in the setup state. Load it into the
operator process so the invitation command can use the existing SMTP transport:

```bash
nvm use
set +x
set -a
source .env
set +a
npm run admin:setup-local -- --email <explicit-recipient>
```

The command checks its required SMTP settings and recipient allowlist before
building Admin or creating state. It builds Admin, creates a fresh isolated D1
under `.local/admin-setup/<id>/d1`, applies local migrations, and invokes the
existing `admin:invite-first -- --env local` command. It then starts Wrangler
dev in the foreground at `http://127.0.0.1:8787` with that exact config and D1.
The invitation URL and Worker therefore share one origin. Keep the printed
`status.json` path and directory: the file records only whether invitation
delivery was confirmed and the port, not the recipient, secrets, or token.

If the process stops after delivery but before or during Wrangler startup, resume
without repeating the invitation:

```bash
npm run admin:setup-local -- --resume <printed-state-directory>
```

An ambiguous/failed invitation is deliberately not resumable: inspect delivery
before taking any manual action. Do not remove the state until Admin acceptance
and sign-in are complete. This command uses local D1 only; it has no reset,
remote selector, Cloudflare operation, or real-mail behavior in automated tests.

### Manual local SMTP acceptance

This is an operator-run flow, not a CI step. Configure a **private file outside
the repository** with local-only values for `BETTER_AUTH_SECRET`,
`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`,
`AUTH_MAIL_FROM`, `AUTH_MAIL_ALLOWLIST`, `AUTH_MAIL_TRANSPORT=smtp`, and
`ADMIN_EMAIL`. `LOCAL_ADMIN_BASE_URL` may select a different Wrangler dev port;
it accepts only an HTTP loopback origin and defaults to `http://localhost:8787`.
Keep shell tracing off; do not put secret values in
command arguments or logs. Do not use the shared root `.env`. The CLI reads its
settings only from the process environment; Wrangler is given the private file
explicitly with `--env-file`.

Build the Admin assets, choose a new empty state directory, and apply migrations
to that exact local D1. Do not reset an existing state automatically:

```bash
nvm use
npm run build:admin
PRIVATE_ENV_FILE="$HOME/.config/user-service/local-first-admin.env"
FIXTURE_DIR="$(mktemp -d)"
STATE="$FIXTURE_DIR/wrangler-state"

# Load local CLI inputs into this shell without printing them (shell tracing off).
set +x
set -a
source "$PRIVATE_ENV_FILE"
set +a

npx wrangler d1 migrations apply DB --local \
  --config config/local-first-admin.wrangler.jsonc \
  --persist-to "$STATE" --env-file "$PRIVATE_ENV_FILE"
npm run admin:invite-first -- --env local \
  --email "$ADMIN_EMAIL" --persist-to "$STATE"
```

The command must finish and dispose its proxy **before** starting Wrangler dev;
do not open the same persisted SQLite from both processes concurrently. Start
dev against the same config and `--persist-to` directory, then accept the
delivered invitation in the Admin UI and sign in:

```bash
npx wrangler dev --config config/local-first-admin.wrangler.jsonc \
  --local --persist-to "$STATE" --env-file "$PRIVATE_ENV_FILE"
```

Keep that temporary state for evidence until acceptance is complete. The
integration test uses its own generated SMTP/TLS fixture, isolated state and
ephemeral Worker port; it performs command → proxy disposal → Wrangler dev →
HTTP acceptance/login serially and never sends real mail. The manual operator
flow is the only place to use real SMTP. Do not point it at the usual
`.wrangler/` directory or a real recipient unless intentionally conducting the
human acceptance.

## 7. Confirm the gates before handing off

```bash
npm run check        # lint + formatting
npm run typecheck
npm test             # Workers-runtime suite (config, identity, contracts)
npm run test:harness # whole-Worker harness + Node suite
npm run openapi:check # generated OpenAPI artifact has no drift
```

Real external mail delivery is never part of these gates: automated tests
use isolated/in-memory mail, and the full real-transport acceptance lives in
ticket #60.
