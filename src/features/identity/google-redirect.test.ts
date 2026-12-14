import { applyD1Migrations, env } from 'cloudflare:test';
import type { D1Migration } from 'cloudflare:test';
import { generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
let tokenExchanges = 0;
let activeNonce = '';
const redeemedCodes = new Set<string>();
const originalFetch = globalThis.fetch;
const app = createApp({
  googleCredentialKeyResolver: () => keyPair.publicKey,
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
    BETTER_AUTH_SECRET: 'redirect-cookie-test-auth-secret',
    AUTH_CONSUMER_ORIGINS: consumerOrigin,
    AUTH_REGISTRATION_ENABLED: 'true',
    AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
    ...overrides,
  };
}

function cookieValue(response: Response): string {
  const cookie = response.headers
    .getSetCookie()
    .find((value) => /(?:__Secure-)?rch-reader\.oauth_state=/.test(value));
  if (cookie === undefined) throw new Error('Missing Better Auth OAuth state cookie.');
  return cookie.split(';', 1)[0] ?? '';
}

function gisCookieValue(response: Response): string {
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${GOOGLE_LOGIN_BROWSER_COOKIE}=`));
  if (cookie === undefined) throw new Error('Missing GIS browser-binding cookie.');
  return cookie.split(';', 1)[0] ?? '';
}

beforeAll(async () => {
  await applyD1Migrations(db, migrations);
});

beforeEach(async () => {
  await db.batch([
    db.prepare('DELETE FROM google_redirect_code'),
    db.prepare('DELETE FROM reader_google_login_attempt'),
    db.prepare('DELETE FROM identity_reservation'),
    db.prepare('DELETE FROM session'),
    db.prepare('DELETE FROM account'),
    db.prepare('DELETE FROM "user"'),
  ]);
  tokenExchanges = 0;
  activeNonce = '';
  redeemedCodes.clear();
  vi.stubGlobal('fetch', async (input: Request | URL | string, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== 'https://oauth2.googleapis.com/token') return originalFetch(input, init);
    tokenExchanges += 1;
    const body = init?.body;
    const params = new URLSearchParams(
      typeof body === 'string' ? body : body instanceof URLSearchParams ? body.toString() : '',
    );
    expect(params.get('grant_type')).toBe('authorization_code');
    expect(params.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]+$/);
    const code = params.get('code');
    if (code === null || redeemedCodes.has(code)) {
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    redeemedCodes.add(code);
    if (code === 'invalid-id-token') return Response.json({ id_token: 'not-an-id-token' });
    const identity =
      code === 'local-http-hd'
        ? {
            subject: 'local-http-workspace-subject',
            email: 'reader@workspace.example',
            hostedDomain: 'workspace.example',
          }
        : code === 'redirect-auto-link'
          ? { subject: 'redirect-auto-link-subject', email: 'eligible.reader@gmail.com' }
          : code === 'registration-disabled'
            ? { subject: 'closed-registration-subject', email: 'closed.registration@gmail.com' }
            : code === 'shared-gis-identity'
              ? { subject: 'shared-gis-google-subject', email: 'shared.gis.reader@gmail.com' }
              : { subject: 'google-redirect-subject', email: 'reader@gmail.com' };
    const idToken = await signedGoogleIdToken({
      nonce: code === 'wrong-nonce' ? 'unmatched-nonce' : activeNonce,
      ...identity,
    });
    return Response.json({
      id_token: idToken,
      access_token: 'must-not-be-stored',
      refresh_token: 'must-not-be-stored',
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'openid email profile',
    });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function signedGoogleIdToken(input: {
  readonly nonce: string;
  readonly subject: string;
  readonly email: string;
  readonly hostedDomain?: string;
  readonly audience?: string;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    nonce: input.nonce,
    email: input.email,
    email_verified: true,
    ...(input.hostedDomain === undefined ? {} : { hd: input.hostedDomain }),
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
    .setIssuer('https://accounts.google.com')
    .setAudience(input.audience ?? clientId)
    .setSubject(input.subject)
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(keyPair.privateKey);
}

async function startRedirect(overrides: Partial<Env> = {}): Promise<{
  readonly state: string;
  readonly binding: string;
  readonly verifier: string;
}> {
  const verifier = 'a'.repeat(64);
  const response = await app.request(
    'https://identity.fixture.test/v1/auth/google/redirect',
    {
      method: 'POST',
      headers: { origin: consumerOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ verifier }),
    },
    testEnv(overrides),
  );
  if (!response.ok)
    throw new Error(`Google redirect start failed with ${String(response.status)}.`);
  const authorization = new URL(
    ((await response.json()) as { authorizationUrl: string }).authorizationUrl,
  );
  const state = authorization.searchParams.get('state');
  activeNonce = authorization.searchParams.get('nonce') ?? '';
  if (state === null) throw new Error('Google redirect start omitted state.');
  return { state, binding: cookieValue(response), verifier };
}

async function completeRedirect(input: {
  readonly state: string;
  readonly binding: string;
  readonly code?: string;
  readonly overrides?: Partial<Env>;
}): Promise<Response> {
  const callback = new URL('https://identity.fixture.test/v1/auth/google/callback');
  callback.searchParams.set('state', input.state);
  callback.searchParams.set('code', input.code ?? 'fixture-code');
  return app.request(
    callback.toString(),
    { headers: { cookie: input.binding } },
    testEnv(input.overrides),
  );
}

async function currentReaderId(cookie: string): Promise<string | null> {
  const response = await app.request(
    'https://identity.fixture.test/v1/me',
    { headers: { origin: consumerOrigin, cookie } },
    testEnv(),
  );
  if (response.status !== 200) return null;
  return ((await response.json()) as { id: string }).id;
}

describe('Google web redirect login', () => {
  // This Worker-boundary test explicitly copies the service cookie into /v1/me;
  // only the separate real-browser acceptance can prove browser transport.
  it('returns an opaque code and exchanges it for the same Reader JWT used by GIS', async () => {
    const verifier = 'b'.repeat(64);
    const start = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ verifier }),
      },
      testEnv(),
    );
    expect(start.status).toBe(200);
    const startPayload = (await start.json()) as { authorizationUrl: string };
    const authorization = new URL(startPayload.authorizationUrl);
    expect(authorization.origin).toBe('https://accounts.google.com');
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorization.searchParams.has('returnTo')).toBe(false);
    activeNonce = authorization.searchParams.get('nonce') ?? '';
    const state = authorization.searchParams.get('state');
    expect(state).not.toBeNull();
    const binding = cookieValue(start);

    const callback = await app.request(
      `https://identity.fixture.test/v1/auth/google/callback?state=${state ?? ''}&code=fixture-code`,
      { headers: { cookie: binding } },
      testEnv(),
    );
    expect(callback.status).toBe(302);
    const returnUrl = new URL(callback.headers.get('location') ?? '');
    expect(returnUrl.origin + returnUrl.pathname).toBe(`${consumerOrigin}/auth/complete`);
    expect(returnUrl.searchParams.get('google_login')).toBe('authenticated');
    const code = returnUrl.searchParams.get('code');
    expect(code).toMatch(/^[a-f0-9]{64}$/);
    expect(returnUrl.searchParams.has('accessToken')).toBe(false);
    expect(returnUrl.searchParams.has('return_to')).toBe(false);
    expect(callback.headers.getSetCookie().some((value) => value.includes('session_token='))).toBe(
      false,
    );
    const exchange = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect/exchange',
      {
        method: 'POST',
        headers: {
          origin: consumerOrigin,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ code, verifier }),
      },
      testEnv(),
    );
    expect(exchange.status).toBe(200);
    const credentials = (await exchange.json()) as { accessToken: string; refreshToken: string };
    expect(credentials.accessToken).toMatch(/^eyJ/);
    expect(credentials.refreshToken).toMatch(/^[a-f0-9]{64}$/);
    const me = await app.request(
      'https://identity.fixture.test/v1/me',
      {
        headers: { origin: consumerOrigin, authorization: `Bearer ${credentials.accessToken}` },
      },
      testEnv(),
    );
    expect(me.status).toBe(200);
    expect(me.headers.get('access-control-allow-origin')).toBe(consumerOrigin);
    expect(me.headers.get('access-control-allow-credentials')).toBe('true');
    expect(await me.json()).toMatchObject({ email: 'reader@gmail.com', realm: 'reader' });
    const replayExchange = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect/exchange',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ code, verifier }),
      },
      testEnv(),
    );
    expect(replayExchange.status).toBe(401);
    expect(
      await db.prepare('SELECT access_token, refresh_token, id_token FROM account').first(),
    ).toMatchObject({ access_token: null, refresh_token: null, id_token: null });
    const replay = await app.request(
      `https://identity.fixture.test/v1/auth/google/callback?state=${state ?? ''}&code=fixture-code`,
      { headers: { cookie: binding } },
      testEnv(),
    );
    expect(replay.status).toBe(401);
    expect(replay.headers.has('location')).toBe(false);
    expect(await db.prepare('SELECT COUNT(*) AS total FROM session').first()).toMatchObject({
      total: 1,
    });
  });

  it('starts OAuth by form navigation only for the exact registered consumer origin', async () => {
    const verifier = 'f'.repeat(64);
    const submit = (origin: string | undefined) => {
      const headers = new Headers({ 'content-type': 'application/x-www-form-urlencoded' });
      if (origin !== undefined) headers.set('origin', origin);
      headers.set('sec-fetch-site', 'cross-site');
      return app.request(
        'https://identity.fixture.test/v1/auth/google/redirect/navigation',
        {
          method: 'POST',
          headers,
          body: new URLSearchParams({ verifier }).toString(),
        },
        testEnv(),
      );
    };

    for (const origin of ['https://other.fixture.test', 'null', undefined]) {
      const denied = await submit(origin);
      expect(denied.status).toBe(403);
      expect(denied.headers.get('access-control-allow-origin')).toBeNull();
      expect(denied.headers.getSetCookie()).toEqual([]);
      expect(
        await db.prepare('SELECT COUNT(*) AS total FROM google_redirect_code').first(),
      ).toMatchObject({ total: 0 });
    }

    const invalidShape = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect/navigation?verifier=' + verifier,
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ verifier, return_to: 'https://attacker.example/' }).toString(),
      },
      testEnv(),
    );
    expect(invalidShape.status).toBe(400);
    expect(invalidShape.headers.getSetCookie()).toEqual([]);
    expect(
      await db.prepare('SELECT COUNT(*) AS total FROM google_redirect_code').first(),
    ).toMatchObject({ total: 0 });

    const started = await submit(consumerOrigin);
    expect(started.status).toBe(303);
    expect(started.headers.get('access-control-allow-origin')).toBe(consumerOrigin);
    expect(started.headers.get('access-control-allow-credentials')).toBe('true');
    expect(started.headers.get('cache-control')).toContain('no-store');
    expect(started.headers.get('referrer-policy')).toBe('no-referrer');
    const authorizationUrl = new URL(started.headers.get('location') ?? '');
    expect(authorizationUrl.origin).toBe('https://accounts.google.com');
    expect(authorizationUrl.searchParams.has('code_verifier')).toBe(false);
    expect(authorizationUrl.searchParams.has('verifier')).toBe(false);
    expect(started.headers.getSetCookie().join('\n')).toMatch(/SameSite=Lax/i);
    expect(started.headers.getSetCookie().join('\n')).toMatch(/Secure/i);
    expect(
      await db.prepare('SELECT COUNT(*) AS total FROM google_redirect_code').first(),
    ).toMatchObject({ total: 1 });

    const legacyJson = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ verifier }),
      },
      testEnv(),
    );
    expect(legacyJson.status).toBe(200);
  });

  it('stores the verifier digest with OAuth state, never the verifier itself', async () => {
    const start = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ verifier: 'c'.repeat(64) }),
      },
      testEnv(),
    );
    const setCookie = start.headers
      .getSetCookie()
      .find((value) => /(?:__Secure-)?rch-reader\.oauth_state=/.test(value));
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/Secure/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Path=\/v1\/auth\/google/i);
    expect(setCookie).toMatch(/Max-Age=600/i);
    expect(setCookie).not.toMatch(/Domain=/i);
    expect(
      await db.prepare('SELECT COUNT(*) AS total FROM google_redirect_code').first(),
    ).toMatchObject({ total: 1 });
    const storedAttempt = await db
      .prepare('SELECT verifier_digest FROM google_redirect_code')
      .first<{ readonly verifier_digest: string }>();
    expect(storedAttempt?.verifier_digest).not.toBe('c'.repeat(64));
  });

  it('binds the exchange to both the initiating consumer and verifier', async () => {
    const attempt = await startRedirect();
    const callback = await completeRedirect(attempt);
    expect(callback.status).toBe(302);
    const location = new URL(callback.headers.get('location') ?? '');
    const code = location.searchParams.get('code');
    expect(location.searchParams.get('google_login')).toBe('authenticated');
    expect(code).not.toBeNull();

    const redeem = (origin: string, verifier: string) =>
      app.request(
        'https://identity.fixture.test/v1/auth/google/redirect/exchange',
        {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body: JSON.stringify({ code, verifier }),
        },
        testEnv(),
      );

    expect((await redeem(consumerOrigin, '0'.repeat(64))).status).toBe(401);
    expect((await redeem('https://other.fixture.test', attempt.verifier)).status).toBe(403);
    expect((await redeem(consumerOrigin, attempt.verifier)).status).toBe(200);
  });

  it('completes a loopback HTTP callback and trusts only the verified ID-token hd claim', async () => {
    const localConsumerOrigin = 'http://localhost:4321';
    const localServiceOrigin = 'http://localhost:8787';
    const verifier = 'e'.repeat(64);
    const overrides: Partial<Env> = {
      ENVIRONMENT: 'local',
      AUTH_GOOGLE_REDIRECT_URI: `${localServiceOrigin}/v1/auth/google/callback`,
      AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
        [localConsumerOrigin]: `${localConsumerOrigin}/auth/complete`,
      }),
      AUTH_CONSUMER_ORIGINS: localConsumerOrigin,
    };
    const start = await app.request(
      `${localServiceOrigin}/v1/auth/google/redirect`,
      {
        method: 'POST',
        headers: { origin: localConsumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ verifier }),
      },
      testEnv(overrides),
    );
    expect(start.status).toBe(200);
    expect(start.headers.get('access-control-allow-origin')).toBe(localConsumerOrigin);
    const authorizationUrl = new URL(
      ((await start.json()) as { readonly authorizationUrl: string }).authorizationUrl,
    );
    expect(authorizationUrl.searchParams.get('redirect_uri')).toBe(
      `${localServiceOrigin}/v1/auth/google/callback`,
    );
    const state = authorizationUrl.searchParams.get('state');
    expect(state).not.toBeNull();
    activeNonce = authorizationUrl.searchParams.get('nonce') ?? '';
    const stateCookie = start.headers
      .getSetCookie()
      .find((cookie) => /(?:__Secure-)?rch-reader\.oauth_state=/.test(cookie));
    expect(stateCookie).toMatch(/SameSite=Lax/i);
    expect(stateCookie).not.toMatch(/Secure/i);

    const callbackUrl = new URL(`${localServiceOrigin}/v1/auth/google/callback`);
    callbackUrl.searchParams.set('state', state ?? '');
    callbackUrl.searchParams.set('code', 'local-http-hd');
    callbackUrl.searchParams.set('hd', 'attacker.example');
    const callback = await app.request(
      callbackUrl.toString(),
      { headers: { cookie: cookieValue(start) } },
      testEnv(overrides),
    );
    expect(callback.status).toBe(302);
    const completion = new URL(callback.headers.get('location') ?? '');
    expect(completion.origin + completion.pathname).toBe(`${localConsumerOrigin}/auth/complete`);
    expect(completion.searchParams.get('google_login')).toBe('authenticated');
    const code = completion.searchParams.get('code');
    expect(code).toMatch(/^[a-f0-9]{64}$/);

    const exchange = await app.request(
      `${localServiceOrigin}/v1/auth/google/redirect/exchange`,
      {
        method: 'POST',
        headers: { origin: localConsumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ code, verifier }),
      },
      testEnv(overrides),
    );
    expect(exchange.status).toBe(200);
    expect(exchange.headers.get('access-control-allow-origin')).toBe(localConsumerOrigin);
  });

  it('exchanges a real redirect code from the registered localhost origin only', async () => {
    const localOrigin = 'http://localhost:4321';
    const unregisteredOrigin = 'http://localhost:4322';
    const verifier = 'd'.repeat(64);
    const overrides: Partial<Env> = {
      AUTH_CONSUMER_ORIGINS: `${consumerOrigin},${localOrigin}`,
      AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
        [consumerOrigin]: `${consumerOrigin}/auth/complete`,
        [localOrigin]: `${localOrigin}/auth/complete`,
      }),
    };
    const start = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: localOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ verifier }),
      },
      testEnv(overrides),
    );
    expect(start.status).toBe(200);
    const authorizationUrl = new URL(
      ((await start.json()) as { readonly authorizationUrl: string }).authorizationUrl,
    );
    const state = authorizationUrl.searchParams.get('state');
    activeNonce = authorizationUrl.searchParams.get('nonce') ?? '';
    expect(state).not.toBeNull();

    const callback = await completeRedirect({
      state: state ?? '',
      binding: cookieValue(start),
      overrides,
    });
    expect(callback.status).toBe(302);
    const returned = new URL(callback.headers.get('location') ?? '');
    const code = returned.searchParams.get('code');
    expect(returned.origin + returned.pathname).toBe(`${localOrigin}/auth/complete`);
    expect(code).toMatch(/^[a-f0-9]{64}$/);

    const exchange = (origin: string) =>
      app.request(
        'https://identity.fixture.test/v1/auth/google/redirect/exchange',
        {
          method: 'POST',
          headers: { origin, 'content-type': 'application/json' },
          body: JSON.stringify({ code, verifier }),
        },
        testEnv(overrides),
      );

    const denied = await exchange(unregisteredOrigin);
    expect(denied.status).toBe(403);
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();

    const redeemed = await exchange(localOrigin);
    expect(redeemed.status).toBe(200);
    expect(redeemed.headers.get('access-control-allow-origin')).toBe(localOrigin);
    expect(redeemed.headers.get('access-control-allow-credentials')).toBe('true');
    const credentials = (await redeemed.json()) as {
      readonly accessToken: string;
      readonly refreshToken: string;
    };
    expect(credentials.accessToken).toMatch(/^eyJ/);
    expect(credentials.refreshToken).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects an expired redirect code', async () => {
    const attempt = await startRedirect();
    const callback = await completeRedirect(attempt);
    const location = new URL(callback.headers.get('location') ?? '');
    const code = location.searchParams.get('code');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 181_000);

    const response = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect/exchange',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ code, verifier: attempt.verifier }),
      },
      testEnv(),
    );

    expect(response.status).toBe(401);
  });

  it.each(['missing cookie', 'altered cookie', 'invalid state'])(
    'rejects %s before exchanging a code',
    async (failure) => {
      const attempt = await startRedirect();
      const cookie =
        failure === 'missing cookie'
          ? ''
          : failure === 'altered cookie'
            ? '__Secure-rch-reader.oauth_state=not-a-valid-cookie'
            : attempt.binding;
      const state = failure === 'invalid state' ? `${attempt.state}altered` : attempt.state;
      const callback = await app.request(
        `https://identity.fixture.test/v1/auth/google/callback?state=${state}&code=fixture-code`,
        { headers: { cookie } },
        testEnv(),
      );
      expect(callback.status).toBe(400);
      expect(callback.headers.has('location')).toBe(false);
      expect(tokenExchanges).toBe(0);
      expect(await db.prepare('SELECT COUNT(*) AS total FROM session').first()).toMatchObject({
        total: 0,
      });
    },
  );

  it('returns a bounded cancellation outcome and binds the attempt to the initiating browser', async () => {
    const start = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ verifier: 'd'.repeat(64) }),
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
      { headers: { cookie: ' __Secure-rch-reader.oauth_state=wrong' } },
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
    expect(
      cancelled.headers.getSetCookie().some((cookie) => cookie.includes('oauth_state=;')),
    ).toBe(true);
  });

  it('rejects an expired attempt before exchanging the authorization code', async () => {
    const attempt = await startRedirect();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 601_000);

    const callback = await app.request(
      `https://identity.fixture.test/v1/auth/google/callback?state=${attempt.state}&code=fixture-code`,
      { headers: { cookie: attempt.binding } },
      testEnv(),
    );

    expect(callback.status).toBe(400);
    expect(callback.headers.has('location')).toBe(false);
    expect(tokenExchanges).toBe(0);
    expect(await currentReaderId('')).toBeNull();
    expect(await db.prepare('SELECT COUNT(*) AS total FROM session').first()).toMatchObject({
      total: 0,
    });
  });

  it.each([
    ['invalid ID token', 'invalid-id-token'],
    ['unmatched nonce', 'wrong-nonce'],
  ])('does not create a session for %s on the public callback', async (_label, code) => {
    const attempt = await startRedirect();

    const callback = await completeRedirect({ ...attempt, code });

    expect(callback.status).toBe(401);
    expect(callback.headers.has('location')).toBe(false);
    expect(callback.headers.getSetCookie().some((cookie) => cookie.includes('oauth_state=;'))).toBe(
      true,
    );
    expect(await currentReaderId(attempt.binding)).toBeNull();
    expect(await db.prepare('SELECT COUNT(*) AS total FROM session').first()).toMatchObject({
      total: 0,
    });
  });

  it('uses the GIS-created Reader for redirect login even when public registration is closed', async () => {
    await db.batch([db.prepare('DELETE FROM account'), db.prepare('DELETE FROM "user"')]);
    const gisNonceResponse = await app.request(
      'https://identity.fixture.test/v1/auth/google/nonce',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: '{}',
      },
      testEnv({ AUTH_GOOGLE_ENABLED: 'true' }),
    );
    expect(gisNonceResponse.status).toBe(200);
    const gisNonce = ((await gisNonceResponse.json()) as { nonce: string }).nonce;
    const gisCookie = gisCookieValue(gisNonceResponse);
    const gisToken = await signedGoogleIdToken({
      nonce: gisNonce,
      subject: 'shared-gis-google-subject',
      email: 'shared.gis.reader@gmail.com',
    });
    const gisLogin = await app.request(
      'https://identity.fixture.test/v1/auth/google/login',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json', cookie: gisCookie },
        body: JSON.stringify({ credential: gisToken }),
      },
      testEnv({ AUTH_GOOGLE_ENABLED: 'true' }),
    );
    expect(gisLogin.status).toBe(200);
    expect(await gisLogin.clone().json()).toEqual({ kind: 'authenticated' });
    const gisSessionCookie = gisLogin.headers
      .getSetCookie()
      .find((value) => /(?:__Secure-)?rch-reader\.session_token=/.test(value));
    expect(gisSessionCookie).toBeDefined();
    const gisReaderId = await currentReaderId(gisSessionCookie?.split(';', 1)[0] ?? '');
    expect(gisReaderId).not.toBeNull();

    const attempt = await startRedirect({ AUTH_REGISTRATION_ENABLED: 'false' });
    const callback = await completeRedirect({
      ...attempt,
      code: 'shared-gis-identity',
      overrides: { AUTH_REGISTRATION_ENABLED: 'false' },
    });

    expect(callback.status).toBe(302);
    expect(
      new URL(callback.headers.get('location') ?? 'https://invalid.test').searchParams.get(
        'google_login',
      ),
    ).toBe('authenticated');
    const location = new URL(callback.headers.get('location') ?? '');
    const exchange = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect/exchange',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({
          code: location.searchParams.get('code'),
          verifier: attempt.verifier,
        }),
      },
      testEnv({ AUTH_REGISTRATION_ENABLED: 'false' }),
    );
    expect(exchange.status).toBe(200);
    const { accessToken } = (await exchange.json()) as { accessToken: string };
    const redirectMe = await app.request(
      'https://identity.fixture.test/v1/me',
      {
        headers: { origin: consumerOrigin, authorization: `Bearer ${accessToken}` },
      },
      testEnv({ AUTH_REGISTRATION_ENABLED: 'false' }),
    );
    expect(redirectMe.status).toBe(200);
    expect(((await redirectMe.json()) as { id: string }).id).toBe(gisReaderId);
    expect(await db.prepare('SELECT COUNT(*) AS total FROM "user"').first()).toMatchObject({
      total: 1,
    });
  });

  it('auto-links an eligible existing Reader through the public redirect callback', async () => {
    const now = Math.floor(Date.now() / 1_000);
    await db
      .prepare(
        `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role)
       VALUES ('redirect-auto-link-reader', 'Eligible Reader', 'eligible.reader@gmail.com', 1, ?, ?, 'user')`,
      )
      .bind(now, now)
      .run();
    const attempt = await startRedirect();

    const callback = await completeRedirect({ ...attempt, code: 'redirect-auto-link' });

    expect(callback.status).toBe(302);
    expect(
      new URL(callback.headers.get('location') ?? 'https://invalid.test').searchParams.get(
        'google_login',
      ),
    ).toBe('authenticated');
    const location = new URL(callback.headers.get('location') ?? '');
    const exchange = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect/exchange',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({
          code: location.searchParams.get('code'),
          verifier: attempt.verifier,
        }),
      },
      testEnv(),
    );
    expect(exchange.status).toBe(200);
    const { accessToken } = (await exchange.json()) as { accessToken: string };
    const me = await app.request(
      'https://identity.fixture.test/v1/me',
      {
        headers: { origin: consumerOrigin, authorization: `Bearer ${accessToken}` },
      },
      testEnv(),
    );
    expect(((await me.json()) as { id: string }).id).toBe('redirect-auto-link-reader');
    expect(
      await db
        .prepare("SELECT user_id FROM account WHERE provider_id = 'google' AND account_id = ?")
        .bind('redirect-auto-link-subject')
        .first(),
    ).toEqual({ user_id: 'redirect-auto-link-reader' });
  });

  it('does not create a new Reader through redirect when public registration is closed', async () => {
    const attempt = await startRedirect({ AUTH_REGISTRATION_ENABLED: 'false' });

    const callback = await completeRedirect({
      ...attempt,
      code: 'registration-disabled',
      overrides: { AUTH_REGISTRATION_ENABLED: 'false' },
    });

    expect(callback.status).toBe(302);
    expect(
      new URL(callback.headers.get('location') ?? 'https://invalid.test').searchParams.get(
        'google_login',
      ),
    ).toBe('registration-disabled');
    expect(
      callback.headers
        .getSetCookie()
        .some((value) => /(?:__Secure-)?rch-reader\.session_token=/.test(value)),
    ).toBe(false);
    expect(await currentReaderId(attempt.binding)).toBeNull();
    expect(await db.prepare('SELECT COUNT(*) AS total FROM "user"').first()).toMatchObject({
      total: 0,
    });
  });

  it('rejects a start from an unregistered origin and never redirects an invalid callback', async () => {
    const start = await app.request(
      'https://identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: 'https://attacker.fixture.test', 'content-type': 'application/json' },
        body: JSON.stringify({ verifier: 'f'.repeat(64) }),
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
        body: JSON.stringify({ verifier: '0'.repeat(64) }),
      },
      testEnv({ AUTH_GOOGLE_REDIRECT_ENABLED: 'false' }),
    );
    expect(disabled.status).toBe(404);
  });
});
