import { applyD1Migrations, env } from 'cloudflare:test';
import type { D1Migration } from 'cloudflare:test';
import { generateKeyPair, SignJWT } from 'jose';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import type { Env } from '../../env.js';
import { GOOGLE_LOGIN_BROWSER_COOKIE } from './google-login.js';

const db = env.DB;
const migrations = env.TEST_MIGRATIONS as D1Migration[];
const clientId = '1234567890-fixture.apps.googleusercontent.com';
const consumerOrigin = 'https://consumer.fixture.test';
const redirectUri = 'https://identity.fixture.test/v1/auth/google/callback';
const redirects = JSON.stringify({ [consumerOrigin]: `${consumerOrigin}/auth/complete` });
const keyPair = await generateKeyPair('RS256', { modulusLength: 2048 });
const app = createApp({
  googleCredentialKeyResolver: () => keyPair.publicKey,
  googleOAuthFetch: async (_input, init) => {
    const params = new URLSearchParams(init?.body as string);
    expect(params.get('grant_type')).toBe('authorization_code');
    expect(params.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]+$/);
    const attempt = await db
      .prepare('SELECT nonce FROM reader_google_redirect_attempt ORDER BY expires_at DESC LIMIT 1')
      .first<{ nonce: string }>();
    if (attempt === null) return Response.json({}, { status: 400 });
    const now = Math.floor(Date.now() / 1_000);
    const idToken = await new SignJWT({
      nonce: attempt.nonce,
      email: 'reader@gmail.com',
      email_verified: true,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
      .setIssuer('https://accounts.google.com')
      .setAudience(clientId)
      .setSubject('google-redirect-subject')
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(keyPair.privateKey);
    return Response.json({ id_token: idToken, access_token: 'not-returned', token_type: 'Bearer' });
  },
});

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    ENVIRONMENT: 'test',
    AUTH_GOOGLE_ENABLED: 'false',
    AUTH_GOOGLE_CLIENT_ID: clientId,
    AUTH_GOOGLE_REDIRECT_ENABLED: 'true',
    AUTH_GOOGLE_REDIRECT_URI: redirectUri,
    AUTH_GOOGLE_CONSUMER_REDIRECTS: redirects,
    AUTH_GOOGLE_CLIENT_SECRET: 'test-secret',
    AUTH_CONSUMER_ORIGINS: consumerOrigin,
    AUTH_REGISTRATION_ENABLED: 'true',
    AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
    ...overrides,
  };
}

function cookieValue(response: Response): string {
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${GOOGLE_LOGIN_BROWSER_COOKIE}=`));
  if (cookie === undefined) throw new Error('Missing browser-binding cookie.');
  return cookie.split(';', 1)[0] ?? '';
}

beforeAll(async () => {
  await applyD1Migrations(db, migrations);
});

beforeEach(async () => {
  await db.batch([
    db.prepare('DELETE FROM reader_google_redirect_attempt'),
    db.prepare('DELETE FROM reader_google_login_attempt'),
    db.prepare('DELETE FROM session'),
    db.prepare('DELETE FROM account'),
    db.prepare('DELETE FROM "user"'),
  ]);
});

describe('Google web redirect login', () => {
  // This Worker-boundary test explicitly copies the service cookie into /v1/me;
  // only the separate real-browser acceptance can prove browser transport.
  it('keeps the destination registered, establishes the service session on callback, and confirms it via /v1/me', async () => {
    const start = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: '{}',
      },
      testEnv(),
    );
    expect(start.status).toBe(200);
    const startPayload = (await start.json()) as { authorizationUrl: string };
    const authorization = new URL(startPayload.authorizationUrl);
    expect(authorization.origin).toBe('https://accounts.google.com');
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorization.searchParams.has('returnTo')).toBe(false);
    const state = authorization.searchParams.get('state');
    expect(state).not.toBeNull();
    const binding = cookieValue(start);

    const callback = await app.request(
      `https://identity.fixture.test/v1/auth/google/callback?state=${state ?? ''}&code=fixture-code`,
      { headers: { cookie: binding } },
      testEnv(),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe(
      `${consumerOrigin}/auth/complete?google_login=authenticated`,
    );
    const sessionCookie = callback.headers
      .getSetCookie()
      .find((value) => /(?:__Secure-)?rch-reader\.session_token=/.test(value));
    expect(sessionCookie).toMatch(/HttpOnly/i);
    expect(sessionCookie).toMatch(/SameSite=Lax/i);
    expect(sessionCookie).toMatch(/Secure/i);
    expect(sessionCookie).not.toMatch(/Domain=/i);
    const me = await app.request(
      'https://identity.fixture.test/v1/me',
      {
        headers: { origin: consumerOrigin, cookie: sessionCookie?.split(';', 1)[0] ?? '' },
      },
      testEnv(),
    );
    expect(me.status).toBe(200);
    expect(me.headers.get('access-control-allow-origin')).toBe(consumerOrigin);
    expect(me.headers.get('access-control-allow-credentials')).toBe('true');
    expect(await me.json()).toMatchObject({ email: 'reader@gmail.com', realm: 'reader' });
    const replay = await app.request(
      `https://identity.fixture.test/v1/auth/google/callback?state=${state ?? ''}&code=fixture-code`,
      { headers: { cookie: binding } },
      testEnv(),
    );
    expect(replay.status).toBe(400);
    expect(replay.headers.has('location')).toBe(false);
  });

  it('returns a bounded cancellation outcome and binds the attempt to the initiating browser', async () => {
    const start = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: '{}',
      },
      testEnv(),
    );
    const authorization = new URL(
      ((await start.json()) as { authorizationUrl: string }).authorizationUrl,
    );
    const state = authorization.searchParams.get('state') ?? '';
    const callback = `https://identity.fixture.test/v1/auth/google/callback?state=${state}&error=access_denied`;
    const otherBrowser = await app.request(
      callback,
      { headers: { cookie: `${GOOGLE_LOGIN_BROWSER_COOKIE}=wrong` } },
      testEnv(),
    );
    expect(otherBrowser.status).toBe(400);
    expect(otherBrowser.headers.has('location')).toBe(false);
    const cancelled = await app.request(
      callback,
      { headers: { cookie: cookieValue(start) } },
      testEnv(),
    );
    expect(cancelled.status).toBe(302);
    expect(cancelled.headers.get('location')).toBe(
      `${consumerOrigin}/auth/complete?google_login=cancelled`,
    );
    expect(
      cancelled.headers
        .getSetCookie()
        .some((cookie) => /(?:__Secure-)?rch-reader\.session_token=/.test(cookie)),
    ).toBe(false);
  });

  it('rejects a start from an unregistered origin and never redirects an invalid callback', async () => {
    const start = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: 'https://attacker.fixture.test', 'content-type': 'application/json' },
        body: '{}',
      },
      testEnv(),
    );
    expect(start.status).toBe(403);
    const callback = await app.request(
      'https://identity.fixture.test/v1/auth/google/callback?state=unknown&code=secret-code',
      {},
      testEnv(),
    );
    expect(callback.status).toBe(400);
    expect(callback.headers.has('location')).toBe(false);
  });

  it('rejects request-selected return destinations and stays disabled by default', async () => {
    const injectedDestination = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ returnTo: 'https://attacker.example/' }),
      },
      testEnv(),
    );
    expect(injectedDestination.status).toBe(400);
    const disabled = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: '{}',
      },
      testEnv({ AUTH_GOOGLE_REDIRECT_ENABLED: 'false' }),
    );
    expect(disabled.status).toBe(404);
  });
});
