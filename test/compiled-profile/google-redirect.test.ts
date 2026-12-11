import { applyD1Migrations, env } from 'cloudflare:test';
import type { D1Migration } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import type { Env } from '../../src/env.js';

const app = createApp();
const db = env.DB;
const migrations = env.TEST_MIGRATIONS as D1Migration[];
const consumerOrigin = 'https://compiled-consumer.fixture.test';
const completionUrl = `${consumerOrigin}/auth/complete`;
const callbackUrl = 'https://compiled-identity.fixture.test/v1/auth/google/callback';

function runtimeEnv(overrides: Partial<Env> = {}): Env {
  const bindings: Partial<Env> = { ...env };
  delete bindings.AUTH_GOOGLE_ENABLED;
  delete bindings.AUTH_GOOGLE_CLIENT_ID;
  delete bindings.AUTH_GOOGLE_REDIRECT_ENABLED;
  delete bindings.AUTH_GOOGLE_REDIRECT_URI;
  delete bindings.AUTH_GOOGLE_CONSUMER_REDIRECTS;
  return {
    ...bindings,
    DB: env.DB,
    ENVIRONMENT: 'production',
    AUTH_GOOGLE_CLIENT_SECRET: 'test-only-google-client-secret',
    BETTER_AUTH_SECRET: 'compiled-profile-cookie-test-secret',
    ...overrides,
  };
}

function stateCookie(response: Response): string {
  const cookie = response.headers
    .getSetCookie()
    .find((value) => /(?:__Secure-)?rch-reader\.oauth_state=/.test(value));
  if (cookie === undefined) throw new Error('Expected Better Auth OAuth state cookie.');
  return cookie.split(';', 1)[0] ?? '';
}

describe('Google redirect with the compiled deployment profile', () => {
  it('starts and completes a browser-bound cancellation without raw OAuth profile bindings', async () => {
    await applyD1Migrations(db, migrations);

    const start = await app.request(
      'https://compiled-identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ verifier: 'a'.repeat(64) }),
      },
      runtimeEnv(),
    );

    expect(start.status).toBe(200);
    const { authorizationUrl } = (await start.json()) as { authorizationUrl: string };
    const authorization = new URL(authorizationUrl);
    const state = authorization.searchParams.get('state');
    expect(authorization.searchParams.get('client_id')).toBe(
      '1234567890-compiled.apps.googleusercontent.com',
    );
    expect(authorization.searchParams.get('redirect_uri')).toBe(callbackUrl);
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    expect(state).not.toBeNull();

    const callback = await app.request(
      `${callbackUrl}?state=${encodeURIComponent(state ?? '')}&error=access_denied`,
      { headers: { cookie: stateCookie(start) } },
      runtimeEnv(),
    );

    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe(`${completionUrl}?google_login=cancelled`);
  });

  it('ignores conflicting raw OAuth profile bindings in both public operations', async () => {
    const conflictingRawProfile: Partial<Env> = {
      AUTH_GOOGLE_CLIENT_ID: '9876543210-raw-override.apps.googleusercontent.com',
      AUTH_GOOGLE_REDIRECT_ENABLED: 'false',
      AUTH_GOOGLE_REDIRECT_URI: 'https://attacker.fixture.test/v1/auth/google/callback',
      AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
        [consumerOrigin]: 'https://attacker.fixture.test/return',
      }),
    };

    const start = await app.request(
      'https://compiled-identity.fixture.test/v1/auth/google/redirect',
      {
        method: 'POST',
        headers: { origin: consumerOrigin, 'content-type': 'application/json' },
        body: JSON.stringify({ verifier: 'b'.repeat(64) }),
      },
      runtimeEnv(conflictingRawProfile),
    );

    expect(start.status).toBe(200);
    const { authorizationUrl } = (await start.json()) as { authorizationUrl: string };
    const authorization = new URL(authorizationUrl);
    const state = authorization.searchParams.get('state');
    expect(authorization.searchParams.get('client_id')).toBe(
      '1234567890-compiled.apps.googleusercontent.com',
    );
    expect(authorization.searchParams.get('redirect_uri')).toBe(callbackUrl);
    expect(state).not.toBeNull();

    const callback = await app.request(
      `${callbackUrl}?state=${encodeURIComponent(state ?? '')}&error=access_denied`,
      { headers: { cookie: stateCookie(start) } },
      runtimeEnv(conflictingRawProfile),
    );

    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe(`${completionUrl}?google_login=cancelled`);
  });
});
