# Consumer Reader State client handoff

Framework-independent browser client for presentation-only Reader State on
cached editorial sites (spec #195, ADR-0013, ticket #196). The consumer team
vendors `src/features/identity/consumer-client/` directly; no npm publication
or frontend repository change is part of this slice.

## Public surface

Reader password registration uses only `POST /v1/auth/register` with the
strict JSON body `{ "email": "…", "password": "…" }`. It rejects `name` and
other extra fields, creates no Reader session/cookie, and schedules email
verification according to the effective Auth Policy. Account Details remain
unset at registration; collect optional account data through their own
operations. The retired `/v2/auth/register` path has no route or CORS grant.

For protected Reader requests, send `Authorization: Bearer` with
`credentials: "omit"`. There is no Reader cookie fallback. Refresh and logout
use the opaque renewal credential. Registration and password recovery do not
require a session.

- `createConsumerClient()` creates the shared deployment-scoped controller and
  is the supported entry point. Its returned `ConsumerClient` is the consumer
  interface; storage, JWKS-cache construction, signature verification and
  cross-tab adapters are implementation details.
- `login()` authenticates by password or Google GIS, retains the short-lived
  access JWT in memory and the rotating renewal credential in tab-scoped
  `sessionStorage`, then obtains verified Reader State.
- `getSnapshot()` returns locally verified presentation state. It performs no
  request when state is absent or valid; expired state triggers one lazy,
  coalesced refresh.
- `refreshReaderState()` is the explicit "refresh benefits" operation.
- `getSessionStatus()` distinguishes `unknown`, `authenticated` and
  `anonymous`. Restored Reader State always starts `unknown`.
- `logout()` clears local state first and again after acquiring the deployment
  mutation lock, then revokes the Reader session with its renewal credential.
  Server failure remains visible as `logout-failed`.
- `observeReaderState()` lets scripts/islands react to verified replacement or
  logout without polling.

The consumer barrel exports the public client/error/config/input/state types
and the password-policy evaluator used by registration forms. It does not
export storage mutation, cache construction or low-level verification helpers.
The storage key helper, storage adapter type, `readerStateStore` option and
`nowSeconds` option remain as a compatibility exception for the vendored RCH
client test. Removing them requires a separate RCH change; production RCH code
uses the controller and does not coordinate storage internals.

Generated TypeScript contracts live at
`src/features/identity/consumer-client/generated/api.d.ts` and are produced by
`npm run consumer:generate`. Never edit them manually; `npm run consumer:check`
detects drift. Source contracts generate `openapi/openapi.json`.

## Storage and verification

Reader State and the public-key cache use versioned deployment-scoped
`localStorage` keys namespaced by service URL, issuer and Reader State
audience (`usp.reader-state.v1.*`). The client stores only the compact verified
Reader State and verified expiry, never login identity fields, a session
credential, an unverified payload or an API credential. The access JWT remains
in memory; the opaque renewal credential uses a separate deployment-scoped
`sessionStorage` key and is never persisted in `localStorage` or broadcast.
If a cross-tab logout cannot remove the state key, it records a durable
invalidation marker so a reload or new controller fails closed instead of
restoring the old snapshot.

Before exposure, the client validates fixed `EdDSA`, key id, Ed25519 signature,
configured issuer, exact Reader State audience, integer `iat`/`exp`, current
expiration, opaque subject, empty server-derived Entitlements and the exact
claims allowlist. Unknown-key JWKS refresh is bounded and independent of
Identity/session resolution.

Valid state restores across full navigation, reload and another tab with zero
Identity calls. Cross-tab replacement/logout messages contain only change type,
source id, deployment mutation revision (`authMutationVersion`) and timestamp.
Revisions order markers from serialized login/logout mutations; generation
guards ensure an older in-flight result cannot overwrite a newer replacement or
resurrect state after logout.

## Browser support

Browser `login()` and `logout()` require a secure context, Web Locks and usable
`localStorage`. Missing or rejected Web Locks and unavailable or failing
`localStorage` reject with the stable `unsupported-browser` code before any
server auth mutation. Login therefore fails closed. Logout still clears the
client's local Reader State first, then rejects visibly because server session
revocation did not run; consumers must not present that failure as a completed
server sign-out.

## Request behavior

- Anonymous page with no local state: zero requests.
- Valid local Reader State: zero Identity/JWKS requests when cached keys are
  available.
- Expired state requested by UI: one coalesced Reader State refresh.
- Manual benefit refresh: one explicit Reader State refresh.
- `401`: renew once with the tab-scoped credential and retry Reader State; if
  renewal fails, clear state and record authoritative session `anonymous`.
- Service/network/JWKS failure: report unavailable without extending validity,
  inventing anonymity or retaining unverified state.
- No request includes Reader State in `Authorization` or any other header.

## Cache matrix

| Content                      | Cacheability                        | Notes                                      |
| ---------------------------- | ----------------------------------- | ------------------------------------------ |
| Shared editorial HTML        | Public consumer CDN                 | Identical for all readers.                 |
| `GET /v1/auth/jwks`          | `public, max-age=300`               | Public keys only.                          |
| `POST /v1/auth/reader-state` | `private, no-store`                 | Live-session issue/refresh.                |
| `/v1/me`, Account Details    | `private, no-store`                 | Reader Bearer session authority.           |
| Verified Reader State/JWKS   | Versioned deployment `localStorage` | Presentation state/public keys only.       |
| Cross-tab marker             | Versioned deployment `localStorage` | Credential-free replacement/logout signal. |

## Reader profile photo

Display a published photo from `GET /v1/account-photo/{photoId}` without a
session. A Reader explicitly publishes a photo by uploading it with their
Bearer session. Only the owner may replace or remove it. Photos uploaded
before publication support stay private; old public URLs stop serving the
photo after replacement or removal. The backing bucket and Account Details
stay private. See [Account Photo storage and publication](account-photos.md).

## Explicit boundary

Reader State drives editorial presentation only. It never authenticates User
Service, administration, account APIs or a receiving backend. Access Tokens,
resource profiles, backend verifier examples, OAuth, introspection and API
calls are deferred to #197/#198.

## Custom Google OAuth navigation

The custom Google button uses the service's top-level navigation contract;
Google Identity Services (GIS) remains a separate, unchanged login path. Generate
a cryptographically random 32-byte PKCE verifier in the consumer, retain it in
tab-scoped storage until completion, and submit it in a same-tab HTML form:

```html
<form method="post" action="https://identity.example/v1/auth/google/redirect/navigation">
  <input type="hidden" name="verifier" value="<64 lowercase hex characters>" />
  <button type="submit">Continue with Google</button>
</form>
```

The browser sends the exact `Origin`; the service rejects absent, `null`, or
unregistered origins and does not accept a return URL. It creates the existing
browser-bound OAuth attempt, sets its short-lived HttpOnly `SameSite=Lax`
cookie, and responds with a `303` to Google's authorization endpoint. The
service callback and its state/nonce/PKCE checks are unchanged. Google returns
to the fixed service callback; on success the service redirects only to the
consumer's exact configured completion URL with a short-lived, one-use service
code (never Google's code or a JWT).

At that completion URL, read the code from the query, retrieve the retained
verifier, and `POST` both as JSON to
`/v1/auth/google/redirect/exchange`. Store the returned Reader credentials
according to the consumer's credential policy, then remove the verifier and
replace the completion URL to remove the one-use code from browser history.
The exchange is CORS-enabled for exact registered origins and requires no
cross-site cookie. Do not place the verifier in the form action, query string,
or any other URL. The legacy JSON `POST /v1/auth/google/redirect` start endpoint
is retired; use the top-level navigation contract above. Password login, GIS,
Google Redirect completion, Account Details, photo mutations and Google linking
all use the same Reader Bearer session contract. The OAuth Redirect browser-
binding cookie remains temporary and is not a Reader API credential.
