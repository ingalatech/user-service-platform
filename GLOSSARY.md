# Domain context

## Purpose

A reusable user-service foundation for content-oriented web products. The first deployment is single-client, not multi-tenant SaaS.

## Core concepts

### User

A registered end user of the consuming site. Editorial CMS operators are not Users in this domain.

### Identity

Authentication identity, credentials, linked providers, account recovery, email verification, and session lifecycle.

### Administrator

An Identity User with service-owned administrative authority, separate from editorial CMS roles.
An Administrator may bypass record access rules for Base Collections but cannot bypass the
invariants or protected operations of System Collections.

### Operator

A human operating the service through an explicitly authorized infrastructure
boundary such as Cloudflare Access. An Operator is not an Administrator User;
the Event Ledger stores only an opaque digest of the Access subject for
operator-attributed events.

### Initial Administrator Invitation

The one-time invitation that establishes the first Administrator in the
preserved local setup. The recipient chooses their own password through the
ordinary invitation acceptance flow. A durable singleton fences concurrent
requests and survives invitation cleanup; a legacy bootstrap guard remains
closed for rollback compatibility. Remote issuance through Cloudflare Access
is retired (ticket #365): a still-pending invitation from that flow is
atomically cancelled by remote direct creation and can no longer be accepted.

### Initial Administrator Creation

The one-time remote creation of the first Administrator by the account
holder through the operator CLI (`admin:create-first`), authorized by the
deployment SERVICE_KEY at the canonical destination. The operator confirms
environment and mailbox and chooses the definitive password in the CLI; the
Worker creates the account directly in the Administrator realm — no Access,
invitation, SMTP delivery or seeded password participates — and atomically
closes the bootstrap in the same durable singleton. The mailbox confirmation
is an administrative attestation recorded in the audit event, not proof of
mailbox control; it mints no verification token and never relaxes email
verification or login for any other account. SERVICE_KEY is a reusable
service credential that is not an Administrator session; in this delivery it
authorizes only this creation, and every future use needs its own contract.

### Administration UI

The same-origin React SPA under `/admin` (spec #123, ADR-0012). Its first slice
supports administrator sign-in, real identity, reload and sign-out; list/detail
are subsequent slices. Server responses, rather than browser role claims,
authorize access.

### Event Ledger

The application-owned, append-only record of versioned identity lifecycle and
administrative events. Public Account Activity and Administrative Audit are
allowlisted projections of this ledger, never raw persistence rows.

### Identity Reservation

A time-bounded claim on a normalized identity value, such as an email address,
held by one active workflow in one identity realm to prevent conflicting work.

### Idempotency Record

A 24-hour administrative command record scoped by actor, method, normalized
route, target, key and request-body hash. It permits a matching retry to replay
the committed result without repeating the command. A message-producing record
may temporarily hold an encrypted scheduling envelope while its result is
pending or retryable.

### Reader Message Workflow

The persisted scheduling state for one Reader verification or password-recovery
message kind. It owns the cooldown and retry claim while never exposing a token,
action URL, email body or provider-delivery assertion.

### Reader Email Change Workflow

An application-owned, revisioned workflow for changing a Reader's canonical
email. At most one workflow is pending per Reader; its normalized target email
is reserved globally across Reader and Administrator canonical addresses and
all pending reservations. The old email remains canonical until the new address
is verified. Completion atomically promotes and verifies the new address,
revokes Reader sessions, and invalidates earlier verification, recovery and
email-change workflows. Tokens and action URLs are never exposed by
administrative projections.

### Reader Deletion Request

An Administrator-owned review workflow for a Reader's requested deletion. Only
one `pending_review` or `approved` request may be active for a Reader. The
request snapshots the Reader's prior `active` or `disabled` access state;
while active, effective access is suspended and Reader sessions are revoked.
Rejecting or cancelling restores the snapshot exactly, while an approved
request remains suspended until it is cancelled. A deletion request is not
material account deletion; material deletion and retention are separate
operator-controlled concerns. Administrative notes stay with the request and
are excluded from Event Ledger metadata and public projections.

### Reader Erasure

An explicit, irreversible local/sandbox operation that removes a suspended
Reader with no Account Photo or pending photo cleanup. It uses the insert-only
Account Photo fence, fails closed unless the complete R2 inventory is reconciled,
and commits identity removal, Event Ledger redaction and a detached minimum
receipt atomically in D1. Production erasure and erasure involving any photo
object are outside this operation.

### Deleted Reader Audit Reference

The original internal Reader ID retained exclusively so authorized
Administrators can correlate redacted lifecycle events and the completion event
in Audit. It is not anonymization or identity restoration. No email, Google
subject, request correlation, notes or identifying metadata are retained for
this purpose. Previously redacted events stay without an ID, and a new Reader
never inherits the deleted Reader's history. A deleted Reader has no detail
link; the reference is available only within the existing Audit permissions.

### Auth Policy

Deployment-level configuration that controls supported authentication behaviour without exposing Better Auth configuration directly to feature code. It includes registration and email/password enablement, required email verification, password creation requirements, recognized social-provider catalog entries, and auth/session lifetimes. Catalog entries support provider recognition and display only; they do not establish an application-owned social login capability. Reader password requirements may be overridden in D1 and take precedence over deployment configuration; without an override, Readers inherit those requirements. Administrators use a separate fixed credential-creation policy and are not affected by the Reader override. The Reader override and its monotonic revision are exposed as one logical state by a read-only D1 view over the compatibility write tables; writes continue to target those legacy tables without mirror triggers until a separately approved physical-consolidation cut. An active Administrator can edit and restore Reader rules against the current revision; effective changes and their private audit events are atomic, while no-op saves create no revision. Password creation requirements apply to registration, reset and administrator credential creation, not login. The initial deployment requires verified email before login succeeds.

### Social Identity

A local association between a Reader and a recognized social provider account.
In the current service it is unavailable for login: provider catalog membership
does not establish an application-owned end-to-end login capability. Unlinking
removes only this local association and does not revoke credentials or sessions
at the remote provider.

### Google OIDC Reader Redirect

An optional web login and registration flow using Google OpenID Connect
Authorization Code with PKCE. The service binds a short-lived, one-use attempt
to the initiating browser and exact Consumer Origin. On successful Reader
login, the service redirects to the consumer's exact configured completion URL
with a brief, one-use service code; the consumer exchanges it together with its
client-held verifier for the same Reader JWT contract as GIS. The exchange code
is bound to that verifier and Consumer Origin and is atomically consumed. The
JWT and Google's authorization code never appear in the consumer URL. No
`returnTo` is accepted; HTTP completion URLs are permitted only for explicit
loopback origins. The service callback requires HTTPS except in the local
development environment, where only its exact canonical loopback HTTP URL is
permitted; sandbox and production callbacks remain HTTPS. Google callback hints
such as `hd` are not identity evidence; verified ID-token claims are
authoritative. Cancellation returns only a bounded outcome and creates no
Reader session. This flow is separate from GIS/One Tap and does not affect
Administrator authentication.

### Reader Session

The authoritative Better Auth session for a Reader, stored only in the Reader
`session` table and independent from Administrator sessions. During migration
it may be presented by the legacy host-only HttpOnly cookie or by the separate
short-lived Reader JWT and rotating renewal credential; the JWT is accepted
only while its linked Reader Session and current Reader access state remain
active. Reader State is not a Reader Session credential. Administrative
session management exposes only an abbreviated opaque selector and registered
creation, update, and expiry times. Manual revocation invalidates credentials
without changing account access or preventing a later login; workflow-driven
revocation is recorded with its owning lifecycle event rather than a duplicate
manual session event.

### Reader JWT Session Credential

An application-owned, environment-scoped credential pair for Reader API
operations: a Bearer JWT with a maximum five-minute lifetime and a distinct
opaque renewal credential whose digest rotates atomically in D1. It is bound to
one authoritative Reader Session; every Bearer request checks the live session
and current Reader access state. The access JWT stays in memory and the renewal
credential may be held only in tab-scoped session storage. Neither is Reader
State, an Administrator credential or an Access Token for another resource.

### Account Photo

An optional private image uploaded by its User in JPEG, PNG or WebP format. The
binary is stored in R2; D1 stores its private object key and lifecycle metadata,
while Better Auth's `user.image` contains only an opaque `/v1/account-photo/…`
service reference. Upload, read and removal require the current authoritative
session of the owning User; Reader State is never photo authority.

### Profile

User-facing account data governed by the deployment's Profile Schema. Profile is separate from
Identity and from capabilities such as preferences, follows and subscriptions. It is a System
Collection whose capability permits constrained schema administration; a User may edit
self-editable Profile Fields, while an Administrator may manage Profile values for any User.

### Profile Schema

The single deployment-level definition of the Profile Fields shared by all Users of that site. It
can evolve without an application deployment. Schema changes may make existing Profiles incomplete
or invalid but do not silently rewrite their values.

### Profile Field

A typed attribute in the Profile Schema with stable identity, presentation metadata, validation
constraints, lifecycle state and an access mode. Active fields may be self-editable or
administrator-only. Deactivated fields are excluded from the User-facing Profile while their values
remain administratively visible; deleting a field permanently deletes its values.

### Profile Completeness

An informational assessment that every active required Profile Field has a present, valid value. An
incomplete Profile does not restrict authentication, site access or partial Profile updates.

### Collection

A deployment-owned record type whose schema and records can be managed at runtime. A Collection
has one immutable class: Base Collection, View Collection or System Collection.

### Collection Name

The deployment-wide unique API identifier of a Collection, distinct from its stable identity. It may
be renamed, but names reserved by service capabilities cannot be claimed by other Collections.

### Base Collection

An administrable Collection with stored records, typed Fields, validation, access rules and
generated record operations. Creating or changing one does not require an application deployment.

### View Collection

An administrable, read-only Collection whose records are derived from other Collections. It permits
listing and reading records but not record mutation or independent indexes.

### Collection Field

A typed attribute in a Collection schema. It has stable identity, type-specific settings and a
lifecycle independent from its visible label. Schema evolution may preserve values that no longer
validate; destructive deletion removes the Field and its stored values explicitly.

### System Collection

A Collection owned by a service capability with invariants beyond generic record validation. Its
schema and record operations are controlled by that capability rather than generic administration.

### Collection Parity

Functional coverage inspired by PocketBase's observable collection capabilities, delivered as
explicit cumulative stages. It does not imply compatibility with PocketBase APIs, SDKs or storage.

### Subscription

A User's commercial agreement for a Plan, with a status and period of validity. The consuming product decides access from that state and owns its paywall; Subscription is separate from editorial roles.

### Entitlement

A benefit granted to a User for a defined period, independently of the collection provider. The consuming product maps that benefit to its own content and access rules.

### Paid-through date

The end of the period covered by confirmed payment. It is separate from renewal intent and the lifetime of an authentication credential.

### Plan

A subscription offer with a billing interval, price and currency.

### Billing Provider

An external service that manages collection authorizations and payments for a Subscription. Its identity is separate from the Plan and the consuming product's access rules.

### Follow

A relationship in which a User follows a target entity identified by an external canonical id and target type. Targets may include teams, topics, competitions, players, authors, or eventually users.

### Bookmark

A User's saved reference to content for later access.

### Audience

A queryable/segmentable set of Users used for operational or commercial export. The service supports segmentation/export but does not deliver newsletters.

### Marketing consent

The User's explicit communication preference and its relevant metadata, such as timestamp/source.

### Community

Optional future functionality containing comments, replies, votes, reports, and moderation. Community is not part of the initial core.

### Analytics

Traffic/product analytics is a separate service or third-party platform. This service may emit events for analytics consumers but does not own analytics storage/reporting.

## Product boundaries

### In scope initially

- identity and sessions
- configurable authentication policy
- required email verification for the initial deployment
- profile
- subscription state
- follows
- bookmarks
- preferences/consent
- audience segmentation/export
- object-storage-backed user files such as avatars
- integration/domain events

### Candidate later modules

- reading history
- saved statistical filters/comparisons
- notification preferences
- community/comments/replies/votes
- follow users
- referral/promotion metadata
- OTP/passwordless authentication
- MFA/passkeys
- new-device authentication alerts

### Out of scope

- editorial CMS roles and publishing permissions
- newsletter delivery
- web/product analytics platform
- hard protection of premium content; consuming products may use a client-side soft paywall
- historical Identity foundation (#8) excluded administration UI; the accepted
  follow-on spec #123 now includes service-owned administration

## Architectural vocabulary

### Deployment target

A company + site pair (plus the service) that owns isolated Cloudflare
resources per canonical environment. The first target is RCH RugbyChampagne.
The site is part of the isolation boundary: one company may own multiple
sites with fully separate login/session/user stores.

### Deployment key

The canonical `<company>-<site>-<service>-<environment>` identifier from
which Worker and resource names derive with explicit resource suffixes
(`-db`, future `-session`, future `-files`). Application binding names stay
short and stable (`DB`, future `SESSION`, future `FILES`).

### Feature slice

A vertical unit that owns an externally observable capability across contract, domain behaviour, persistence and tests.

### Contract

A runtime-validatable public interface. HTTP contracts are the source for generated OpenAPI and clients.

### Adapter

A narrow integration boundary for infrastructure whose implementation may change, such as object storage, transactional email, or an external provider.

### Auth Action URL

The user-facing verification/reset link delivered by transactional auth mail. It targets either a deployment-configured consumer action page or the service-owned fallback browser routes, and carries the engine token as a single `token` query parameter. The Better Auth callback URL is an engine implementation detail and never becomes an Auth Action URL.

### Consumer Origin

An exact, deployment-configured browser document origin (scheme + host + port,
no wildcard) that is allowed to call the service directly with credentialed
CORS for the consumer identity operations. It is distinct from a gateway
origin and from the service origin; CORS grants browser read permission only
and never replaces Origin/Fetch Metadata mutation authorization. The
service-only renewal session cookie is host-only to the service hostname and
is never shared with the consumer origin.

### Authenticated User

The stable application-facing identity exposed to feature slices after authentication. It must not expose Better Auth persistence models or provider-specific types.

### Session Context

The stable application-facing session data available to authenticated feature slices. It is an application contract, not a Better Auth internal type.

### Authoritative Session

The live, store-backed Better Auth session carried only by the service-hosted,
host-only HttpOnly cookie. It is the credential for account and administration
operations and for issuing Reader State or future Access Tokens. JavaScript
cannot read it, and locally restored presentation state never proves it is
active.

### Reader State

A signed, short-lived, locally verifiable presentation snapshot for cached
editorial sites (spec #195, ADR-0013, ticket #196). It contains only an opaque
subject, stable issuer, Reader-State-specific audience, integer issue/expiry
times and server-derived presentation Entitlements. Verified Reader State may
be stored in versioned deployment-scoped `localStorage` and shared across tabs,
but it never authenticates or authorizes a User Service or receiving API
endpoint.

### Access Token

A future short-lived API credential for one deployment-configured receiving
resource (spec #195). It has a resource-specific audience and is stored at
most in memory or versioned tab-scoped `sessionStorage`. It is distinct from
Reader State and is not implemented by ticket #196.

### Consumer Identity client

The framework-independent browser client for cached editorial sites. Under
spec #195 and ticket #196 it uses generated OpenAPI contracts, keeps only
verified Reader State and public keys in versioned deployment-scoped storage,
shares one controller with lazy single-flight refresh, synchronizes replacement
and logout across tabs, and exposes presentation state separately from unknown
or confirmed authoritative-session status. It never uses Reader State to call
an authenticated API.

### Same-origin gateway

The consumer-owned same-origin API gateway that forwards service calls to this service while preserving cookies and the original browser `Origin`. It accepts only its own origin plus exact deployment-approved origins, forwards only `/v1/` paths, and never trusts arbitrary forwarded-host/origin headers (spec #150, ADR-0013).

### Release environment file

The complete, versioned and secret-free `config/environments/.env.<environment>`
file that owns one remote sandbox or production release. The ignored root
`.env` is local-development-only.
