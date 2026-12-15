# Sandbox release runbook

## Sandbox release (local operator action)

Remote configuration is kept in `config/environments/.env.sandbox` and
`config/environments/.env.production`. Each file is complete, versioned and
contains no runtime secret. Deploy materializes the selected non-secret
application profile as Wrangler `define` data in the Worker bundle; it does
not upload plaintext application `vars`. The ignored root `.env` is local-only;
release commands never read it. Wrangler authentication and encrypted runtime
secrets remain operator-managed outside the repository.

Private Account Photo storage is opt-in per deployment through the non-secret
`FILES_BUCKET` entry in the selected environment file. It is intentionally
blank by default, so existing sandbox/production releases do not require or
create an R2 bucket. To enable photo operations, a P1 operator must create and
isolate the target R2 bucket separately, then set its exact bucket name in
`FILES_BUCKET`; the release materializer adds `FILES` and its cleanup Cron only
when that name is present. Deploy does not provision R2. With the entry blank,
the Worker remains backward-compatible and authenticated photo operations
return a service-unavailable Problem Details response.

## Provision sandbox

1. Set the sandbox `CLOUDFLARE_ACCOUNT_ID` in `.env.sandbox`. The selected
   environment file is authoritative for the Worker, account, D1 names and all
   non-secret deployment values; the ignored root `.env` is not consulted.
2. Run `npm run provision -- --env sandbox --plan`.
3. Run `npm run provision -- --env sandbox --apply`.
4. Review the staged `D1_ID` diff in `.env.sandbox` and commit it.
5. Before the first remote rollout, build and dry-run the exact materialized
   candidate without uploading it:

   ```text
   nvm use
    npm run deploy -- --env sandbox --dry-run
   ```

   This uses the existing deploy dry-run. It runs the real preflight and
   read-only deployment plan without migrations, upload, deployment or smoke;
   it validates target selection and `keep_vars: false`, but not remote
   encrypted-secret presence or inheritance.

6. Run `npm run deploy -- --env sandbox` and confirm the first deployment.
7. Configure the runtime secrets in the Cloudflare Dashboard. Release tooling
   never lists, validates, uploads, prints or instructs CLI mutation of secrets.
   A same-name Dashboard binding for compiled application configuration is
   ignored by the Worker and produces a redacted warning; it cannot override
   the selected Git profile.
8. Run `npm run smoke:readiness` to verify public health and anonymous Identity.
   During the temporary Identity-unavailable window, only `/v1/health` is
   expected to pass. Record the resulting Worker version after Dashboard
   secret changes.
9. After readiness passes, perform the privileged manual acceptance with:
   `npm run smoke:sandbox`. This explicitly covers registration, login and
   email verification through the allowlisted QA mailbox. Supply its QA-only
   values (`SMOKE_SANDBOX_EMAIL`, `SMOKE_PASSWORD` and, when completing the
   mailbox transition, `SMOKE_VERIFICATION_TOKEN`) only for this manual smoke;
   they remain outside `deploy` and `promote`, and are never committed or
   placed in a release environment file.

## First Administrator creation and rollback

The anonymous `POST /v1/admin/auth/bootstrap` route and its alias are retired,
and the former Cloudflare Access-authorized remote invitation emission is
retired with it. Remote creation of the first Administrator is an explicit
operator action taken after deployment, never part of `deploy`, `promote`, or
smoke:

1. Configure `SERVICE_KEY` as an encrypted runtime secret of the selected
   target Worker in the Cloudflare Dashboard, independently per environment.
   It is never recorded in `config/environments/`, the repository, command
   arguments or files, and must never reuse `BETTER_AUTH_SECRET`. Release
   tooling never lists, validates, uploads or prints it. Without the secret
   (or without the profile's canonical `FIRST_ADMINISTRATOR_DESTINATION`),
   the Worker fails closed.
2. Run the operator CLI for the account holder's own address:

   ```text
   nvm use
   npm run admin:create-first -- --env sandbox --email <operator-email>
   ```

   The CLI derives the exact destination from the versioned profile, uses
   HTTPS without following redirects, and admits no preview or arbitrary
   destination. It asks the operator to confirm the environment and email
   (production also requires typing the exact destination) before prompting
   — without echo — for the `SERVICE_KEY` and the definitive new password,
   entered twice. Nothing secret is accepted as an argument or written to a
   file or log.

The Worker authorizes the request only at its canonical destination with the
configured key, then creates the account directly in the Administrator realm
under the fixed Administrator password policy and ordinary credential
storage. No Cloudflare Access, invitation, recovery flow, SMTP delivery, or
migration-seeded password participates. The operator's confirmation is an
administrative email attestation by the account holder, not proof of mailbox
control: no verification token is minted, and verification/login rules for
every other account are unchanged. The audit event
`administrator-first-created` records the `operator-service-key` attestation
under an opaque service actor, never a person and never key material.

Creation is one-time. Account, credential, audit and closure of the initial
bootstrap commit atomically in D1, sharing the durable singleton fence with
the invitation flow. The operation rejects when any Administrator already
exists (even disabled), when the bootstrap already completed, or when legacy
bootstrap signals contradict the state. Retries, `SERVICE_KEY` rotation,
Worker rollback, and later deletion of the account never reopen it; do not
delete the singleton, the legacy guard, or the legacy tables during rollback,
and never re-enable the anonymous or Access emission routes.

If the retired Access flow previously issued a still-pending initial
invitation in the target D1, do not accept it after the transition: a
successful CLI creation atomically cancels that invitation (clearing its
sealed payload) so it can no longer compete or be accepted. If that
invitation was already accepted, the Administrator already exists and the
CLI correctly rejects with `admin-already-bootstrapped`. A Worker rollback
does not roll back D1; roll forward to a compatible Worker if needed. The
local setup path (`admin:setup-local` / `admin:invite-first --env local`
against an isolated local D1) and ordinary panel invitations are unaffected
and remain the way further Administrators are invited.

For a single interactive acceptance, use:

```text
nvm use
npm run smoke:sandbox -- --interactive
```

Interactive mode reads the Worker URL and non-secret `AUTH_MAIL_ALLOWLIST`
policy from `config/environments/.env.sandbox`. It offers numbered recipient
choices without printing their addresses, validates the selected allowlisted
recipient, and reads the password and mailbox token with terminal echo
disabled. It runs registration, the verification gate, and the verification
request, pauses once for the operator to retrieve the token, then continues
verification, verified login, `/v1/me`, Reader State issuance, public sign-out,
and post-sign-out authorization checks in the same process. It requires a
TTY and fails clearly on cancellation. It never writes credentials or tokens
to environment variables, arguments, files, or logs. The existing environment
variable mode remains available for headless or automated use.

After either a fresh verification or an already-verified exact-recipient login,
the smoke POSTs `/v1/auth/reader-state` with the session cookie and checks only
its response shape, future integer expiry, and compact token structure. It then
confirms `/v1/me` is authenticated, POSTs public `/v1/auth/sign-out`, and
confirms both `/v1/me` and Reader State issuance return `401 unauthenticated`.
The Reader State and cookie are never logged.

Provisioning supports sandbox D1 only. It discovers or creates the exact
database named by `D1_NAME`, then stages the discovered UUID into `.env.sandbox`
without committing it. Production provisioning is rejected, not a read-only
plan or an apply operation; production release uses the deployment and
promotion commands with the production environment file.

## Subsequent releases

Use `npm run deploy -- --env sandbox --dry-run` to inspect the read-only
release plan; it performs preflight reads but does not bundle or upload. The
normal deploy command then materializes the compiled profile, keeps
`keep_vars: false`, preserves local `.env` isolation, and never places secrets
in the bundle. The first deployment migrates, deploys and checks only
`/v1/health`; later candidate uploads do not run an automatic smoke.

Promotion is an explicit local operator action. After selecting and validating
the immutable Version ID, the command enables Version URLs in its minimal
target-only Wrangler config, constructs the documented URL from that exact ID,
then queries the full Version metadata with
`wrangler versions view <version-id> --json`. It requires the exact-version
manifest in both supported Wrangler annotations (`workers/message` and
`workers/tag`), validates the new parseable release manifest and derives the
required secret set from its transport, never from the current application
`.env`. The human tag is not compared with the configuration fingerprint. It
uses the returned Version URL when available (otherwise the documented format
only after the full-ID and manifest match), and runs
health followed by anonymous Identity (`GET /v1/me`) against it. This proves
`BETTER_AUTH_SECRET` request wiring without reading secret values. It fails
closed unless `BETTER_AUTH_SECRET` is present as `secret_text`, plus
`SMTP_USER`/`SMTP_PASSWORD` for `smtp` or `RESEND_API_KEY` for `resend`.
Extra encrypted bindings are allowed; remote `inmemory`, empty, unknown or
manifest-less candidates are rejected. This proves presence/type only, not SMTP delivery;
the full privileged SMTP/Identity QA smoke remains manual. Only after all
checks pass does it run `wrangler versions deploy <id>@100%`; production
still requires the exact Worker-name confirmation. This follows Cloudflare's
[Version URLs documentation](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/)
and [deployment management documentation](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/).

All malformed, duplicate, unknown or secret environment-file entries fail
before a provider command. Empty or placeholder D1 IDs fail before remote
mutation.

## Safe Wrangler secret-preservation check

The generated deployment config contains only infrastructure bindings and the
compiled non-secret profile. It declares no secrets and does not invoke secret
management commands. Cloudflare Version URLs use the uploaded version's
existing configuration and resources; readiness therefore exercises the
candidate's secret-backed runtime behavior without exposing or asserting any
secret value. Do not use secret listing/get commands or print values.

# Reader erasure without Account Photo storage

In sandbox only, Reader erasure may proceed without a `FILES` binding when a
complete successful D1 inventory shows zero `user_photo` and
`user_photo_cleanup` rows and the target Reader image is null. These D1
conditions are revalidated in the atomic erasure commit. A missing binding does
not prove that the environment never used photos: do not remove `FILES` from an
environment that used photo storage until the bucket has been reconciled and
drained. With `FILES` present, normal full R2/D1 reconciliation applies. Local
without `FILES` and production remain blocked. No bucket provisioning or real
account cleanup is part of this procedure.
