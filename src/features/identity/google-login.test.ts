import { applyD1Migrations, env } from 'cloudflare:test';
import type { D1Migration } from 'cloudflare:test';
import { generateKeyPair, SignJWT } from 'jose';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import type { Env } from '../../env.js';
import { resolveAuthPolicy } from './policy.js';
import { createIdentityAuth } from './auth.js';
import { resolveAuthSecret } from './secret.js';
import type { JWTVerifyGetKey } from 'jose';
import type { R2Bucket } from '@cloudflare/workers-types';
import { InMemoryAuthMailer } from './mailer.js';
import { AdminReaderDetailSchema } from './contract.js';
import { seedAndLoginFixtureAdministrator } from '../../../test/fixtures/administrator.js';

const workerEnv = env as typeof env & { readonly FILES: R2Bucket };
const testMigrations = env.TEST_MIGRATIONS as D1Migration[];
const consumerOrigin = 'https://consumer.fixture.test';
const clientId = '1234567890-fixture.apps.googleusercontent.com';
const googleSubject = 'google-subject-fixture';
const readerId = 'reader-google-fixture';

const { privateKey, publicKey } = await generateKeyPair('RS256', { modulusLength: 2048 });
const localKeyResolver: JWTVerifyGetKey = () => publicKey;
const authMailer = new InMemoryAuthMailer();
const app = createApp({
  authMailer,
  googleCredentialKeyResolver: localKeyResolver,
});

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: workerEnv.DB,
    FILES: workerEnv.FILES,
    ENVIRONMENT: 'test',
    AUTH_REGISTRATION_ENABLED: 'true',
    AUTH_EMAIL_PASSWORD_ENABLED: 'true',
    AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
    AUTH_GOOGLE_ENABLED: 'true',
    AUTH_GOOGLE_CLIENT_ID: clientId,
    AUTH_CONSUMER_ORIGINS: consumerOrigin,
    ...overrides,
  };
}

function requestHeaders(cookie?: string): Headers {
  const headers = new Headers({
    origin: consumerOrigin,
    'content-type': 'application/json',
  });
  if (cookie !== undefined) {
    if (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(cookie)) headers.set('authorization', `Bearer ${cookie}`);
    else headers.set('cookie', cookie);
  }
  return headers;
}

async function accessTokenFrom(response: Response): Promise<string> {
  const body = (await response.clone().json()) as { readonly accessToken?: string };
  if (body.accessToken === undefined) throw new Error('Expected a Reader access token.');
  return body.accessToken;
}

async function signedGoogleCredential(input: {
  readonly nonce: string;
  readonly audience?: string;
  readonly issuer?: string;
  readonly subject?: string;
  readonly email?: string;
  readonly includeEmail?: boolean;
  readonly emailVerified?: boolean;
  readonly hostedDomain?: string;
  readonly expiresInSeconds?: number;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    nonce: input.nonce,
    ...(input.includeEmail === false ? {} : { email: input.email ?? 'google-reader@fixture.test' }),
    email_verified: input.emailVerified ?? true,
    ...(input.hostedDomain === undefined ? {} : { hd: input.hostedDomain }),
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' })
    .setIssuer(input.issuer ?? 'https://accounts.google.com')
    .setAudience(input.audience ?? clientId)
    .setSubject(input.subject ?? googleSubject)
    .setIssuedAt(now)
    .setExpirationTime(now + (input.expiresInSeconds ?? 300))
    .sign(privateKey);
}

async function issueNonce(): Promise<{ nonce: string; loginVerifier: string; response: Response }> {
  const response = await app.request(
    '/v1/auth/google/session/nonce',
    { method: 'POST', headers: requestHeaders(), body: JSON.stringify({}) },
    testEnv(),
  );
  const nonce = (await response.clone().json()) as { nonce: string; loginVerifier?: string };
  if (nonce.loginVerifier === undefined) throw new Error('Expected a client-held login verifier.');
  return { nonce: nonce.nonce, loginVerifier: nonce.loginVerifier, response };
}

async function submitGoogleCredential(
  attempt: { readonly nonce: string; readonly loginVerifier: string },
  credential: string,
  environment: Env = testEnv(),
): Promise<Response> {
  return app.request(
    '/v1/auth/google/session',
    {
      method: 'POST',
      headers: requestHeaders(),
      body: JSON.stringify({ credential, loginVerifier: attempt.loginVerifier }),
    },
    environment,
  );
}

async function bootstrapAdministratorCookie(): Promise<string> {
  const email = 'google-timestamp-admin@example.test';
  const post = async (path: string, body: unknown): Promise<Response> =>
    app.request(
      path,
      { method: 'POST', headers: requestHeaders(), body: JSON.stringify(body) },
      testEnv(),
    );
  const administrator = await seedAndLoginFixtureAdministrator({
    db: workerEnv.DB,
    name: 'Timestamp Admin',
    email,
    password: 'Correct-horse-41',
    login: () =>
      post('/v1/admin/auth/login', {
        email,
        password: 'Correct-horse-41',
      }),
  });
  return administrator.cookie;
}

async function expectAdminReaderDate(
  readerId: string,
  associationId: string,
  expectedTimeMs: number,
): Promise<void> {
  const administratorCookie = await bootstrapAdministratorCookie();
  const response = await app.request(
    `/v1/admin/users/${readerId}`,
    { headers: { cookie: administratorCookie } },
    testEnv(),
  );
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  const parsed = AdminReaderDetailSchema.safeParse(body);
  if (!parsed.success) throw new Error(`${parsed.error.message}; payload: ${JSON.stringify(body)}`);
  const googleIdentity = parsed.data.socialIdentities.find(
    (identity) => identity.associationId === associationId && identity.provider === 'google',
  );
  expect(googleIdentity).toBeDefined();
  expect(googleIdentity?.linkedAt).toMatch(/^\d{4}-/);
  expect(Math.abs(Date.parse(googleIdentity?.linkedAt ?? '') - expectedTimeMs)).toBeLessThan(
    60_000,
  );
}

async function seedLinkedReader(): Promise<void> {
  const now = Math.floor(Date.now() / 1_000);
  await workerEnv.DB.batch([
    workerEnv.DB.prepare(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role)
         VALUES (?, ?, ?, 1, ?, ?, 'user')`,
    ).bind(readerId, 'Google Reader Fixture', 'google-reader@fixture.test', now, now),
    workerEnv.DB.prepare(
      `INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
         VALUES (?, ?, 'google', ?, ?, ?)`,
    ).bind('a1e76524-5b3d-4e13-93b9-347bb9ade091', googleSubject, readerId, now, now),
  ]);
}

beforeAll(async () => {
  await applyD1Migrations(workerEnv.DB, testMigrations);
});

beforeEach(async () => {
  let cursor: string | undefined;
  for (;;) {
    const page = await workerEnv.FILES.list({
      prefix: 'account-photos/',
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (page.objects.length > 0) {
      await workerEnv.FILES.delete(page.objects.map(({ key }) => key));
    }
    if (!page.truncated) break;
    cursor = page.cursor;
  }
  await workerEnv.DB.batch([
    workerEnv.DB.prepare('DELETE FROM "admin_session"'),
    workerEnv.DB.prepare('DELETE FROM "admin_account"'),
    workerEnv.DB.prepare('DELETE FROM "admin_verification"'),
    workerEnv.DB.prepare('DELETE FROM "admin_email_verification_token"'),
    workerEnv.DB.prepare('DELETE FROM "admin_idempotency_record"'),
    workerEnv.DB.prepare('DELETE FROM "administrator_access_state"'),
    workerEnv.DB.prepare('DELETE FROM "admin_user"'),
    workerEnv.DB.prepare('DELETE FROM "admin_bootstrap_attempt"'),
    workerEnv.DB.prepare('DELETE FROM "admin_bootstrap_guard"'),
    workerEnv.DB.prepare('DELETE FROM identity_event'),
    workerEnv.DB.prepare('DELETE FROM reader_google_login_attempt'),
    workerEnv.DB.prepare('DELETE FROM identity_reservation'),
    workerEnv.DB.prepare('DELETE FROM session'),
    workerEnv.DB.prepare('DELETE FROM account'),
    workerEnv.DB.prepare('DELETE FROM "user"'),
  ]);
  await seedLinkedReader();
});

describe('Google Reader login HTTP contract', () => {
  it('erases and re-registers the same GIS identity through fresh HTTP credentials', async () => {
    const email = 'gis-erasure-reader@gmail.com';
    const subject = 'synthetic-gis-subject-erasure-reuse';
    const initialAttempt = await issueNonce();
    const initialCredential = await signedGoogleCredential({
      nonce: initialAttempt.nonce,
      subject,
      email,
    });
    const initialLogin = await submitGoogleCredential(initialAttempt, initialCredential);
    expect(initialLogin.status).toBe(200);
    const initialAccessToken = await accessTokenFrom(initialLogin);
    const initialMeResponse = await app.request(
      '/v1/me',
      { method: 'GET', headers: requestHeaders(initialAccessToken) },
      testEnv(),
    );
    expect(initialMeResponse.status).toBe(200);
    const initialMe = (await initialMeResponse.json()) as { id: string; email: string };
    expect(initialMe.email).toBe(email);
    await workerEnv.DB.prepare(
      `UPDATE "user" SET name = ?, phone = ?, first_name = ?, last_name = ? WHERE id = ?`,
    )
      .bind('Previous GIS personal data', '+1-555-0100', 'Previous', 'Identity', initialMe.id)
      .run();

    const administratorCookie = await bootstrapAdministratorCookie();
    const readerDetailResponse = await app.request(
      `/v1/admin/users/${initialMe.id}`,
      { method: 'GET', headers: requestHeaders(administratorCookie) },
      testEnv(),
    );
    expect(readerDetailResponse.status).toBe(200);
    const readerDetail = (await readerDetailResponse.json()) as { revision: number };
    const deletionRequestResponse = await app.request(
      `/v1/admin/users/${initialMe.id}/deletion-requests`,
      {
        method: 'POST',
        headers: new Headers({
          ...Object.fromEntries(requestHeaders(administratorCookie)),
          'if-match': `"${String(readerDetail.revision)}"`,
          'idempotency-key': 'gis-erasure-request-create',
        }),
        body: JSON.stringify({}),
      },
      testEnv(),
    );
    expect(deletionRequestResponse.status).toBe(201);
    const deletionRequest = (await deletionRequestResponse.json()) as { requestId: string };
    const eraseResponse = await app.request(
      `/v1/admin/users/${initialMe.id}/deletion-requests/${deletionRequest.requestId}/erase`,
      {
        method: 'POST',
        headers: new Headers({
          ...Object.fromEntries(requestHeaders(administratorCookie)),
          'if-match': '"1"',
          'idempotency-key': 'gis-erasure-confirmation',
        }),
        body: JSON.stringify({}),
      },
      testEnv(),
    );
    expect(eraseResponse.status).toBe(200);
    const oldSessionAfterErasure = await app.request(
      '/v1/me',
      { method: 'GET', headers: requestHeaders(initialAccessToken) },
      testEnv(),
    );
    expect(oldSessionAfterErasure.status).toBe(401);

    const replacementAttempt = await issueNonce();
    expect(replacementAttempt.nonce).not.toBe(initialAttempt.nonce);
    const replacementCredential = await signedGoogleCredential({
      nonce: replacementAttempt.nonce,
      subject,
      email,
    });
    const replacementLogin = await submitGoogleCredential(
      replacementAttempt,
      replacementCredential,
    );
    expect(replacementLogin.status).toBe(200);
    const replacementAccessToken = await accessTokenFrom(replacementLogin);
    const replacementMeResponse = await app.request(
      '/v1/me',
      { method: 'GET', headers: requestHeaders(replacementAccessToken) },
      testEnv(),
    );
    expect(replacementMeResponse.status).toBe(200);
    const replacementMe = (await replacementMeResponse.json()) as { id: string; email: string };
    expect(replacementMe.id).not.toBe(initialMe.id);
    expect(replacementMe.email).toBe(email);
    expect(
      await workerEnv.DB.prepare(
        `SELECT id, name, phone, first_name, last_name FROM "user" WHERE id = ?`,
      )
        .bind(replacementMe.id)
        .first(),
    ).toEqual({
      id: replacementMe.id,
      name: email,
      phone: null,
      first_name: null,
      last_name: null,
    });
    expect(
      await workerEnv.DB.prepare(
        `SELECT user_id FROM account WHERE provider_id = 'google' AND account_id = ?`,
      )
        .bind(subject)
        .first<{ user_id: string }>(),
    ).toEqual({ user_id: replacementMe.id });
  });

  it('creates a verified Gmail Reader and establishes the ordinary Reader session', async () => {
    await workerEnv.DB.batch([
      workerEnv.DB.prepare('DELETE FROM account'),
      workerEnv.DB.prepare('DELETE FROM "user"'),
    ]);
    const started = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: started.nonce,
      subject: 'new-gmail-google-subject',
      email: 'new.reader@gmail.com',
    });

    const signup = await app.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({ credential, loginVerifier: started.loginVerifier }),
      },
      testEnv(),
    );
    expect(
      await workerEnv.DB.prepare('SELECT id, email_verified FROM "user" WHERE email = ?')
        .bind('new.reader@gmail.com')
        .first(),
    ).not.toBeNull();
    expect(signup.status).toBe(200);
    const accessToken = await accessTokenFrom(signup);
    const signupPayload = (await signup.clone().json()) as {
      readonly accessToken?: unknown;
      readonly refreshToken?: unknown;
    };
    expect(typeof signupPayload.accessToken).toBe('string');
    expect(typeof signupPayload.refreshToken).toBe('string');

    const me = await app.request(
      '/v1/me',
      { method: 'GET', headers: requestHeaders(accessToken) },
      testEnv(),
    );
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      email: 'new.reader@gmail.com',
      emailVerified: true,
      realm: 'reader',
    });
    const storedDates = await workerEnv.DB.prepare(
      `SELECT user.id AS user_id, account.id AS association_id,
              user.created_at AS user_created_at, user.updated_at AS user_updated_at,
              account.created_at AS account_created_at, account.updated_at AS account_updated_at
       FROM user JOIN account ON account.user_id = user.id
       WHERE user.email = ? AND account.provider_id = 'google'`,
    )
      .bind('new.reader@gmail.com')
      .first<{
        user_id: string;
        association_id: string;
        user_created_at: number;
        user_updated_at: number;
        account_created_at: number;
        account_updated_at: number;
      }>();
    expect(storedDates).toBeDefined();
    expect(storedDates?.user_created_at).toBeGreaterThan(1_700_000_000);
    expect(storedDates?.user_created_at).toBeLessThan(2_000_000_000);
    expect(storedDates?.user_updated_at).toBeGreaterThan(1_700_000_000);
    expect(storedDates?.account_created_at).toBeGreaterThan(1_700_000_000);
    expect(storedDates?.account_updated_at).toBeLessThan(2_000_000_000);
    if (storedDates === null) throw new Error('Expected Google signup timestamp rows.');
    await expectAdminReaderDate(storedDates.user_id, storedDates.association_id, Date.now());
    const signupEvent = await workerEnv.DB.prepare(
      `SELECT type, actor_realm, actor_id, subject_id, metadata
       FROM identity_event WHERE subject_id = ? AND type = 'google-identity-linked'`,
    )
      .bind(storedDates.user_id)
      .first<{
        type: string;
        actor_realm: string;
        actor_id: string;
        subject_id: string;
        metadata: string;
      }>();
    expect(signupEvent).toMatchObject({
      type: 'google-identity-linked',
      actor_realm: 'reader',
      actor_id: storedDates.user_id,
      subject_id: storedDates.user_id,
      metadata: '{"provider":"google","mode":"signup"}',
    });
    expect(
      await workerEnv.DB.prepare(
        `SELECT COUNT(*) AS total FROM identity_event
         WHERE subject_id = ? AND type = 'google-identity-linked'`,
      )
        .bind(storedDates.user_id)
        .first<{ total: number }>(),
    ).toEqual({ total: 1 });
  });

  it('does not create an account when public registration is disabled', async () => {
    const attempt = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: attempt.nonce,
      subject: 'closed-registration-subject',
      email: 'closed.registration@gmail.com',
    });

    const response = await submitGoogleCredential(
      attempt,
      credential,
      testEnv({ AUTH_REGISTRATION_ENABLED: 'false' }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: 'registration-disabled' });
    expect(
      await workerEnv.DB.prepare('SELECT 1 FROM "user" WHERE email = ?')
        .bind('closed.registration@gmail.com')
        .first(),
    ).toBeNull();
  });

  it('does not link a new Google subject to an existing Reader email', async () => {
    const attempt = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: attempt.nonce,
      subject: 'different-google-subject',
      email: 'google-reader@fixture.test',
    });

    const response = await submitGoogleCredential(attempt, credential);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: 'account-exists' });
    expect(
      await workerEnv.DB.prepare(
        "SELECT 1 FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('different-google-subject')
        .first(),
    ).toBeNull();
    expect(
      await workerEnv.DB.prepare(
        `SELECT COUNT(*) AS total FROM identity_event
         WHERE subject_id = ? AND type = 'google-identity-linked'`,
      )
        .bind(readerId)
        .first<{ total: number }>(),
    ).toEqual({ total: 0 });
  });

  it('automatically links an authoritative verified Google email to the same eligible Reader', async () => {
    const email = 'auto-link.reader@gmail.com';
    await workerEnv.DB.prepare('UPDATE "user" SET email = ? WHERE id = ?')
      .bind(email, readerId)
      .run();
    const attempt = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: attempt.nonce,
      subject: 'auto-link-google-subject',
      email,
    });

    const response = await submitGoogleCredential(attempt, credential);

    expect(response.status).toBe(200);
    const responsePayload = (await response.json()) as {
      readonly kind?: unknown;
      readonly accessToken?: string;
      readonly refreshToken?: unknown;
    };
    expect(responsePayload.kind).toBe('authenticated');
    expect(typeof responsePayload.accessToken).toBe('string');
    expect(typeof responsePayload.refreshToken).toBe('string');
    const me = await app.request(
      '/v1/me',
      { method: 'GET', headers: requestHeaders(responsePayload.accessToken) },
      testEnv(),
    );
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ id: readerId, email });
    expect(
      await workerEnv.DB.prepare(
        "SELECT user_id FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('auto-link-google-subject')
        .first<{ user_id: string }>(),
    ).toEqual({ user_id: readerId });
    expect(
      await workerEnv.DB.prepare('SELECT COUNT(*) AS total FROM "user"').first<{ total: number }>(),
    ).toMatchObject({ total: 1 });
    const linkedAt = await workerEnv.DB.prepare(
      `SELECT account.id AS association_id, account.created_at AS linked_at,
              user.created_at AS user_created_at,
              user.updated_at AS user_updated_at
       FROM user JOIN account ON account.user_id = user.id
       WHERE user.id = ? AND account.provider_id = 'google' AND account.account_id = ?`,
    )
      .bind(readerId, 'auto-link-google-subject')
      .first<{
        association_id: string;
        linked_at: number;
        user_created_at: number;
        user_updated_at: number;
      }>();
    expect(linkedAt?.linked_at).toBeGreaterThan(1_700_000_000);
    expect(linkedAt?.linked_at).toBeLessThan(2_000_000_000);
    expect(linkedAt?.user_created_at).toBeLessThan(2_000_000_000);
    expect(linkedAt?.user_updated_at).toBeLessThan(2_000_000_000);
    await expectAdminReaderDate(readerId, linkedAt?.association_id ?? '', Date.now());
    expect(
      await workerEnv.DB.prepare(
        `SELECT metadata FROM identity_event WHERE subject_id = ? AND type = 'google-identity-linked'`,
      )
        .bind(readerId)
        .all<{ metadata: string }>(),
    ).toMatchObject({ results: [{ metadata: '{"provider":"google","mode":"auto-link"}' }] });
    const loginAgain = await issueNonce();
    const existingCredential = await signedGoogleCredential({
      nonce: loginAgain.nonce,
      subject: 'auto-link-google-subject',
      email,
    });
    expect((await submitGoogleCredential(loginAgain, existingCredential)).status).toBe(200);
    expect(
      await workerEnv.DB.prepare(
        `SELECT COUNT(*) AS total FROM identity_event
         WHERE subject_id = ? AND type = 'google-identity-linked'`,
      )
        .bind(readerId)
        .first<{ total: number }>(),
    ).toEqual({ total: 1 });
  });

  it('requires a token-validated hosted domain to auto-link a Workspace mailbox', async () => {
    const email = 'workspace.reader@workspace.example';
    await workerEnv.DB.prepare('UPDATE "user" SET email = ? WHERE id = ?')
      .bind(email, readerId)
      .run();
    const attempt = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: attempt.nonce,
      subject: 'workspace-auto-link-subject',
      email,
      hostedDomain: 'workspace.example',
    });

    const response = await submitGoogleCredential(attempt, credential);

    expect(response.status).toBe(200);
    const responseBody = (await response.clone().json()) as {
      readonly accessToken?: unknown;
      readonly refreshToken?: unknown;
    };
    expect(typeof responseBody.accessToken).toBe('string');
    expect(typeof responseBody.refreshToken).toBe('string');
    expect(
      await workerEnv.DB.prepare(
        "SELECT user_id FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('workspace-auto-link-subject')
        .first<{ user_id: string }>(),
    ).toEqual({ user_id: readerId });
  });

  it('does not auto-link a Workspace email when the credential has no matching hosted domain', async () => {
    const email = 'unconfirmed.reader@workspace.example';
    await workerEnv.DB.prepare('UPDATE "user" SET email = ? WHERE id = ?')
      .bind(email, readerId)
      .run();
    const attempt = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: attempt.nonce,
      subject: 'unconfirmed-workspace-subject',
      email,
    });

    const response = await submitGoogleCredential(attempt, credential);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: 'account-exists' });
    expect(
      await workerEnv.DB.prepare(
        "SELECT 1 FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('unconfirmed-workspace-subject')
        .first(),
    ).toBeNull();
  });

  it('does not auto-link a Reader whose local email is not verified', async () => {
    const email = 'local-unverified@gmail.com';
    await workerEnv.DB.prepare('UPDATE "user" SET email = ?, email_verified = 0 WHERE id = ?')
      .bind(email, readerId)
      .run();
    const attempt = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: attempt.nonce,
      subject: 'local-unverified-auto-link-subject',
      email,
    });

    const response = await submitGoogleCredential(attempt, credential);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: 'account-exists' });
    expect(
      await workerEnv.DB.prepare(
        "SELECT 1 FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('local-unverified-auto-link-subject')
        .first(),
    ).toBeNull();
  });

  it('does not auto-link a Reader whose access is disabled', async () => {
    const email = 'disabled-reader@gmail.com';
    await workerEnv.DB.prepare('UPDATE "user" SET email = ? WHERE id = ?')
      .bind(email, readerId)
      .run();
    await workerEnv.DB.prepare(
      `INSERT INTO reader_access_state (user_id, state, revision, updated_at)
       VALUES (?, 'disabled', 1, ?)`,
    )
      .bind(readerId, Date.now())
      .run();
    const attempt = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: attempt.nonce,
      subject: 'disabled-reader-auto-link-subject',
      email,
    });

    const response = await submitGoogleCredential(attempt, credential);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: 'account-exists' });
    expect(
      await workerEnv.DB.prepare(
        "SELECT 1 FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('disabled-reader-auto-link-subject')
        .first(),
    ).toBeNull();
  });

  it('does not auto-link a Reader with an active deletion request', async () => {
    const email = 'deletion-request-reader@gmail.com';
    const now = Date.now();
    await workerEnv.DB.prepare('UPDATE "user" SET email = ? WHERE id = ?')
      .bind(email, readerId)
      .run();
    await workerEnv.DB.prepare(
      `INSERT INTO reader_deletion_request
       (id, user_id, state, revision, previous_access_state, created_by, updated_by,
        created_at, updated_at)
       VALUES ('auto-link-deletion-fixture', ?, 'pending_review', 1, 'active',
         'fixture-admin', 'fixture-admin', ?, ?)`,
    )
      .bind(readerId, now, now)
      .run();
    const attempt = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: attempt.nonce,
      subject: 'deletion-request-auto-link-subject',
      email,
    });

    const response = await submitGoogleCredential(attempt, credential);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: 'account-exists' });
    expect(
      await workerEnv.DB.prepare(
        "SELECT 1 FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('deletion-request-auto-link-subject')
        .first(),
    ).toBeNull();
  });

  it('does not auto-link an email protected by an active Identity Reservation', async () => {
    const email = 'reserved.reader@gmail.com';
    const now = Date.now();
    await workerEnv.DB.prepare('UPDATE "user" SET email = ? WHERE id = ?')
      .bind(email, readerId)
      .run();
    await workerEnv.DB.prepare(
      `INSERT INTO identity_reservation
       (id, kind, realm, normalized_value, subject_id, workflow_id, created_at, expires_at)
       VALUES ('reserved-existing-reader-email', 'email', 'reader', ?, 'other-reader',
         'other-workflow', ?, ?)`,
    )
      .bind(email, now, now + 60_000)
      .run();
    const attempt = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: attempt.nonce,
      subject: 'reserved-reader-auto-link-subject',
      email,
    });

    const response = await submitGoogleCredential(attempt, credential);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: 'account-exists' });
    expect(
      await workerEnv.DB.prepare(
        "SELECT 1 FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('reserved-reader-auto-link-subject')
        .first(),
    ).toBeNull();
  });

  it('creates at most one Google association when the same sub auto-links concurrently', async () => {
    const email = 'concurrent-auto-link@gmail.com';
    await workerEnv.DB.prepare('UPDATE "user" SET email = ? WHERE id = ?')
      .bind(email, readerId)
      .run();
    const firstAttempt = await issueNonce();
    const secondAttempt = await issueNonce();
    const [firstCredential, secondCredential] = await Promise.all([
      signedGoogleCredential({
        nonce: firstAttempt.nonce,
        subject: 'concurrent-auto-link-subject',
        email,
      }),
      signedGoogleCredential({
        nonce: secondAttempt.nonce,
        subject: 'concurrent-auto-link-subject',
        email,
      }),
    ]);

    const responses = await Promise.all([
      submitGoogleCredential(firstAttempt, firstCredential),
      submitGoogleCredential(secondAttempt, secondCredential),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(
      await workerEnv.DB.prepare(
        "SELECT COUNT(*) AS total FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('concurrent-auto-link-subject')
        .first<{ total: number }>(),
    ).toMatchObject({ total: 1 });
    expect(
      await workerEnv.DB.prepare(
        `SELECT user_id FROM account WHERE provider_id = 'google' AND account_id = ?`,
      )
        .bind('concurrent-auto-link-subject')
        .first<{ user_id: string }>(),
    ).toEqual({ user_id: readerId });
    expect(
      await workerEnv.DB.prepare(
        `SELECT COUNT(*) AS total FROM identity_event
         WHERE subject_id = ? AND type = 'google-identity-linked'`,
      )
        .bind(readerId)
        .first<{ total: number }>(),
    ).toEqual({ total: 1 });
  });

  it('does not claim an email held by an active Identity Reservation', async () => {
    const email = 'reserved.signup@gmail.com';
    const now = Date.now();
    await workerEnv.DB.prepare(
      `INSERT INTO identity_reservation
       (id, kind, realm, normalized_value, subject_id, workflow_id, created_at, expires_at)
       VALUES ('google-signup-reservation-fixture', 'email', 'reader', ?, 'other-reader',
         'other-workflow', ?, ?)`,
    )
      .bind(email, now, now + 60_000)
      .run();
    const attempt = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: attempt.nonce,
      subject: 'reserved-google-subject',
      email,
    });

    const response = await submitGoogleCredential(attempt, credential);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: 'account-exists' });
    expect(
      await workerEnv.DB.prepare('SELECT 1 FROM "user" WHERE email = ?').bind(email).first(),
    ).toBeNull();
  });

  it('rejects unverified email claims when the Google subject is not already linked', async () => {
    const attempt = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: attempt.nonce,
      subject: 'unverified-google-subject',
      email: 'unverified.reader@gmail.com',
      emailVerified: false,
    });

    const response = await submitGoogleCredential(attempt, credential);

    expect(response.status).toBe(401);
    expect(
      await workerEnv.DB.prepare('SELECT 1 FROM "user" WHERE email = ?')
        .bind('unverified.reader@gmail.com')
        .first(),
    ).toBeNull();
  });

  it('serializes simultaneous signup attempts for the same email and Google subject', async () => {
    const firstAttempt = await issueNonce();
    const secondAttempt = await issueNonce();
    const email = 'concurrent.reader@gmail.com';
    const [firstCredential, secondCredential] = await Promise.all([
      signedGoogleCredential({
        nonce: firstAttempt.nonce,
        subject: 'concurrent-google-sub',
        email,
      }),
      signedGoogleCredential({
        nonce: secondAttempt.nonce,
        subject: 'concurrent-google-sub',
        email,
      }),
    ]);

    const responses = await Promise.all([
      submitGoogleCredential(firstAttempt, firstCredential),
      submitGoogleCredential(secondAttempt, secondCredential),
    ]);

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const results = await Promise.all(responses.map((response) => response.json()));
    expect(
      results.filter((result) => (result as { kind?: string }).kind === 'authenticated'),
    ).toHaveLength(1);
    expect(
      results.filter((result) => (result as { kind?: string }).kind === 'account-exists'),
    ).toHaveLength(1);
    expect(
      await workerEnv.DB.prepare('SELECT COUNT(*) AS total FROM "user" WHERE email = ?')
        .bind(email)
        .first<{ total: number }>(),
    ).toMatchObject({ total: 1 });
  });

  it('keeps Google disabled and omits its public client ID unless enabled', async () => {
    const disabledEnv = testEnv({ AUTH_GOOGLE_ENABLED: 'false', AUTH_GOOGLE_CLIENT_ID: '' });
    const config = await app.request('/v1/auth/config', { method: 'GET' }, disabledEnv);
    expect(config.status).toBe(200);
    expect(await config.json()).toMatchObject({ googleLogin: { enabled: false } });

    const nonce = await app.request(
      '/v1/auth/google/session/nonce',
      { method: 'POST', headers: requestHeaders(), body: JSON.stringify({}) },
      disabledEnv,
    );
    expect(nonce.status).toBe(404);
    expect(nonce.headers.get('set-cookie')).toBeNull();
  });

  it('uses one browser-bound nonce flow to establish the normal Reader session through /v1/me', async () => {
    const started = await issueNonce();
    expect(started.response.status).toBe(200);
    expect(started.response.headers.getSetCookie()).toEqual([]);
    expect(started.loginVerifier).toMatch(/^[a-f0-9]{64}$/);

    const credential = await signedGoogleCredential({ nonce: started.nonce });
    const login = await app.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({ credential, loginVerifier: started.loginVerifier }),
      },
      testEnv(),
    );
    expect(login.status).toBe(200);
    const accessToken = await accessTokenFrom(login);
    const loginBody = (await login.clone().json()) as { readonly refreshToken?: unknown };
    expect(loginBody.refreshToken).toMatch(/^[a-f0-9]{64}$/);
    expect(login.headers.getSetCookie()).toEqual([]);

    const me = await app.request(
      '/v1/me',
      { method: 'GET', headers: requestHeaders(accessToken) },
      testEnv(),
    );
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ id: readerId, email: 'google-reader@fixture.test' });
  });

  it('keeps linked-sub login independent of email claims', async () => {
    const started = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: started.nonce,
      email: undefined,
      includeEmail: false,
      emailVerified: false,
    });
    const login = await app.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({ credential, loginVerifier: started.loginVerifier }),
      },
      testEnv(),
    );

    expect(login.status).toBe(200);
    expect(await accessTokenFrom(login)).toMatch(/^eyJ/);
  });

  it('keeps an existing sub association on its original Reader instead of matching by email', async () => {
    const existingOwnerId = 'google-sub-existing-owner';
    const matchingEmail = 'different-reader@gmail.com';
    const existingOwnerEmail = 'google-sub-owner@gmail.com';
    const now = Date.now();
    await workerEnv.DB.prepare('UPDATE "user" SET email = ? WHERE id = ?')
      .bind(matchingEmail, readerId)
      .run();
    await workerEnv.DB.batch([
      workerEnv.DB.prepare(
        `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role)
         VALUES (?, 'Existing Google Owner', ?, 1, ?, ?, 'user')`,
      ).bind(existingOwnerId, existingOwnerEmail, now, now),
      workerEnv.DB.prepare(
        `INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
         VALUES (?, 'preexisting-owned-sub', 'google', ?, ?, ?)`,
      ).bind('preexisting-owned-google-account', existingOwnerId, now, now),
    ]);
    const attempt = await issueNonce();
    const credential = await signedGoogleCredential({
      nonce: attempt.nonce,
      subject: 'preexisting-owned-sub',
      email: matchingEmail,
    });

    const response = await submitGoogleCredential(attempt, credential);

    expect(response.status).toBe(200);
    const me = await app.request(
      '/v1/me',
      { method: 'GET', headers: requestHeaders(await accessTokenFrom(response)) },
      testEnv(),
    );
    expect(await me.json()).toMatchObject({ id: existingOwnerId, email: existingOwnerEmail });
    expect(
      await workerEnv.DB.prepare(
        "SELECT user_id FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('preexisting-owned-sub')
        .first<{ user_id: string }>(),
    ).toEqual({ user_id: existingOwnerId });
    expect(
      await workerEnv.DB.prepare('SELECT COUNT(*) AS total FROM "user"').first<{ total: number }>(),
    ).toMatchObject({ total: 2 });
  });

  it('rejects nonce reuse and requires local verification for non-authoritative new mailboxes', async () => {
    const started = await issueNonce();
    const credential = await signedGoogleCredential({ nonce: started.nonce });
    const first = await app.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({ credential, loginVerifier: started.loginVerifier }),
      },
      testEnv(),
    );
    expect(first.status).toBe(200);

    const replay = await app.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({ credential, loginVerifier: started.loginVerifier }),
      },
      testEnv(),
    );
    expect(replay.status).toBe(401);

    const second = await issueNonce();
    const unlinkedCredential = await signedGoogleCredential({
      nonce: second.nonce,
      subject: 'subject-not-linked',
      email: 'external-reader@fixture.test',
    });
    const unlinked = await app.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({
          credential: unlinkedCredential,
          loginVerifier: second.loginVerifier,
        }),
      },
      testEnv(),
    );
    expect(unlinked.status).toBe(200);
    expect(await unlinked.json()).toEqual({ kind: 'verification-required' });
    expect(
      await workerEnv.DB.prepare('SELECT COUNT(*) AS total FROM "user"').first<{ total: number }>(),
    ).toMatchObject({ total: 2 });
    expect(
      await workerEnv.DB.prepare('SELECT email_verified AS verified FROM "user" WHERE email = ?')
        .bind('external-reader@fixture.test')
        .first<{ verified: number }>(),
    ).toMatchObject({ verified: 0 });
    expect(authMailer.sent.at(-1)?.to).toBe('external-reader@fixture.test');
    expect(
      await workerEnv.DB.prepare('SELECT COUNT(*) AS total FROM session').first<{
        total: number;
      }>(),
    ).toMatchObject({ total: 1 });

    const verificationToken = authMailer.sent.at(-1)?.token;
    expect(verificationToken).toBeDefined();
    const verification = await app.request(
      '/v1/auth/verify-email',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({ token: verificationToken }),
      },
      testEnv(),
    );
    expect(verification.status).toBe(200);
    const verifiedLoginAttempt = await issueNonce();
    const verifiedLoginCredential = await signedGoogleCredential({
      nonce: verifiedLoginAttempt.nonce,
      subject: 'subject-not-linked',
      email: 'external-reader@fixture.test',
    });
    const verifiedLogin = await submitGoogleCredential(
      verifiedLoginAttempt,
      verifiedLoginCredential,
    );
    expect(verifiedLogin.status).toBe(200);
    const verifiedLoginBody = (await verifiedLogin.json()) as {
      readonly accessToken?: unknown;
      readonly refreshToken?: unknown;
    };
    expect(typeof verifiedLoginBody.accessToken).toBe('string');
    expect(typeof verifiedLoginBody.refreshToken).toBe('string');
  });

  it('rejects Administrator identities and ambiguous duplicate Google associations', async () => {
    await workerEnv.DB.prepare('UPDATE "user" SET role = \'admin\' WHERE id = ?')
      .bind(readerId)
      .run();
    const administratorAttempt = await issueNonce();
    const administratorCredential = await signedGoogleCredential({
      nonce: administratorAttempt.nonce,
    });
    const administratorLogin = await app.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({
          credential: administratorCredential,
          loginVerifier: administratorAttempt.loginVerifier,
        }),
      },
      testEnv(),
    );
    expect(administratorLogin.status).toBe(401);

    const now = Math.floor(Date.now() / 1_000);
    await workerEnv.DB.batch([
      workerEnv.DB.prepare('UPDATE "user" SET role = \'user\' WHERE id = ?').bind(readerId),
      workerEnv.DB.prepare(
        `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role)
           VALUES ('reader-google-duplicate', 'Duplicate Reader', 'duplicate@fixture.test', 1, ?, ?, 'user')`,
      ).bind(now, now),
      workerEnv.DB.prepare(
        `INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
           VALUES ('google-account-duplicate', ?, 'google', 'reader-google-duplicate', ?, ?)`,
      ).bind(googleSubject, now, now),
    ]);
    const ambiguousAttempt = await issueNonce();
    const ambiguousCredential = await signedGoogleCredential({ nonce: ambiguousAttempt.nonce });
    const ambiguousLogin = await app.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({
          credential: ambiguousCredential,
          loginVerifier: ambiguousAttempt.loginVerifier,
        }),
      },
      testEnv(),
    );
    expect(ambiguousLogin.status).toBe(401);
    expect(
      await workerEnv.DB.prepare('SELECT COUNT(*) AS total FROM session').first<{
        total: number;
      }>(),
    ).toMatchObject({ total: 0 });
  });

  it('rejects incorrect audience, issuer, signature, or browser binding', async () => {
    const started = await issueNonce();
    const variants = [
      await signedGoogleCredential({ nonce: started.nonce, audience: 'another-client' }),
      await signedGoogleCredential({ nonce: started.nonce, issuer: 'https://attacker.test' }),
      await signedGoogleCredential({ nonce: 'wrong-nonce' }),
      await signedGoogleCredential({ nonce: started.nonce, expiresInSeconds: -10 }),
    ];
    for (const credential of variants) {
      const response = await app.request(
        '/v1/auth/google/session',
        {
          method: 'POST',
          headers: requestHeaders(),
          body: JSON.stringify({ credential, loginVerifier: started.loginVerifier }),
        },
        testEnv(),
      );
      expect(response.status).toBe(401);
    }
    const wrongKeyApp = createApp({
      authMailer: new InMemoryAuthMailer(),
      googleCredentialKeyResolver: async () => (await generateKeyPair('RS256')).publicKey,
    });
    const badSignature = await signedGoogleCredential({ nonce: started.nonce });
    const response = await wrongKeyApp.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({ credential: badSignature, loginVerifier: started.loginVerifier }),
      },
      testEnv(),
    );
    expect(response.status).toBe(401);

    const otherBrowser = await issueNonce();
    const validCredential = await signedGoogleCredential({ nonce: otherBrowser.nonce });
    const mismatchedBrowser = await app.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({ credential: validCredential, loginVerifier: started.loginVerifier }),
      },
      testEnv(),
    );
    expect(mismatchedBrowser.status).toBe(401);

    const expiredAttempt = await issueNonce();
    await workerEnv.DB.prepare('UPDATE reader_google_login_attempt SET expires_at = 0').run();
    const expiredNonceCredential = await signedGoogleCredential({ nonce: expiredAttempt.nonce });
    const expiredNonce = await app.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({
          credential: expiredNonceCredential,
          loginVerifier: expiredAttempt.loginVerifier,
        }),
      },
      testEnv(),
    );
    expect(expiredNonce.status).toBe(401);
  });

  it('rejects an unapproved request origin before issuing a browser nonce', async () => {
    const response = await app.request(
      '/v1/auth/google/session/nonce',
      {
        method: 'POST',
        headers: { origin: 'https://unapproved.fixture.test', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
      testEnv(),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('publishes the Reader JWT Google flow without exposing the server-only session operation', async () => {
    const directEnginePath = await app.request(
      '/api/auth/issueGoogleReaderSession',
      {
        method: 'POST',
        headers: requestHeaders(),
        body: JSON.stringify({ subject: googleSubject }),
      },
      testEnv(),
    );
    expect(directEnginePath.status).toBe(404);

    const authEnv = testEnv();
    const auth = createIdentityAuth({
      db: workerEnv.DB,
      policy: resolveAuthPolicy(authEnv),
      mailer: new InMemoryAuthMailer(),
      secret: resolveAuthSecret(authEnv),
      baseURL: 'https://identity.fixture.test',
      background: () => undefined,
    });
    const engineRequest = await auth.handler(
      new Request('https://identity.fixture.test/api/auth/issueGoogleReaderSession', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subject: googleSubject }),
      }),
    );
    expect(engineRequest.status).toBe(404);

    const openApi = await app.request('/v1/openapi.json', { method: 'GET' }, testEnv());
    const document = (await openApi.json()) as { paths: Record<string, unknown> };
    expect(Object.keys(document.paths)).toContain('/v1/auth/google/session');
    expect(Object.keys(document.paths)).toContain('/v1/auth/google/session/nonce');
    expect(JSON.stringify(document.paths)).not.toContain('issueGoogleReaderSession');
  });
});
