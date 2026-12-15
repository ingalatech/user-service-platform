import { applyD1Migrations, env } from 'cloudflare:test';
import type { D1Migration } from 'cloudflare:test';
import { generateKeyPair, SignJWT, type JWTVerifyGetKey } from 'jose';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import type { Env } from '../../env.js';
import { InMemoryAuthMailer } from './mailer.js';

const workerEnv = env;
const migrations = env.TEST_MIGRATIONS as D1Migration[];
const consumerOrigin = 'https://consumer.fixture.test';
const clientId = '1234567890-fixture.apps.googleusercontent.com';
const primaryReaderId = 'google-link-primary-reader';
const secondReaderId = 'google-link-second-reader';
const primaryGoogleSub = 'google-link-primary-sub';
const secondGoogleSub = 'google-link-second-sub';
const { privateKey, publicKey } = await generateKeyPair('RS256', { modulusLength: 2048 });
const keyResolver: JWTVerifyGetKey = () => publicKey;
const authMailer = new InMemoryAuthMailer();
const app = createApp({ authMailer, googleCredentialKeyResolver: keyResolver });

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: workerEnv.DB,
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

function headers(accessToken?: string): Headers {
  const result = new Headers({
    origin: consumerOrigin,
    'content-type': 'application/json',
  });
  if (accessToken !== undefined) result.set('authorization', `Bearer ${accessToken}`);
  return result;
}

async function signCredential(input: {
  readonly nonce: string;
  readonly subject: string;
  readonly email?: string;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    nonce: input.nonce,
    email: input.email ?? 'different-google-mailbox@fixture.test',
    email_verified: true,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'google-link-fixture-key' })
    .setIssuer('https://accounts.google.com')
    .setAudience(clientId)
    .setSubject(input.subject)
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(privateKey);
}

async function beginLogin(
  subject: string,
): Promise<{ readonly cookie: string; readonly nonce: string }> {
  const started = await app.request(
    '/v1/auth/google/session/nonce',
    { method: 'POST', headers: headers(), body: '{}' },
    testEnv(),
  );
  const nonceBody = (await started.json()) as {
    readonly nonce: string;
    readonly loginVerifier: string;
  };
  const credential = await signCredential({ nonce: nonceBody.nonce, subject });
  const login = await app.request(
    '/v1/auth/google/session',
    {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ credential, loginVerifier: nonceBody.loginVerifier }),
    },
    testEnv(),
  );
  const tokens = (await login.json()) as { readonly accessToken: string; readonly kind: string };
  if (login.status !== 200 || tokens.kind !== 'authenticated')
    throw new Error('Expected a Reader JWT session.');
  return { cookie: tokens.accessToken, nonce: nonceBody.nonce };
}

async function beginLink(readerCookie: string): Promise<{
  readonly cookie: string;
  readonly nonce: string;
  readonly linkVerifier: string;
  readonly response: Response;
}> {
  const response = await app.request(
    '/v1/auth/google/link/nonce',
    { method: 'POST', headers: headers(readerCookie), body: '{}' },
    testEnv(),
  );
  const value = (await response.clone().json()) as {
    readonly nonce?: string;
    readonly linkVerifier?: string;
  };
  return {
    cookie: readerCookie,
    nonce: value.nonce ?? '',
    linkVerifier: value.linkVerifier ?? '',
    response,
  };
}

async function finishLink(
  started: {
    readonly cookie: string;
    readonly nonce: string;
    readonly linkVerifier: string;
  },
  subject: string,
  environment: Env = testEnv(),
): Promise<Response> {
  const credential = await signCredential({ nonce: started.nonce, subject });
  return app.request(
    '/v1/auth/google/link',
    {
      method: 'POST',
      headers: headers(started.cookie),
      body: JSON.stringify({ credential, linkVerifier: started.linkVerifier }),
    },
    environment,
  );
}

async function seedReaders(): Promise<void> {
  const now = Math.floor(Date.now() / 1_000);
  await workerEnv.DB.batch([
    workerEnv.DB.prepare('DELETE FROM identity_event'),
    workerEnv.DB.prepare(
      `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role)
       VALUES (?, 'Primary Reader', 'primary-reader@fixture.test', 1, ?, ?, 'user'),
              (?, 'Second Reader', 'second-reader@fixture.test', 1, ?, ?, 'user')`,
    ).bind(primaryReaderId, now, now, secondReaderId, now, now),
    workerEnv.DB.prepare(
      `INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
       VALUES ('google-link-primary-account', ?, 'google', ?, ?, ?),
              ('google-link-second-account', ?, 'google', ?, ?, ?)`,
    ).bind(primaryGoogleSub, primaryReaderId, now, now, secondGoogleSub, secondReaderId, now, now),
  ]);
}

beforeAll(async () => {
  await applyD1Migrations(workerEnv.DB, migrations);
});

beforeEach(async () => {
  await workerEnv.DB.batch([
    workerEnv.DB.prepare('DELETE FROM reader_google_link_attempt'),
    workerEnv.DB.prepare('DELETE FROM reader_google_login_attempt'),
    workerEnv.DB.prepare('DELETE FROM identity_reservation'),
    workerEnv.DB.prepare('DELETE FROM reader_deletion_request'),
    workerEnv.DB.prepare('DELETE FROM reader_access_state'),
    workerEnv.DB.prepare('DELETE FROM session'),
    workerEnv.DB.prepare('DELETE FROM account'),
    workerEnv.DB.prepare('DELETE FROM "user"'),
  ]);
  authMailer.clear();
  await seedReaders();
});

describe('Google Reader explicit-link HTTP contract', () => {
  it('links the Google subject to the confirmed Reader without changing that Reader or its existing method', async () => {
    const readerSession = await beginLogin(primaryGoogleSub);
    const started = await beginLink(readerSession.cookie);
    expect(started.response.status).toBe(200);
    expect(started.response.headers.get('cache-control')).toBe('private, no-store');

    const response = await finishLink(started, 'new-explicit-google-sub');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: 'linked' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(
      await workerEnv.DB.prepare(
        "SELECT user_id FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('new-explicit-google-sub')
        .first<{ user_id: string }>(),
    ).toEqual({ user_id: primaryReaderId });
    expect(
      await workerEnv.DB.prepare('SELECT id,email FROM "user" WHERE id = ?')
        .bind(primaryReaderId)
        .first(),
    ).toEqual({ id: primaryReaderId, email: 'primary-reader@fixture.test' });
    expect(
      await workerEnv.DB.prepare('SELECT count(*) AS total FROM account WHERE user_id = ?')
        .bind(primaryReaderId)
        .first(),
    ).toEqual({ total: 2 });
    expect(
      await workerEnv.DB.prepare(
        `SELECT type, actor_realm, actor_id, metadata FROM identity_event
         WHERE subject_id = ? AND type = 'google-identity-linked'`,
      )
        .bind(primaryReaderId)
        .all<{ type: string; actor_realm: string; actor_id: string; metadata: string }>(),
    ).toMatchObject({
      results: [
        {
          type: 'google-identity-linked',
          actor_realm: 'reader',
          actor_id: primaryReaderId,
          metadata: '{"provider":"google","mode":"explicit"}',
        },
      ],
    });
    expect(
      await workerEnv.DB.prepare(
        `SELECT COUNT(*) AS total FROM identity_event
         WHERE subject_id = ? AND type = 'google-identity-linked'`,
      )
        .bind(primaryReaderId)
        .first<{ total: number }>(),
    ).toEqual({ total: 1 });

    const me = await app.request('/v1/me', { headers: headers(readerSession.cookie) }, testEnv());
    expect(me.status).toBe(200);

    const replay = await finishLink(started, 'new-explicit-google-sub');
    expect(replay.status).toBe(401);
  });

  it('rolls back a new association when its Google-linked activity event cannot be committed', async () => {
    const readerSession = await beginLogin(primaryGoogleSub);
    const started = await beginLink(readerSession.cookie);
    await workerEnv.DB.prepare(
      `CREATE TRIGGER reject_google_link_activity
       BEFORE INSERT ON identity_event
       WHEN NEW.type = 'google-identity-linked'
       BEGIN SELECT RAISE(ABORT, 'fixture event rejection'); END`,
    ).run();
    try {
      const response = await finishLink(started, 'atomic-google-link-sub');
      expect(response.status).toBe(500);
      expect(
        await workerEnv.DB.prepare(
          "SELECT 1 FROM account WHERE provider_id = 'google' AND account_id = 'atomic-google-link-sub'",
        ).first(),
      ).toBeNull();
      expect(
        await workerEnv.DB.prepare(
          "SELECT 1 FROM identity_event WHERE type = 'google-identity-linked' AND subject_id = ?",
        )
          .bind(primaryReaderId)
          .first(),
      ).toBeNull();
    } finally {
      await workerEnv.DB.prepare('DROP TRIGGER reject_google_link_activity').run();
    }
  });

  it('will not complete an intent from a different session for the same Reader', async () => {
    const firstSession = await beginLogin(primaryGoogleSub);
    const secondSession = await beginLogin(primaryGoogleSub);
    const started = await beginLink(firstSession.cookie);
    const changedSessionAttempt = {
      cookie: secondSession.cookie,
      nonce: started.nonce,
      linkVerifier: started.linkVerifier,
    };

    const response = await finishLink(changedSessionAttempt, 'session-swap-google-sub');

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'unauthenticated' });
    expect(
      await workerEnv.DB.prepare(
        "SELECT 1 FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('session-swap-google-sub')
        .first(),
    ).toBeNull();
  });

  it('rejects a Google identity already associated with another Reader without disclosing that Reader', async () => {
    const session = await beginLogin(primaryGoogleSub);
    const started = await beginLink(session.cookie);

    const response = await finishLink(started, secondGoogleSub);
    const body = await response.text();

    expect(response.status).toBe(409);
    expect(body).toContain('google-identity-unavailable');
    expect(body).not.toContain(secondReaderId);
    expect(body).not.toContain('second-reader@fixture.test');
    expect(body).not.toContain(secondGoogleSub);
    expect(
      await workerEnv.DB.prepare(
        "SELECT user_id FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind(secondGoogleSub)
        .first<{ user_id: string }>(),
    ).toEqual({ user_id: secondReaderId });
  });

  it('reports the current Reader identity as already linked without inserting a duplicate', async () => {
    const session = await beginLogin(primaryGoogleSub);
    const started = await beginLink(session.cookie);

    const response = await finishLink(started, primaryGoogleSub);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: 'already-linked' });
    expect(
      await workerEnv.DB.prepare(
        "SELECT count(*) AS total FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind(primaryGoogleSub)
        .first(),
    ).toEqual({ total: 1 });
  });

  it('atomically lets only one Reader claim the same Google subject under concurrent intents', async () => {
    const [primarySession, secondSession] = await Promise.all([
      beginLogin(primaryGoogleSub),
      beginLogin(secondGoogleSub),
    ]);
    const [primaryIntent, secondIntent] = await Promise.all([
      beginLink(primarySession.cookie),
      beginLink(secondSession.cookie),
    ]);

    const responses = await Promise.all([
      finishLink(primaryIntent, 'concurrent-explicit-google-sub'),
      finishLink(secondIntent, 'concurrent-explicit-google-sub'),
    ]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(
      await workerEnv.DB.prepare(
        "SELECT count(*) AS total FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('concurrent-explicit-google-sub')
        .first(),
    ).toEqual({ total: 1 });
    const association = await workerEnv.DB.prepare(
      "SELECT user_id FROM account WHERE provider_id = 'google' AND account_id = ?",
    )
      .bind('concurrent-explicit-google-sub')
      .first<{ user_id: string }>();
    expect([primaryReaderId, secondReaderId]).toContain(association?.user_id);
  });

  it('rejects a subject protected by another active Identity Reservation', async () => {
    const session = await beginLogin(primaryGoogleSub);
    const started = await beginLink(session.cookie);
    const now = Date.now();
    await workerEnv.DB.prepare(
      `INSERT INTO identity_reservation
       (id, kind, realm, normalized_value, subject_id, workflow_id, created_at, expires_at)
       VALUES ('google-link-conflicting-reservation', 'google-sub', 'reader', ?, ?, ?, ?, ?)`,
    )
      .bind('reserved-google-sub', secondReaderId, 'other-workflow', now, now + 60_000)
      .run();

    const response = await finishLink(started, 'reserved-google-sub');

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'google-identity-unavailable' });
    expect(
      await workerEnv.DB.prepare('SELECT count(*) AS total FROM account WHERE account_id = ?')
        .bind('reserved-google-sub')
        .first(),
    ).toEqual({ total: 0 });
  });

  it('consumes an intent without linking if access is disabled before confirmation', async () => {
    const session = await beginLogin(primaryGoogleSub);
    const started = await beginLink(session.cookie);
    await workerEnv.DB.prepare(
      `INSERT INTO reader_access_state (user_id, state, revision, updated_at)
       VALUES (?, 'disabled', 2, ?)`,
    )
      .bind(primaryReaderId, Date.now())
      .run();

    const response = await finishLink(started, 'disabled-google-sub');

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'unauthenticated' });
    expect(
      await workerEnv.DB.prepare('SELECT 1 FROM account WHERE account_id = ?')
        .bind('disabled-google-sub')
        .first(),
    ).toBeNull();
  });

  it('does not create a link intent for a Reader with an active deletion request', async () => {
    const session = await beginLogin(primaryGoogleSub);
    const now = Date.now();
    await workerEnv.DB.prepare(
      `INSERT INTO reader_deletion_request
       (id, user_id, state, revision, previous_access_state, created_by, updated_by,
        created_at, updated_at)
       VALUES ('google-link-active-deletion', ?, 'pending_review', 1, 'active',
         'fixture-admin', 'fixture-admin', ?, ?)`,
    )
      .bind(primaryReaderId, now, now)
      .run();

    const response = await app.request(
      '/v1/auth/google/link/nonce',
      { method: 'POST', headers: headers(session.cookie), body: '{}' },
      testEnv(),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'unauthenticated' });
  });

  it('rejects an expired one-time link intent', async () => {
    const session = await beginLogin(primaryGoogleSub);
    const started = await beginLink(session.cookie);
    await workerEnv.DB.prepare(
      'UPDATE reader_google_link_attempt SET expires_at = ? WHERE reader_id = ?',
    )
      .bind(Date.now() - 1, primaryReaderId)
      .run();

    const response = await finishLink(started, 'expired-google-link-sub');

    expect(response.status).toBe(401);
    expect(
      await workerEnv.DB.prepare(
        "SELECT 1 FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind('expired-google-link-sub')
        .first(),
    ).toBeNull();
  });

  it('keeps an existing Google login association when a Reader without another method links Google', async () => {
    const session = await beginLogin(primaryGoogleSub);
    const started = await beginLink(session.cookie);

    const response = await finishLink(started, 'additional-google-method');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: 'linked' });
    expect(
      await workerEnv.DB.prepare(
        "SELECT user_id FROM account WHERE provider_id = 'google' AND account_id = ?",
      )
        .bind(primaryGoogleSub)
        .first<{ user_id: string }>(),
    ).toEqual({ user_id: primaryReaderId });
    expect(
      await workerEnv.DB.prepare(
        "SELECT count(*) AS total FROM account WHERE user_id = ? AND provider_id = 'google'",
      )
        .bind(primaryReaderId)
        .first(),
    ).toEqual({ total: 2 });
  });

  it('hides Google linking when disabled and leaves email sign-in available', async () => {
    const session = await beginLogin(primaryGoogleSub);

    const response = await app.request(
      '/v1/auth/google/link/nonce',
      { method: 'POST', headers: headers(session.cookie), body: '{}' },
      testEnv({ AUTH_GOOGLE_ENABLED: 'false', AUTH_GOOGLE_CLIENT_ID: '' }),
    );
    const emailLogin = await app.request(
      '/v1/auth/reader-session/login',
      {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ email: 'primary-reader@fixture.test', password: 'irrelevant' }),
      },
      testEnv({ AUTH_GOOGLE_ENABLED: 'false', AUTH_GOOGLE_CLIENT_ID: '' }),
    );

    expect(response.status).toBe(404);
    expect(emailLogin.status).not.toBe(404);
  });
});
