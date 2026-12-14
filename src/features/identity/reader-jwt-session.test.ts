import { applyD1Migrations, env } from 'cloudflare:test';
import type { D1Migration } from 'cloudflare:test';
import { createLocalJWKSet, decodeJwt, generateKeyPair, jwtVerify, SignJWT } from 'jose';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import type { Env } from '../../env.js';
import type { JWTVerifyGetKey } from 'jose';
import { createIdentityRuntime } from './identity-runtime.js';
import { verifyReaderJwt } from './reader-jwt.js';

const db = env.DB;
const migrations = env.TEST_MIGRATIONS as D1Migration[];
const consumerOrigin = 'https://consumer.fixture.test';
const clientId = '1234567890-reader-jwt.apps.googleusercontent.com';
const keyPair = await generateKeyPair('RS256', { modulusLength: 2048 });
const googleKeyResolver: JWTVerifyGetKey = () => keyPair.publicKey;
const app = createApp({ googleCredentialKeyResolver: googleKeyResolver });

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    ENVIRONMENT: 'test',
    AUTH_REGISTRATION_ENABLED: 'true',
    AUTH_EMAIL_PASSWORD_ENABLED: 'true',
    AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
    AUTH_GOOGLE_ENABLED: 'true',
    AUTH_GOOGLE_CLIENT_ID: clientId,
    AUTH_GOOGLE_REDIRECT_ENABLED: 'true',
    AUTH_GOOGLE_REDIRECT_URI: 'https://identity.fixture.test/v1/auth/google/callback',
    AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
      [consumerOrigin]: `${consumerOrigin}/auth/complete`,
    }),
    AUTH_CONSUMER_ORIGINS: consumerOrigin,
    BETTER_AUTH_SECRET: 'reader-jwt-test-auth-secret',
    ...overrides,
  };
}

function consumerHeaders(): Headers {
  return new Headers({ origin: consumerOrigin, 'content-type': 'application/json' });
}

async function signedGoogleCredential(nonce: string): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({ nonce, email: 'reader-jwt@gmail.com', email_verified: true })
    .setProtectedHeader({ alg: 'RS256', kid: 'reader-jwt-fixture' })
    .setIssuer('https://accounts.google.com')
    .setAudience(clientId)
    .setSubject('google-reader-jwt-subject')
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(keyPair.privateKey);
}

async function startReaderJwtLogin(): Promise<{
  readonly nonce: string;
  readonly loginVerifier: string;
  readonly response: Response;
}> {
  const response = await app.request(
    '/v1/auth/google/session/nonce',
    { method: 'POST', headers: consumerHeaders(), body: '{}' },
    testEnv(),
  );
  const result = (await response.clone().json()) as {
    readonly nonce: string;
    readonly loginVerifier: string;
  };
  return { nonce: result.nonce, loginVerifier: result.loginVerifier, response };
}

async function loginReaderJwt(): Promise<{
  readonly accessToken: string;
  readonly refreshToken: string;
}> {
  const attempt = await startReaderJwtLogin();
  const credential = await signedGoogleCredential(attempt.nonce);
  const response = await app.request(
    '/v1/auth/google/session',
    {
      method: 'POST',
      headers: consumerHeaders(),
      body: JSON.stringify({ credential, loginVerifier: attempt.loginVerifier }),
    },
    testEnv(),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const tokens = (await response.json()) as {
    readonly accessToken: string;
    readonly refreshToken: string;
  };
  expect(tokens.refreshToken).toMatch(/^[a-f0-9]{64}$/);
  return tokens;
}

function readerSessionHeaders(accessToken: string): Headers {
  return new Headers({
    origin: consumerOrigin,
    authorization: `Bearer ${accessToken}`,
    'content-type': 'application/json',
  });
}

beforeAll(async () => {
  await applyD1Migrations(db, migrations);
});

beforeEach(async () => {
  await db.batch([
    db.prepare('DELETE FROM reader_google_login_attempt'),
    db.prepare('DELETE FROM identity_reservation'),
    db.prepare('DELETE FROM session'),
    db.prepare('DELETE FROM account'),
    db.prepare('DELETE FROM "user"'),
  ]);
});

describe('Reader JWT session over GIS', () => {
  it('issues Reader State from a live Bearer session and rejects it after session revocation', async () => {
    const { accessToken } = await loginReaderJwt();
    const me = await app.request(
      '/v1/me',
      { headers: readerSessionHeaders(accessToken) },
      testEnv(),
    );
    expect(me.status, await me.clone().text()).toBe(200);
    const stateResponse = await app.request(
      '/v1/auth/reader-state',
      { method: 'POST', headers: readerSessionHeaders(accessToken), body: '{}' },
      testEnv(),
    );
    expect(stateResponse.status, await stateResponse.clone().text()).toBe(200);
    const issued = (await stateResponse.json()) as {
      readonly readerState: string;
      readonly expiresAt: number;
    };
    const jwksResponse = await app.request('/v1/auth/jwks', {}, testEnv());
    expect(jwksResponse.status).toBe(200);
    const jwks = (await jwksResponse.json()) as Parameters<typeof createLocalJWKSet>[0];
    const verified = await jwtVerify(issued.readerState, createLocalJWKSet(jwks), {
      issuer: 'https://local.user-service.internal',
      audience: 'user-service-local-reader-state',
    });
    expect(verified.payload.sub).toBeTruthy();
    expect(verified.payload.entitlements).toEqual([]);
    expect(verified.payload.exp).toBe(issued.expiresAt);

    await db.prepare('DELETE FROM session').run();
    const revoked = await app.request(
      '/v1/auth/reader-state',
      { method: 'POST', headers: readerSessionHeaders(accessToken), body: '{}' },
      testEnv(),
    );
    expect(revoked.status).toBe(401);
  });

  it('does not authorize a Reader request with a legacy session cookie alone', async () => {
    const { accessToken } = await loginReaderJwt();
    const legacyLogin = await createIdentityRuntime({
      env: testEnv(),
      requestUrl: 'http://localhost',
    })
      .authentication()
      .api.issueGoogleReaderSession({
        body: {
          subject: 'google-reader-jwt-subject',
          email: 'reader-jwt@gmail.com',
          emailVerified: true,
          hostedDomain: null,
          sessionMode: 'cookie',
        },
        headers: consumerHeaders(),
        asResponse: true,
      });
    expect(legacyLogin.status).toBe(200);
    const readerCookie = legacyLogin.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith('rch-reader.session_token='))
      ?.split(';', 1)[0];
    if (readerCookie === undefined) throw new Error('Expected a legacy Reader session cookie.');

    const me = await app.request('/v1/me', { headers: { cookie: readerCookie } }, testEnv());
    expect(me.status).toBe(401);
    expect(((await me.json()) as { readonly code: string }).code).toBe('unauthenticated');
    const bearerMe = await app.request(
      '/v1/me',
      { headers: readerSessionHeaders(accessToken) },
      testEnv(),
    );
    expect(bearerMe.status).toBe(200);
  });

  it.each([
    '/v1/auth/login',
    '/v1/auth/sign-out',
    '/v1/auth/google/nonce',
    '/v1/auth/google/login',
    '/v1/auth/google/redirect',
  ])('does not publish the retired Reader-cookie operation %s', async (path) => {
    const response = await app.request(
      path,
      {
        method: 'POST',
        headers: consumerHeaders(),
        body: JSON.stringify(
          path.endsWith('/login')
            ? { email: 'reader@example.com', password: 'Correct-horse-41' }
            : path.endsWith('/redirect')
              ? { verifier: 'a'.repeat(64) }
              : {},
        ),
      },
      testEnv(),
    );
    expect(response.status).toBe(404);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it('issues a cookie-free Reader session that authorizes /v1/me with Bearer', async () => {
    const attempt = await startReaderJwtLogin();
    expect(attempt.response.status).toBe(200);
    expect(attempt.response.headers.getSetCookie()).toEqual([]);
    const credential = await signedGoogleCredential(attempt.nonce);

    const login = await app.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: consumerHeaders(),
        body: JSON.stringify({ credential, loginVerifier: attempt.loginVerifier }),
      },
      testEnv(),
    );

    expect(login.status, await login.clone().text()).toBe(200);
    expect(login.headers.getSetCookie()).toEqual([]);
    expect(login.headers.get('cache-control')).toContain('no-store');
    const tokens = (await login.json()) as {
      readonly kind: string;
      readonly accessToken: string;
      readonly accessTokenExpiresInSeconds: number;
      readonly refreshToken: string;
      readonly refreshTokenExpiresAt: number;
    };
    expect(tokens.kind).toBe('authenticated');
    expect(tokens.accessToken).toContain('.');
    expect(tokens.accessTokenExpiresInSeconds).toBeGreaterThan(0);
    expect(tokens.accessTokenExpiresInSeconds).toBeLessThanOrEqual(300);
    expect(tokens.refreshToken).toMatch(/^[a-f0-9]{64}$/);
    expect(tokens.refreshTokenExpiresAt).toBeGreaterThan(Math.floor(Date.now() / 1_000));
    const claims = decodeJwt(tokens.accessToken);
    expect(claims.exp).toBeDefined();
    expect(claims.iat).toBeDefined();
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBeLessThanOrEqual(300);
    expect(claims.exp).toBeLessThanOrEqual(tokens.refreshTokenExpiresAt);

    const me = await app.request(
      '/v1/me',
      { headers: { origin: consumerOrigin, authorization: `Bearer ${tokens.accessToken}` } },
      testEnv(),
    );

    expect(me.status).toBe(200);
    expect(me.headers.get('access-control-allow-origin')).toBe(consumerOrigin);
    expect(me.headers.get('cache-control')).toContain('no-store');
    expect(await me.json()).toMatchObject({ email: 'reader-jwt@gmail.com', realm: 'reader' });
  });

  it('reads and updates Account Details using a renewed GIS Bearer JWT without a cookie', async () => {
    const tokens = await loginReaderJwt();
    const refreshed = await app.request(
      '/v1/auth/reader-session/refresh',
      {
        method: 'POST',
        headers: consumerHeaders(),
        body: JSON.stringify({ refreshToken: tokens.refreshToken }),
      },
      testEnv(),
    );
    expect(refreshed.status).toBe(200);
    const renewed = (await refreshed.json()) as { readonly accessToken: string };
    const headers = new Headers({
      ...Object.fromEntries(readerSessionHeaders(renewed.accessToken)),
      'content-type': 'application/json',
    });
    expect(headers.has('cookie')).toBe(false);

    const me = await app.request('/v1/me', { headers }, testEnv());
    expect(me.status).toBe(200);
    const initial = await app.request('/v1/account-details', { headers }, testEnv());
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({
      firstName: null,
      lastName: null,
      birthDate: null,
      phone: null,
      image: null,
    });

    const patch = await app.request(
      '/v1/account-details',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          firstName: 'Ada',
          lastName: 'Lovelace',
          birthDate: '1815-12-10',
          phone: '+44 20 7946 0958',
          image: 'https://images.example.test/ada.png',
        }),
      },
      testEnv(),
    );
    expect(patch.status).toBe(204);
    expect(patch.headers.getSetCookie()).toEqual([]);

    const persisted = await app.request('/v1/account-details', { headers }, testEnv());
    expect(persisted.status).toBe(200);
    expect(await persisted.json()).toEqual({
      firstName: 'Ada',
      lastName: 'Lovelace',
      birthDate: '1815-12-10',
      phone: '+44 20 7946 0958',
      image: 'https://images.example.test/ada.png',
    });

    const invalidPatch = await app.request(
      '/v1/account-details',
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          birthDate: '1900-02-29',
          image: 'http://images.example.test/a.png',
        }),
      },
      testEnv(),
    );
    expect(invalidPatch.status).toBe(400);
    const unchanged = await app.request('/v1/account-details', { headers }, testEnv());
    expect(await unchanged.json()).toEqual({
      firstName: 'Ada',
      lastName: 'Lovelace',
      birthDate: '1815-12-10',
      phone: '+44 20 7946 0958',
      image: 'https://images.example.test/ada.png',
    });
  });

  it('rotates a renewal credential atomically and rejects replay', async () => {
    const tokens = await loginReaderJwt();
    const refresh = () =>
      app.request(
        '/v1/auth/reader-session/refresh',
        {
          method: 'POST',
          headers: consumerHeaders(),
          body: JSON.stringify({ refreshToken: tokens.refreshToken }),
        },
        testEnv(),
      );
    const responses = await Promise.all([refresh(), refresh()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 401]);
    const successful = responses.find((response) => response.status === 200);
    if (successful === undefined) throw new Error('Expected exactly one successful rotation.');
    const rotated = (await successful.json()) as {
      readonly accessToken: string;
      readonly refreshToken: string;
    };

    const replay = await refresh();
    expect(replay.status).toBe(401);
    const me = await app.request(
      '/v1/me',
      { headers: readerSessionHeaders(rotated.accessToken) },
      testEnv(),
    );
    expect(me.status).toBe(200);
  });

  it('fails closed for a Bearer token from a different environment', async () => {
    const tokens = await loginReaderJwt();
    const response = await app.request(
      '/v1/me',
      { headers: readerSessionHeaders(tokens.accessToken) },
      testEnv({ AUTH_READER_STATE_AUDIENCE: 'different-environment-reader-state' }),
    );
    expect(response.status).toBe(401);
  });

  it('rejects an expired access JWT at its expiry boundary', async () => {
    const tokens = await loginReaderJwt();
    const claims = decodeJwt(tokens.accessToken);
    if (claims.exp === undefined) throw new Error('Expected an access-token expiry.');
    const config = createIdentityRuntime({
      env: testEnv(),
      requestUrl: 'https://identity.fixture.test/v1/me',
    }).readerJwtConfig();

    expect(await verifyReaderJwt(tokens.accessToken, config, claims.exp - 1)).not.toBeNull();
    expect(await verifyReaderJwt(tokens.accessToken, config, claims.exp)).toBeNull();
  });

  it('supports an exactly registered HTTP localhost GIS origin', async () => {
    const localOrigin = 'http://localhost:4173';
    const localEnv = testEnv({
      AUTH_CONSUMER_ORIGINS: `${consumerOrigin},${localOrigin}`,
    });
    const preflight = await app.request(
      '/v1/auth/google/session',
      {
        method: 'OPTIONS',
        headers: {
          origin: localOrigin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization, content-type',
        },
      },
      localEnv,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(localOrigin);
    expect(preflight.headers.get('access-control-allow-headers')?.toLowerCase()).toContain(
      'authorization',
    );

    const nonceResponse = await app.request(
      '/v1/auth/google/session/nonce',
      {
        method: 'POST',
        headers: { origin: localOrigin, 'content-type': 'application/json' },
        body: '{}',
      },
      localEnv,
    );
    expect(nonceResponse.status).toBe(200);
    expect(nonceResponse.headers.get('access-control-allow-origin')).toBe(localOrigin);
    const nonce = (await nonceResponse.json()) as { nonce: string; loginVerifier: string };
    const login = await app.request(
      '/v1/auth/google/session',
      {
        method: 'POST',
        headers: { origin: localOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({
          credential: await signedGoogleCredential(nonce.nonce),
          loginVerifier: nonce.loginVerifier,
        }),
      },
      localEnv,
    );
    expect(login.status).toBe(200);
    expect(login.headers.get('access-control-allow-origin')).toBe(localOrigin);
    expect(login.headers.getSetCookie()).toEqual([]);
  });

  it('rejects a second use of the same GIS nonce and verifier', async () => {
    const attempt = await startReaderJwtLogin();
    const credential = await signedGoogleCredential(attempt.nonce);
    const submit = () =>
      app.request(
        '/v1/auth/google/session',
        {
          method: 'POST',
          headers: consumerHeaders(),
          body: JSON.stringify({ credential, loginVerifier: attempt.loginVerifier }),
        },
        testEnv(),
      );

    expect((await submit()).status).toBe(200);
    expect((await submit()).status).toBe(401);
  });

  it('revokes the linked Reader session on logout and immediately rejects its JWT', async () => {
    const tokens = await loginReaderJwt();
    const logout = await app.request(
      '/v1/auth/reader-session/logout',
      {
        method: 'POST',
        headers: consumerHeaders(),
        body: JSON.stringify({ refreshToken: tokens.refreshToken }),
      },
      testEnv(),
    );
    expect(logout.status, await logout.clone().text()).toBe(200);
    expect(await logout.json()).toEqual({ kind: 'signed-out' });
    expect(logout.headers.get('cache-control')).toContain('no-store');

    const me = await app.request(
      '/v1/me',
      { headers: readerSessionHeaders(tokens.accessToken) },
      testEnv(),
    );
    expect(me.status).toBe(401);
    const details = await app.request(
      '/v1/account-details',
      { headers: readerSessionHeaders(tokens.accessToken) },
      testEnv(),
    );
    const update = await app.request(
      '/v1/account-details',
      {
        method: 'PATCH',
        headers: readerSessionHeaders(tokens.accessToken),
        body: JSON.stringify({ firstName: 'Revoked' }),
      },
      testEnv(),
    );
    expect(details.status).toBe(401);
    expect(update.status).toBe(401);
  });

  it('rechecks Reader access state for each access and renewal request', async () => {
    const tokens = await loginReaderJwt();
    await db
      .prepare(
        `INSERT INTO reader_access_state (user_id, state, revision, mutation_token, updated_at)
         SELECT id, 'disabled', 1, NULL, ? FROM "user" WHERE email = 'reader-jwt@gmail.com'`,
      )
      .bind(Math.floor(Date.now() / 1_000))
      .run();

    const me = await app.request(
      '/v1/me',
      { headers: readerSessionHeaders(tokens.accessToken) },
      testEnv(),
    );
    const refresh = await app.request(
      '/v1/auth/reader-session/refresh',
      {
        method: 'POST',
        headers: consumerHeaders(),
        body: JSON.stringify({ refreshToken: tokens.refreshToken }),
      },
      testEnv(),
    );
    expect(me.status).toBe(401);
    expect(refresh.status).toBe(401);
  });

  it('does not fall back to cookies when an invalid Bearer token is presented', async () => {
    const legacyLogin = await createIdentityRuntime({
      env: testEnv(),
      requestUrl: 'http://localhost',
    })
      .authentication()
      .api.issueGoogleReaderSession({
        body: {
          subject: 'google-reader-jwt-subject',
          email: 'reader-jwt@gmail.com',
          emailVerified: true,
          hostedDomain: null,
          sessionMode: 'cookie',
        },
        headers: consumerHeaders(),
        asResponse: true,
      });
    expect(legacyLogin.status).toBe(200);
    const readerCookie = legacyLogin.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith('rch-reader.session_token='))
      ?.split(';', 1)[0];
    if (readerCookie === undefined) throw new Error('Expected a legacy Reader session cookie.');

    const me = await app.request(
      '/v1/me',
      {
        headers: {
          origin: consumerOrigin,
          authorization: 'Bearer not-a-jwt',
          cookie: readerCookie,
        },
      },
      testEnv(),
    );
    expect(me.status).toBe(401);
    const details = await app.request(
      '/v1/account-details',
      {
        headers: {
          origin: consumerOrigin,
          authorization: 'Bearer not-a-jwt',
          cookie: readerCookie,
        },
      },
      testEnv(),
    );
    const update = await app.request(
      '/v1/account-details',
      {
        method: 'PATCH',
        headers: {
          origin: consumerOrigin,
          authorization: 'Bearer not-a-jwt',
          cookie: readerCookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ firstName: 'Must not fall back' }),
      },
      testEnv(),
    );
    expect(details.status).toBe(401);
    expect(update.status).toBe(401);
  });
});
