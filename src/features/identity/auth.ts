import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import type { D1Database } from '@cloudflare/workers-types';
import { betterAuth } from 'better-auth';
import { createAuthEndpoint, createEmailVerificationToken } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { admin } from 'better-auth/plugins/admin';
import { jwt } from 'better-auth/plugins/jwt';
import { createGoogleRedirectOAuthPlugin } from './google-redirect.js';
import type { GoogleRedirectOAuthConfig } from './google-redirect.js';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { z } from 'zod';
import { jwtVerify } from 'jose';
import {
  ADMIN_RESET_PASSWORD_ACTION_PATH,
  ADMIN_VERIFY_EMAIL_ACTION_PATH,
  RESET_PASSWORD_ACTION_PATH,
  VERIFY_EMAIL_ACTION_PATH,
  buildAuthActionUrl,
} from './action-urls.js';
import { capReaderStateExpirySeconds } from './reader-state.js';
import type { AuthMailer, AuthMailTask } from './mailer.js';
import type { AuthPolicy } from './policy.js';
import { adminIdentitySchema, identitySchema } from './schema.js';
import {
  normalizeVerificationTarget,
  reserveLatestVerificationToken,
} from './verification-token.js';

// Application-owned Reader State options (spec #195, ADR-0013). Issuer,
// audience and lifetime arrive validated from the effective non-secret
// configuration; this layer only translates
// them into the pinned engine JWT capability.
export interface ReaderStateOptions {
  readonly issuer: string;
  readonly audience: string;
  // Bounded token lifetime in seconds (1..900). The minted `exp`
  // additionally never exceeds the authoritative renewal-session expiry.
  readonly ttlSeconds: number;
}

// Identity infrastructure boundary (ADR-0005, ADR-0010). This is the only
// module allowed to import Better Auth or the slice persistence schema:
// it translates the application-owned AuthPolicy/AuthMailer into Better Auth
// configuration and exposes a per-request auth instance. Handlers consume
// `auth.api` results through the public contracts, never persistence rows.
export interface IdentityAuthInput {
  readonly db: D1Database;
  readonly policy: AuthPolicy;
  readonly mailer: AuthMailer;
  readonly secret: string;
  readonly baseURL: string;
  // Canonical application-owned auth action pages (ticket #77). Optional
  // absolute HTTP(S) action-page URLs without a token; empty selects the
  // service-owned fallback browser routes on the request origin. Identity
  // appends exactly one `token` query parameter from the Better Auth token.
  // The engine callback URL never crosses the AuthMailer boundary.
  readonly verifyEmailActionURL?: string;
  readonly resetPasswordActionURL?: string;
  // Schedules provider-latency work outside the synchronous auth response
  // path (ADR-0010). Falls back to supervised fire-and-forget when the
  // request has no execution context (e.g. contract generation, unit calls).
  readonly background: (task: Promise<unknown>) => void;
  // Synchronous application-owned enqueue boundary used after an atomic
  // administrative command commit. It propagates scheduler acceptance
  // failure, but the provider task itself remains supervised in background.
  readonly schedule?: (task: AuthMailTask) => Promise<void>;
  readonly realm?: 'reader' | 'administrator';
  readonly googleRedirectOAuth?: GoogleRedirectOAuthConfig;
}

export interface ReaderEmailChangeTokenClaims {
  readonly currentEmail: string;
  readonly newEmail: string;
  readonly workflowId: string;
  readonly expiresAt: number;
}

// Reader email-change tokens use Better Auth's existing signed verification
// token format. Their distinct requestType and workflow ID let the public
// application boundary complete the application-owned transition atomically
// instead of invoking Better Auth's mutable email-change HTTP handler.
export async function createReaderEmailChangeToken(input: {
  readonly secret: string;
  readonly currentEmail: string;
  readonly newEmail: string;
  readonly workflowId: string;
  readonly expiresInSeconds: number;
}): Promise<string> {
  return createEmailVerificationToken(
    input.secret,
    input.currentEmail,
    input.newEmail,
    input.expiresInSeconds,
    { requestType: 'reader-email-change', workflowId: input.workflowId, jti: crypto.randomUUID() },
  );
}

export async function readReaderEmailChangeToken(input: {
  readonly secret: string;
  readonly token: string;
}): Promise<ReaderEmailChangeTokenClaims | null> {
  try {
    const verified = await jwtVerify(input.token, new TextEncoder().encode(input.secret), {
      algorithms: ['HS256'],
    });
    const payload = verified.payload;
    const currentEmail = payload.email;
    const newEmail = payload.updateTo;
    const workflowId = payload.workflowId;
    const expiresAt = payload.exp;
    if (
      typeof currentEmail !== 'string' ||
      typeof newEmail !== 'string' ||
      payload.requestType !== 'reader-email-change' ||
      typeof workflowId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(workflowId) ||
      typeof expiresAt !== 'number' ||
      !Number.isSafeInteger(expiresAt)
    ) {
      return null;
    }
    return {
      currentEmail,
      newEmail,
      workflowId,
      expiresAt: expiresAt * 1_000,
    };
  } catch {
    return null;
  }
}

export interface ReaderStateAuthInput extends IdentityAuthInput {
  // Validated Reader State options (issuer/audience/TTL). Required here so
  // the JWT capability is always configured explicitly; deployments without
  // stable values fail closed before this builder runs.
  readonly readerState: ReaderStateOptions;
}

// Better Auth internal log sink (ADR-0009): structured level + message only.
// Extra arguments can carry user objects or error instances, so they are
// never forwarded; messages themselves contain no passwords, tokens,
// cookies, action URLs or message bodies.
function createRedactingLogger(): NonNullable<Parameters<typeof betterAuth>[0]['logger']> {
  return {
    level: 'error',
    log: (level, message) => {
      console.log(JSON.stringify({ level, component: 'better-auth', message }));
    },
  };
}

async function isLegacyAdministratorInReaderRealm(db: D1Database, email: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT role FROM "user" WHERE lower(email) = ? LIMIT 1')
    .bind(email.toLowerCase())
    .first<{ role: string | null }>();
  return row?.role === 'admin';
}

// Builds a request-scoped Better Auth instance. Instances are cheap to
// construct (the underlying context initializes lazily) and must be scoped
// per request because the D1 binding, deployment policy, mailer and base URL
// all vary per request/environment. The return type is intentionally inferred
// so the precise engine options type flows to consumers instead of the
// generic default, which is not variance-compatible with it.
export function createIdentityAuth(input: IdentityAuthInput) {
  return betterAuth({
    ...sharedOptions(input),
    plugins: [
      googleReaderSessionPlugin(input.db, input.policy.registrationEnabled),
      createGoogleRedirectOAuthPlugin(input.googleRedirectOAuth),
    ],
  });
}

interface GoogleReaderMatch {
  readonly id: string;
  readonly role: string | null;
  readonly emailVerified: number;
  readonly accessState: string;
  readonly deletionBlocked: number;
}

function isEligibleGoogleReader(
  reader: GoogleReaderMatch | undefined,
): reader is GoogleReaderMatch {
  return (
    reader !== undefined &&
    reader.role !== 'admin' &&
    reader.emailVerified === 1 &&
    reader.accessState === 'active' &&
    reader.deletionBlocked === 0
  );
}

async function linkGoogleIdentityToReader(input: {
  readonly db: D1Database;
  readonly readerId: string;
  readonly email: string;
  readonly googleSubject: string;
}): Promise<boolean> {
  const now = Date.now();
  const workflowId = crypto.randomUUID();
  const emailReservationId = crypto.randomUUID();
  const googleReservationId = crypto.randomUUID();
  const accountId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const expiresAt = now + 15 * 60 * 1000;
  const createdAt = Math.floor(now / 1_000);

  try {
    const results = await input.db.batch([
      input.db.prepare('DELETE FROM identity_reservation WHERE expires_at <= ?').bind(now),
      input.db
        .prepare(
          `INSERT INTO identity_reservation
           (id, kind, realm, normalized_value, subject_id, workflow_id, created_at, expires_at)
           VALUES (?, 'email', 'reader', ?, ?, ?, ?, ?)`,
        )
        .bind(emailReservationId, input.email, input.readerId, workflowId, now, expiresAt),
      input.db
        .prepare(
          `INSERT INTO identity_reservation
           (id, kind, realm, normalized_value, subject_id, workflow_id, created_at, expires_at)
           VALUES (?, 'google-sub', 'reader', ?, ?, ?, ?, ?)`,
        )
        .bind(googleReservationId, input.googleSubject, input.readerId, workflowId, now, expiresAt),
      input.db
        .prepare(
          `INSERT INTO account
           (id, account_id, provider_id, user_id, created_at, updated_at)
           SELECT ?, ?, 'google', ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM "user" AS reader
             LEFT JOIN reader_access_state AS access ON access.user_id = reader.id
             WHERE reader.id = ?
               AND lower(trim(reader.email)) = ?
               AND reader.email_verified = 1
               AND (reader.role IS NULL OR reader.role <> 'admin')
               AND COALESCE(access.state, 'active') = 'active'
               AND NOT EXISTS (
                 SELECT 1 FROM reader_deletion_request AS deletion
                 WHERE deletion.user_id = reader.id
                   AND deletion.state IN ('pending_review', 'approved')
               )
           )
             AND EXISTS (
               SELECT 1 FROM identity_reservation
               WHERE id = ? AND kind = 'email' AND realm = 'reader'
                 AND normalized_value = ? AND subject_id = ? AND workflow_id = ?
             )
             AND EXISTS (
               SELECT 1 FROM identity_reservation
               WHERE id = ? AND kind = 'google-sub' AND realm = 'reader'
                 AND normalized_value = ? AND subject_id = ? AND workflow_id = ?
             )
             AND NOT EXISTS (
               SELECT 1 FROM account
               WHERE provider_id = 'google' AND account_id = ?
             )`,
        )
        .bind(
          accountId,
          input.googleSubject,
          input.readerId,
          createdAt,
          createdAt,
          input.readerId,
          input.email,
          emailReservationId,
          input.email,
          input.readerId,
          workflowId,
          googleReservationId,
          input.googleSubject,
          input.readerId,
          workflowId,
          input.googleSubject,
        ),
      input.db
        .prepare(
          `INSERT INTO identity_event
           (id, version, type, occurred_at, actor_realm, actor_id, subject_realm, subject_id,
            result, request_id, problem_code, metadata)
           SELECT ?, 1, 'google-identity-linked', ?, 'reader', ?, 'reader', ?, 'success', ?, NULL,
             '{"provider":"google","mode":"auto-link"}'
           WHERE EXISTS (
             SELECT 1 FROM account WHERE id = ? AND user_id = ? AND provider_id = 'google'
           )`,
        )
        .bind(eventId, now, input.readerId, input.readerId, workflowId, accountId, input.readerId),
      input.db
        .prepare('DELETE FROM identity_reservation WHERE id = ? AND workflow_id = ?')
        .bind(emailReservationId, workflowId),
      input.db
        .prepare(
          `DELETE FROM identity_reservation
           WHERE id = ? AND workflow_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM account WHERE provider_id = 'google' AND account_id = ?
             )`,
        )
        .bind(googleReservationId, workflowId, input.googleSubject),
    ]);
    return results[3]?.meta.changes === 1;
  } catch {
    return false;
  }
}

// This narrowly scoped server-only Better Auth capability resolves the
// existing Google association by verified `sub`, or atomically provisions an
// eligible new Reader before creating a session. `createAuthEndpoint.serverOnly`
// has no URL, is omitted from Better Auth's HTTP router/OpenAPI, and gives the
// standard cookie helper its real engine endpoint context. It is never added
// to the Administrator realm.
function googleReaderSessionPlugin(db: D1Database, registrationEnabled: boolean) {
  return {
    id: 'google-reader-session-internal',
    endpoints: {
      issueGoogleReaderSession: createAuthEndpoint.serverOnly(
        {
          method: 'POST',
          body: z
            .object({
              subject: z.string().min(1).max(255),
              email: z.email().max(254).nullable(),
              emailVerified: z.boolean(),
              hostedDomain: z.string().min(1).max(253).nullable(),
              sessionMode: z.enum(['cookie', 'jwt']).optional(),
            })
            .strict(),
        },
        async (ctx) => {
          const associations = await db
            .prepare(
              `SELECT reader.id AS id,
                      reader.role AS role,
                      reader.email_verified AS emailVerified,
                      COALESCE(access.state, 'active') AS accessState,
                      EXISTS (
                        SELECT 1 FROM reader_deletion_request AS deletion
                        WHERE deletion.user_id = reader.id
                          AND deletion.state IN ('pending_review', 'approved')
                      ) AS deletionBlocked
               FROM account AS google_account
               JOIN "user" AS reader ON reader.id = google_account.user_id
               LEFT JOIN reader_access_state AS access ON access.user_id = reader.id
               WHERE google_account.provider_id = 'google'
                  AND google_account.account_id = ?
                LIMIT 2`,
            )
            .bind(ctx.body.subject)
            .all<{
              id: string;
              role: string | null;
              emailVerified: number;
              accessState: string;
              deletionBlocked: number;
            }>();
          const association = associations.results[0];
          let identity;
          if (associations.results.length > 1) throw ctx.error('UNAUTHORIZED');
          if (association !== undefined) {
            if (
              association.role === 'admin' ||
              association.emailVerified !== 1 ||
              association.accessState !== 'active' ||
              association.deletionBlocked !== 0
            ) {
              throw ctx.error('UNAUTHORIZED');
            }
            identity = await ctx.context.internalAdapter.findUserById(association.id);
            if (!identity?.emailVerified) throw ctx.error('UNAUTHORIZED');
          } else {
            const email = ctx.body.email;
            if (email === null || !ctx.body.emailVerified) throw ctx.error('UNAUTHORIZED');
            const normalizedEmail = email.trim().toLowerCase();
            const mailboxDomain = normalizedEmail.split('@').at(-1);
            const authoritative =
              mailboxDomain === 'gmail.com' ||
              mailboxDomain === 'googlemail.com' ||
              (ctx.body.hostedDomain !== null && ctx.body.hostedDomain === mailboxDomain);
            const matchingReaders = await db
              .prepare(
                `SELECT reader.id AS id,
                        reader.role AS role,
                        reader.email_verified AS emailVerified,
                        COALESCE(access.state, 'active') AS accessState,
                        EXISTS (
                          SELECT 1 FROM reader_deletion_request AS deletion
                          WHERE deletion.user_id = reader.id
                            AND deletion.state IN ('pending_review', 'approved')
                        ) AS deletionBlocked
                 FROM "user" AS reader
                 LEFT JOIN reader_access_state AS access ON access.user_id = reader.id
                 WHERE lower(trim(reader.email)) = ?
                 LIMIT 2`,
              )
              .bind(normalizedEmail)
              .all<GoogleReaderMatch>();
            if (matchingReaders.results.length > 0) {
              if (
                matchingReaders.results.length !== 1 ||
                !authoritative ||
                !isEligibleGoogleReader(matchingReaders.results[0])
              ) {
                return ctx.json({ kind: 'account-exists' as const });
              }
              const matchedReader = matchingReaders.results[0];
              const linked = await linkGoogleIdentityToReader({
                db,
                readerId: matchedReader.id,
                email: normalizedEmail,
                googleSubject: ctx.body.subject,
              });
              if (!linked) return ctx.json({ kind: 'account-exists' as const });
              identity = await ctx.context.internalAdapter.findUserById(matchedReader.id);
              if (!identity?.emailVerified) throw ctx.error('UNAUTHORIZED');
            } else {
              if (!registrationEnabled) return ctx.json({ kind: 'registration-disabled' as const });
              const reservation = await db
                .prepare(
                  `SELECT 1 AS present FROM identity_reservation
                   WHERE kind = 'email' AND normalized_value = ? AND expires_at > ? LIMIT 1`,
                )
                .bind(normalizedEmail, Date.now())
                .first<{ present: number }>();
              if (reservation !== null) return ctx.json({ kind: 'account-exists' as const });

              const now = Date.now();
              const workflowId = crypto.randomUUID();
              const userId = crypto.randomUUID();
              const accountId = crypto.randomUUID();
              const eventId = crypto.randomUUID();
              const existing = await db
                .prepare('SELECT 1 AS present FROM "user" WHERE lower(email) = ? LIMIT 1')
                .bind(normalizedEmail)
                .first<{ present: number }>();
              if (existing !== null) return ctx.json({ kind: 'account-exists' as const });

              const createdAt = Math.floor(now / 1_000);
              try {
                await db.batch([
                  db.prepare('DELETE FROM identity_reservation WHERE expires_at <= ?').bind(now),
                  db
                    .prepare(
                      `INSERT INTO identity_reservation
                     (id, kind, realm, normalized_value, subject_id, workflow_id, created_at, expires_at)
                     VALUES (?, 'google-sub', 'reader', ?, ?, ?, ?, ?)`,
                    )
                    .bind(
                      crypto.randomUUID(),
                      ctx.body.subject,
                      userId,
                      workflowId,
                      now,
                      now + 15 * 60 * 1000,
                    ),
                  db
                    .prepare(
                      `INSERT INTO "user"
                     (id, name, email, email_verified, image, created_at, updated_at, role)
                     VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)`,
                    )
                    .bind(
                      userId,
                      normalizedEmail,
                      normalizedEmail,
                      authoritative ? 1 : 0,
                      createdAt,
                      createdAt,
                    ),
                  db
                    .prepare(
                      `INSERT INTO account
                     (id, account_id, provider_id, user_id, created_at, updated_at)
                     VALUES (?, ?, 'google', ?, ?, ?)`,
                    )
                    .bind(accountId, ctx.body.subject, userId, createdAt, createdAt),
                  db
                    .prepare(
                      `INSERT INTO identity_event
                        (id, version, type, occurred_at, actor_realm, actor_id, subject_realm, subject_id,
                         result, request_id, problem_code, metadata)
                        SELECT ?, 1, 'google-identity-linked', ?, 'reader', ?, 'reader', ?, 'success', ?, NULL,
                          '{"provider":"google","mode":"signup"}'
                        WHERE EXISTS (
                          SELECT 1 FROM account WHERE id = ? AND user_id = ? AND provider_id = 'google'
                        )`,
                    )
                    .bind(eventId, now, userId, userId, workflowId, accountId, userId),
                  db
                    .prepare(
                      `INSERT INTO identity_reservation
                     (id, kind, realm, normalized_value, subject_id, workflow_id, created_at, expires_at)
                     VALUES (?, 'email', 'reader', ?, ?, ?, ?, ?)`,
                    )
                    .bind(
                      crypto.randomUUID(),
                      normalizedEmail,
                      userId,
                      workflowId,
                      now,
                      now + 15 * 60 * 1000,
                    ),
                ]);
              } catch {
                return ctx.json({ kind: 'account-exists' as const });
              }
              identity = await ctx.context.internalAdapter.findUserById(userId);
              if (identity === null) throw ctx.error('INTERNAL_SERVER_ERROR');
              if (!authoritative) return ctx.json({ kind: 'verification-required' as const });
            }
          }
          const session = await ctx.context.internalAdapter.createSession(identity.id);
          if (ctx.body.sessionMode === 'jwt') {
            return ctx.json({
              kind: 'authenticated' as const,
              sessionId: session.id,
              userId: identity.id,
            });
          }
          await setSessionCookie(ctx, { session, user: identity });
          return ctx.json({ kind: 'authenticated' as const });
        },
      ),
    },
  };
}

// Administrator engine context. Its adapter sees only the Admin tables, and
// its plugin API is never mounted as a generic public router.
export function createAdministrationAuth(input: IdentityAuthInput) {
  return betterAuth({
    ...sharedOptions({ ...input, realm: 'administrator' }),
    plugins: [admin()],
  });
}

// Builds a request-scoped Better Auth instance with the asymmetric JWT/JWKS
// capability behind the Reader State contract (spec #195, ADR-0013). Used only by the
// application-owned POST /v1/auth/reader-state and GET /v1/auth/jwks operations;
// every other identity operation uses `createIdentityAuth` so no ambient
// token header or key provisioning can occur elsewhere. The engine auth
// router is never mounted; handlers reach this capability through `auth.api`
// only. The return type is intentionally inferred so the plugin endpoints
// (`getToken`, `getJwks`) flow to consumers with precise types.
export function createReaderStateAuth(input: ReaderStateAuthInput) {
  const readerState = input.readerState;
  return betterAuth({
    ...sharedOptions(input),
    plugins: [
      // Pinned engine JWT/JWKS capability behind the identity adapter. Its
      // default whole-user payload is replaced with the explicit
      // application-owned claims contract (opaque sub, configured iss/aud,
      // integer iat/exp, entitlements). The supported algorithm is fixed to
      // EdDSA/Ed25519 with durable D1-backed key ids as stable kids.
      // Ambient token headers stay disabled: issuance happens only through
      // the application-owned token operation.
      jwt({
        disableSettingJwtHeader: true,
        jwks: { keyPairConfig: { alg: 'EdDSA', crv: 'Ed25519' } },
        jwt: {
          issuer: readerState.issuer,
          audience: readerState.audience,
          expirationTime: `${readerState.ttlSeconds.toString()} seconds`,
          definePayload: ({ session }) => {
            const nowSeconds = Math.floor(Date.now() / 1000);
            const sessionExpirySeconds = Math.floor(session.expiresAt.getTime() / 1000);
            return {
              entitlements: [],
              iss: readerState.issuer,
              aud: readerState.audience,
              exp: capReaderStateExpirySeconds({
                nowSeconds,
                ttlSeconds: readerState.ttlSeconds,
                sessionExpirySeconds,
              }),
            };
          },
          getSubject: ({ user }) => user.id,
        },
      }),
    ],
  });
}

// Shared engine options for both builders. Plugin lists stay literal at each
// call site so endpoint inference keeps the precise plugin type.
function sharedOptions(input: IdentityAuthInput) {
  const {
    db,
    policy,
    mailer,
    secret,
    baseURL,
    verifyEmailActionURL,
    resetPasswordActionURL,
    background,
    schedule,
  } = input;
  const realm = input.realm ?? 'reader';
  const database = drizzle(db, {
    schema: realm === 'reader' ? identitySchema : adminIdentitySchema,
  });

  return {
    baseURL,
    secret,
    logger: createRedactingLogger(),
    database: drizzleAdapter(database, {
      provider: 'sqlite',
      schema: realm === 'reader' ? identitySchema : adminIdentitySchema,
    }),
    ...(realm === 'reader'
      ? {
          user: {
            additionalFields: {
              firstName: {
                type: 'string' as const,
                required: false as const,
                input: true as const,
              },
              lastName: { type: 'string' as const, required: false as const, input: true as const },
              birthDate: {
                type: 'string' as const,
                required: false as const,
                input: true as const,
              },
              phone: { type: 'string' as const, required: false as const, input: true as const },
            },
          },
        }
      : {}),
    // Realm-specific service cookies (ADR-0013/0014) are HttpOnly, SameSite=Lax,
    // host-only and scoped to their API path: Reader `/v1`, Administrator
    // `/v1/admin`. `secure` stays engine-derived from request HTTPS; domain
    // sharing remains disabled.
    advanced: {
      cookiePrefix: realm === 'reader' ? 'rch-reader' : 'rch-admin',
      cookies: {
        session_token: { attributes: { path: realm === 'reader' ? '/v1' : '/v1/admin' } },
        session_data: { attributes: { path: realm === 'reader' ? '/v1' : '/v1/admin' } },
        account_data: { attributes: { path: realm === 'reader' ? '/v1' : '/v1/admin' } },
        dont_remember: { attributes: { path: realm === 'reader' ? '/v1' : '/v1/admin' } },
        ...(realm === 'reader' ? { oauth_state: { attributes: { path: '/v1/auth/google' } } } : {}),
      },
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax' as const },
    },
    ...(realm === 'reader' ? { account: { storeStateStrategy: 'cookie' as const } } : {}),
    ...(realm === 'reader'
      ? {
          databaseHooks: {
            session: {
              create: {
                before: async (session: { userId: string }) => {
                  const rows = await drizzle(db, { schema: identitySchema })
                    .select({ role: identitySchema.user.role })
                    .from(identitySchema.user)
                    .where(eq(identitySchema.user.id, session.userId))
                    .limit(1);
                  if (rows[0]?.role === 'admin') return false;
                  const blocked = await db
                    .prepare(
                      `SELECT CASE WHEN EXISTS (
                         SELECT 1 FROM reader_access_state
                         WHERE user_id = ? AND state = 'disabled'
                       ) OR EXISTS (
                         SELECT 1 FROM reader_deletion_request
                         WHERE user_id = ? AND state IN ('pending_review', 'approved')
                       ) THEN 1 ELSE 0 END AS blocked`,
                    )
                    .bind(session.userId, session.userId)
                    .first<{ blocked: number }>();
                  return blocked?.blocked === 1 ? false : undefined;
                },
              },
            },
          },
        }
      : {
          databaseHooks: {
            session: {
              create: {
                before: async (session: { userId: string }) => {
                  const rows = await drizzle(db, { schema: adminIdentitySchema })
                    .select({ role: adminIdentitySchema.user.role })
                    .from(adminIdentitySchema.user)
                    .where(eq(adminIdentitySchema.user.id, session.userId))
                    .limit(1);
                  return rows[0]?.role === 'admin' ? undefined : false;
                },
              },
            },
          },
        }),
    emailAndPassword: {
      enabled: policy.emailPasswordEnabled,
      disableSignUp: !policy.registrationEnabled,
      requireEmailVerification: policy.requireEmailVerification,
      // Application-owned credential operations validate the live effective
      // policy before reaching Better Auth. Keep the engine's fixed bounds
      // permissive so a D1 override can both tighten and loosen deployment
      // policy without stale engine configuration narrowing the accepted set.
      minPasswordLength: 1,
      // Better Auth measures string length in UTF-16 code units while
      // Identity's policy counts Unicode code points. Keep the engine ceiling
      // permissive for any valid code-point length; Credential operations
      // enforce the precise configured maximum before invoking the engine.
      maxPasswordLength: 128,
      // Password recovery goes through the application-owned AuthMailer like
      // verification does; provider SDK/types stay inside adapters (ADR-0010).
      // Successful resets revoke existing sessions so previously issued
      // sessions cannot continue authenticating (ticket #12, ADR-0005).
      // The engine callback URL is an implementation detail (ticket #77): it
      // is never forwarded. Identity builds the user-facing reset action from
      // the configured consumer page (or the service-owned fallback route on
      // the request origin) plus the engine token.
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({
        user,
        token,
      }: {
        user: { email: string; role?: string };
        token: string;
      }) => {
        if (realm === 'reader' && (await isLegacyAdministratorInReaderRealm(db, user.email))) {
          return;
        }
        const url = buildAuthActionUrl({
          varName: 'AUTH_RESET_PASSWORD_ACTION_URL',
          configured: realm === 'reader' ? (resetPasswordActionURL ?? '') : '',
          requestOrigin: baseURL,
          fallbackPath:
            realm === 'reader' ? RESET_PASSWORD_ACTION_PATH : ADMIN_RESET_PASSWORD_ACTION_PATH,
          token,
        });
        const message = { to: user.email, url, token };
        if (schedule === undefined) background(mailer.sendPasswordResetEmail(message));
        else await schedule({ kind: 'password-recovery', message });
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: false,
      expiresIn: policy.emailVerificationTTLSeconds,
      // The engine verification callback URL never becomes public contract
      // (ticket #77): the user-facing action targets the configured consumer
      // page or the service-owned fallback route with the engine token as the
      // single `token` query parameter.
      sendVerificationEmail: async ({
        user,
        token,
        newEmail,
      }: {
        user: { email: string; role?: string };
        token: string;
        newEmail?: string;
      }) => {
        if (realm === 'reader' && (await isLegacyAdministratorInReaderRealm(db, user.email)))
          return;
        const verifiedClaims = await jwtVerify(token, new TextEncoder().encode(secret), {
          algorithms: ['HS256'],
        });
        const requestType = verifiedClaims.payload.requestType;
        const signedToken = await createEmailVerificationToken(
          secret,
          user.email,
          newEmail,
          policy.emailVerificationTTLSeconds,
          {
            ...(typeof requestType === 'string' ? { requestType } : {}),
            jti: crypto.randomUUID(),
          },
        );
        const targetEmail = normalizeVerificationTarget(newEmail ?? user.email);
        await reserveLatestVerificationToken({
          db,
          ...(realm === 'administrator' ? { realm } : {}),
          targetEmail,
          token: signedToken,
          expiresAt: new Date(Date.now() + policy.emailVerificationTTLSeconds * 1000),
        });
        const url = buildAuthActionUrl({
          varName: 'AUTH_VERIFY_EMAIL_ACTION_URL',
          configured: realm === 'reader' ? (verifyEmailActionURL ?? '') : '',
          requestOrigin: baseURL,
          fallbackPath:
            realm === 'reader' ? VERIFY_EMAIL_ACTION_PATH : ADMIN_VERIFY_EMAIL_ACTION_PATH,
          token: signedToken,
        });
        const message = {
          to: newEmail ?? user.email,
          url,
          token: signedToken,
        };
        if (schedule === undefined) background(mailer.sendVerificationEmail(message));
        else await schedule({ kind: 'email-verification', message });
      },
    },
  };
}
