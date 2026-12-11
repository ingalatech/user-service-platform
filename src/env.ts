import type { D1Database, R2Bucket } from '@cloudflare/workers-types';

// Narrow Static Assets boundary (ticket #124, ADR-0012). The Worker serves
// the built administration SPA (`admin/dist`, same origin, `/admin`) through
// this binding. Only `fetch` is used, so tests substitute fixed asset
// responses without a real asset pipeline; the real Workers `ASSETS`
// binding satisfies this shape.
export interface StaticAssetsFetcher {
  fetch(request: Request): Promise<Response>;
}

// Worker environment bindings (ticket #9 seam). D1 is declared so isolated local
// tests resolve the binding through Wrangler/Miniflare configuration; no business
// persistence abstractions live here. The identity slice owns its Drizzle schema
// and migrations (ticket #10).
export interface Env {
  DB: D1Database;
  // Optional private object store (ADR-0003, ticket #247). Older/materialized
  // Workers without an explicitly configured bucket remain bootable; photo
  // operations return service-unavailable until FILES is bound.
  FILES?: R2Bucket;
  ENVIRONMENT?: string;
  // Built administration SPA assets (ticket #124). Present wherever the
  // Worker boots with Static Assets configured and a prior
  // `npm run build:admin`; absent in runtimes without an asset pipeline
  // (notably unit-test boots), where `/admin` degrades to JSON Problem
  // Details instead of crashing.
  ASSETS?: StaticAssetsFetcher;
  // Application-owned authentication policy inputs (ADR-0005). Plain vars
  // (not secrets) using "true"/"false" strings; absent values fall back to
  // the deployment defaults resolved by the identity slice.
  AUTH_REGISTRATION_ENABLED?: string;
  AUTH_EMAIL_PASSWORD_ENABLED?: string;
  AUTH_REQUIRE_EMAIL_VERIFICATION?: string;
  // Comma-separated allowlist of locally usable social providers. Currently
  // recognized values are google and facebook; an empty value disables them.
  AUTH_SOCIAL_PROVIDERS?: string;
  // Google Identity Services callback login. Disabled by default; the public
  // Client ID is deployment configuration, never a client secret.
  AUTH_GOOGLE_ENABLED?: string;
  AUTH_GOOGLE_CLIENT_ID?: string;
  // Web OAuth redirect flow (ticket #386). Redirect URI is registered exactly
  // with Google; the client secret is an out-of-band Worker secret.
  AUTH_GOOGLE_REDIRECT_ENABLED?: string;
  AUTH_GOOGLE_REDIRECT_URI?: string;
  AUTH_GOOGLE_CONSUMER_REDIRECTS?: string;
  AUTH_GOOGLE_CLIENT_SECRET?: string;
  AUTH_EMAIL_VERIFICATION_TTL_SECONDS?: string;
  AUTH_PASSWORD_MIN_LENGTH?: string;
  AUTH_PASSWORD_MAX_LENGTH?: string;
  AUTH_PASSWORD_MIN_UPPERCASE?: string;
  AUTH_PASSWORD_MIN_LOWERCASE?: string;
  AUTH_PASSWORD_MIN_DIGITS?: string;
  AUTH_PASSWORD_MIN_SYMBOLS?: string;
  // Better Auth signing secret. Required in sandbox/production; local/test
  // environments fall back to an explicit dev-only value (never a production
  // credential) so tests need no secrets.
  BETTER_AUTH_SECRET?: string;
  // Mail transport selection (ADR-0010): "inmemory" for tests, "resend" to
  // force the production Resend adapter, "smtp" to force the provider-neutral
  // SMTP adapter, unset for the local development sink. Unknown values are
  // rejected; staging/sandbox/production resolve their profile transport and
  // fail closed when its configuration is missing.
  AUTH_MAIL_TRANSPORT?: string;
  // Resend transactional-mail configuration (ticket #13). The API key is a
  // secret supplied via `wrangler secret put` or the Cloudflare dashboard and
  // must never be committed; the remaining values are deployment
  // configuration. Local/test transports never read these values.
  RESEND_API_KEY?: string;
  // Verified sender identity, for example "User Service <noreply@example.com>".
  // Required wherever the Resend transport is used.
  AUTH_MAIL_FROM?: string;
  // Branding input for application-owned mail templates. Optional; falls back
  // to a neutral product name when unset.
  AUTH_APP_NAME?: string;
  // Comma-separated sandbox recipient allowlist, for example
  // "ops@example.com,@example.org". Entries are exact emails (case-insensitive)
  // or domains ("@example.org" or "example.org"). Required and enforced
  // wherever the Resend transport runs outside production so sandbox runs
  // cannot mail arbitrary recipients.
  AUTH_MAIL_ALLOWLIST?: string;
  // User-facing auth action pages (ticket #77). Optional absolute HTTP(S)
  // action-page URLs without a token; empty means the service-owned fallback
  // browser routes (`/auth-actions/verify-email`, `/auth-actions/reset-password`)
  // on the request origin. Custom sandbox/production targets require HTTPS;
  // local/test allow plain HTTP only for localhost/loopback development.
  // Identity appends exactly one `token` query parameter from the Better Auth
  // token; the engine callback URL never becomes public contract.
  AUTH_VERIFY_EMAIL_ACTION_URL?: string;
  AUTH_RESET_PASSWORD_ACTION_URL?: string;
  // Reader State configuration (spec #195, ADR-0013). Deployment-owned
  // non-secret values: stable issuer, presentation audience, lifetime in
  // seconds (1..900, default 900) and exact gateway origins for the Origin
  // guard. Local/test fall back to deterministic local-only defaults for
  // issuer/audience/TTL; sandbox/production fail closed without explicit
  // issuer/audience. Never derived from request or forwarded hosts.
  AUTH_JWT_ISSUER?: string;
  AUTH_READER_STATE_AUDIENCE?: string;
  AUTH_READER_STATE_TTL_SECONDS?: string;
  // Comma-separated exact http(s) gateway origins accepted for cookie-auth
  // mutations in addition to the request origin. Empty means same-origin
  // only; wildcards are rejected.
  AUTH_GATEWAY_ORIGINS?: string;
  // Comma-separated exact http(s) consumer origins for the direct-browser
  // transport (spec #164, ADR-0013). Named origins receive credentialed CORS
  // on the consumer identity operations and are accepted for cookie-auth
  // mutations, coexisting with AUTH_GATEWAY_ORIGINS. Empty means no direct
  // consumer origin: same-origin-only. Wildcards, null and arbitrary
  // reflection are never granted.
  AUTH_CONSUMER_ORIGINS?: string;
  // Administrator invitation lifetime, in seconds; defaults to 86400.
  ADMIN_INVITATION_TTL_SECONDS?: string;
  // Reusable service credential for administrative service operations
  // (ticket #365). In this delivery it authorizes only the one-time direct
  // creation of the first Administrator. It is configured exclusively as a
  // per-environment Worker secret, never in versioned profiles, arguments,
  // files or logs, and is never BETTER_AUTH_SECRET. Absent/empty values fail
  // that operation closed.
  SERVICE_KEY?: string;
  // Canonical non-secret destination of the service-key first-Administrator
  // operation for this deployment. Requests to any other URL (including
  // preview hosts) are rejected; an absent/invalid value disables the
  // operation.
  FIRST_ADMINISTRATOR_DESTINATION?: string;
  // Provider-neutral SMTP transactional-mail configuration (ticket #58).
  // Host, port and TLS mode are deployment configuration; the authentication
  // credentials are secrets supplied via the ignored local `.env` or
  // `wrangler secret put` and must never be committed. Local/test transports
  // never read these values.
  // Submission hostname, for example "smtp.example.com". Required wherever
  // the SMTP transport is used.
  SMTP_HOST?: string;
  // Submission port as a decimal string. Port 587 expects STARTTLS
  // (`SMTP_SECURE=false`); port 465 expects implicit TLS (`SMTP_SECURE=true`).
  // Port 25 is rejected: Cloudflare Workers cannot deliver through it.
  SMTP_PORT?: string;
  // TLS mode: "true" for implicit TLS, "false" for STARTTLS. There is no
  // supported value that disables TLS or certificate verification.
  SMTP_SECURE?: string;
  // SMTP authentication username. A runtime secret, never versioned.
  SMTP_USER?: string;
  // SMTP authentication password. A runtime secret, never versioned.
  SMTP_PASSWORD?: string;
}
