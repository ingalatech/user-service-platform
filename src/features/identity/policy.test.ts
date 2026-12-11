import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTH_POLICY, resolveAuthPolicy } from './policy.js';

// Seam under test: the pure application-owned AuthPolicy resolution
// (ADR-0005). No runtime, database or auth engine is involved.
describe('resolveAuthPolicy', () => {
  it('falls back to the verified-email deployment defaults', () => {
    expect(resolveAuthPolicy({})).toEqual(DEFAULT_AUTH_POLICY);
    expect(DEFAULT_AUTH_POLICY).toMatchObject({
      registrationEnabled: true,
      emailPasswordEnabled: true,
      requireEmailVerification: true,
      socialProviders: [],
      googleLogin: { enabled: false },
      googleRedirect: { enabled: false },
    });
  });

  it('honours explicit deployment flags', () => {
    expect(
      resolveAuthPolicy({
        AUTH_REGISTRATION_ENABLED: 'false',
        AUTH_EMAIL_PASSWORD_ENABLED: 'false',
        AUTH_REQUIRE_EMAIL_VERIFICATION: 'false',
        AUTH_EMAIL_VERIFICATION_TTL_SECONDS: '7200',
      }),
    ).toEqual({
      registrationEnabled: false,
      emailPasswordEnabled: false,
      requireEmailVerification: false,
      socialProviders: [],
      googleLogin: { enabled: false },
      googleRedirect: { enabled: false },
      emailVerificationTTLSeconds: 7200,
      passwordPolicy: DEFAULT_AUTH_POLICY.passwordPolicy,
    });
  });

  it('accepts explicit true/false values case-insensitively', () => {
    expect(
      resolveAuthPolicy({
        AUTH_REGISTRATION_ENABLED: 'TRUE',
        AUTH_EMAIL_PASSWORD_ENABLED: ' False ',
        AUTH_REQUIRE_EMAIL_VERIFICATION: 'True',
      }),
    ).toEqual({
      registrationEnabled: true,
      emailPasswordEnabled: false,
      requireEmailVerification: true,
      socialProviders: [],
      googleLogin: { enabled: false },
      googleRedirect: { enabled: false },
      emailVerificationTTLSeconds: 3600,
      passwordPolicy: DEFAULT_AUTH_POLICY.passwordPolicy,
    });
  });

  it('rejects malformed values instead of silently disabling verification', () => {
    expect(() => resolveAuthPolicy({ AUTH_REQUIRE_EMAIL_VERIFICATION: 'treu' })).toThrow();
    expect(() => resolveAuthPolicy({ AUTH_REGISTRATION_ENABLED: 'yes' })).toThrow();
    expect(() => resolveAuthPolicy({ AUTH_EMAIL_PASSWORD_ENABLED: '' })).toThrow();
    expect(() => resolveAuthPolicy({ AUTH_REQUIRE_EMAIL_VERIFICATION: '2' })).toThrow();
    expect(() => resolveAuthPolicy({ AUTH_EMAIL_VERIFICATION_TTL_SECONDS: '0' })).toThrow();
    expect(() => resolveAuthPolicy({ AUTH_SOCIAL_PROVIDERS: 'google,unknown' })).toThrow(
      /AUTH_SOCIAL_PROVIDERS/,
    );
    expect(() => resolveAuthPolicy({ AUTH_SOCIAL_PROVIDERS: 'google,google' })).toThrow(
      /AUTH_SOCIAL_PROVIDERS/,
    );
  });

  it('resolves supported social providers from a comma-separated deployment allowlist', () => {
    expect(
      resolveAuthPolicy({ AUTH_SOCIAL_PROVIDERS: 'google, facebook' }).socialProviders,
    ).toEqual(['google', 'facebook']);
  });

  it('keeps Google login disabled without a client ID and requires a configured ID and origin when enabled', () => {
    expect(resolveAuthPolicy({}).googleLogin).toEqual({ enabled: false });
    expect(() =>
      resolveAuthPolicy({
        AUTH_GOOGLE_ENABLED: 'true',
        AUTH_CONSUMER_ORIGINS: 'https://consumer.example',
      }),
    ).toThrow(/AUTH_GOOGLE_CLIENT_ID/);
    expect(() =>
      resolveAuthPolicy({
        AUTH_GOOGLE_ENABLED: 'true',
        AUTH_GOOGLE_CLIENT_ID: '1234567890-fixture.apps.googleusercontent.com',
      }),
    ).toThrow(/AUTH_CONSUMER_ORIGINS/);
    expect(
      resolveAuthPolicy({
        AUTH_GOOGLE_ENABLED: 'true',
        AUTH_GOOGLE_CLIENT_ID: '1234567890-fixture.apps.googleusercontent.com',
        AUTH_CONSUMER_ORIGINS: 'https://consumer.example',
      }).googleLogin,
    ).toEqual({
      enabled: true,
      clientId: '1234567890-fixture.apps.googleusercontent.com',
    });
  });
});
