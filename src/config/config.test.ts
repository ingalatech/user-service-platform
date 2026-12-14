import { describe, expect, it, vi } from 'vitest';
import {
  assertValidNonSecretConfig,
  readEffectiveEnvironment,
  resolveEffectiveConfig,
  type EffectiveConfig,
} from './config.js';
import {
  ENVIRONMENT_PROFILES,
  COMPILED_CONFIG_DEFINE_NAME,
  LOCAL_PROFILE,
  NON_SECRET_VAR_NAMES,
  parseNonSecretProfile,
  PRODUCTION_PROFILE,
  SANDBOX_PROFILE,
  SECRET_VAR_NAMES,
  type NonSecretProfile,
} from './profiles.js';

// Seam under test (ticket #57, spec #8): the environment configuration
// boundary. Versioned non-secret profiles plus same-name runtime overrides
// resolve to one validated effective configuration. No runtime, database or
// auth engine is involved.
describe('environment profiles', () => {
  it('covers exactly the canonical local, sandbox and production environments', () => {
    expect(Object.keys(ENVIRONMENT_PROFILES).sort()).toEqual(['local', 'production', 'sandbox']);
  });

  it('gives every profile a complete value for each canonical runtime variable name', () => {
    for (const profile of [LOCAL_PROFILE, SANDBOX_PROFILE, PRODUCTION_PROFILE]) {
      expect(Object.keys(profile).sort()).toEqual([...NON_SECRET_VAR_NAMES].sort());
      for (const name of NON_SECRET_VAR_NAMES) {
        expect(typeof profile[name]).toBe('string');
      }
    }
  });

  it('uses the local deployment defaults for the local profile', () => {
    expect(LOCAL_PROFILE).toMatchObject({
      ENVIRONMENT: 'local',
      AUTH_REGISTRATION_ENABLED: 'true',
      AUTH_EMAIL_PASSWORD_ENABLED: 'true',
      AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
    });
  });

  it('defaults direct-browser consumer origins to same-origin-only in every profile', () => {
    for (const profile of [LOCAL_PROFILE, SANDBOX_PROFILE, PRODUCTION_PROFILE]) {
      expect(profile.AUTH_CONSUMER_ORIGINS).toBe('');
    }
  });

  it('does not compile remote values into profiles', () => {
    expect(SANDBOX_PROFILE).toBe(LOCAL_PROFILE);
    expect(PRODUCTION_PROFILE).toBe(LOCAL_PROFILE);
  });

  it('freezes versioned profiles so runtime code cannot mutate them', () => {
    for (const profile of [LOCAL_PROFILE, SANDBOX_PROFILE, PRODUCTION_PROFILE]) {
      expect(Object.isFrozen(profile)).toBe(true);
    }
  });

  it('never carries known secret inputs in versioned profiles', () => {
    for (const profile of [LOCAL_PROFILE, SANDBOX_PROFILE, PRODUCTION_PROFILE]) {
      for (const secret of SECRET_VAR_NAMES) {
        expect(profile).not.toHaveProperty(secret);
      }
      // Allow-list assertion: every profile key is a known non-secret
      // variable name, so a secret-bearing key cannot slip in unnoticed.
      for (const key of Object.keys(profile)) {
        expect(NON_SECRET_VAR_NAMES as readonly string[]).toContain(key);
      }
    }
  });

  it('rejects a compiled profile whose keys diverge from the canonical source', () => {
    const missing = Object.fromEntries(
      Object.entries(LOCAL_PROFILE).filter(([name]) => name !== 'AUTH_APP_NAME'),
    );
    expect(() => parseNonSecretProfile(missing)).toThrow(/compiled profile keys/);
    expect(() =>
      parseNonSecretProfile({ ...LOCAL_PROFILE, UNEXPECTED_BINDING: 'ignored' }),
    ).toThrow(/compiled profile keys/);
  });
});

describe('resolveEffectiveConfig', () => {
  it('reads the profile from Wrangler define substitution when present', () => {
    const compiledProfile = {
      ...LOCAL_PROFILE,
      ENVIRONMENT: 'production',
      AUTH_APP_NAME: 'Bundled User Service',
    } satisfies NonSecretProfile;
    vi.stubGlobal(COMPILED_CONFIG_DEFINE_NAME, compiledProfile);

    try {
      const effective = resolveEffectiveConfig({
        environment: 'local',
        runtime: { AUTH_APP_NAME: 'Local Override' },
      });
      expect(effective.config).toEqual(compiledProfile);
      expect(effective.environment).toBe('production');
      expect(readEffectiveEnvironment({ ENVIRONMENT: 'local' })).toBe('production');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses the compiled profile and ignores same-name runtime bindings', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const compiledProfile = {
      ...LOCAL_PROFILE,
      ENVIRONMENT: 'sandbox',
      AUTH_APP_NAME: 'Compiled User Service',
      AUTH_MAIL_TRANSPORT: 'smtp',
    } satisfies NonSecretProfile;
    const warningState = new Set<string>();

    try {
      const effective = resolveEffectiveConfig({
        environment: 'sandbox',
        compiledProfile,
        runtime: {
          ENVIRONMENT: 'sandbox',
          AUTH_APP_NAME: 'Dashboard Override',
          AUTH_MAIL_TRANSPORT: 'inmemory',
          SMTP_PASSWORD: 'secret-marker',
        },
        warningState,
      });

      expect(effective.config).toEqual(compiledProfile);
      expect(warn).toHaveBeenCalledWith(
        JSON.stringify({
          level: 'warn',
          event: 'config.runtime-binding-ignored',
          bindings: ['ENVIRONMENT', 'AUTH_MAIL_TRANSPORT', 'AUTH_APP_NAME'],
        }),
      );
      expect(warn.mock.calls.join(' ')).not.toContain('secret-marker');

      resolveEffectiveConfig({
        compiledProfile,
        runtime: {
          ENVIRONMENT: 'sandbox',
          AUTH_APP_NAME: 'Dashboard Override',
          AUTH_MAIL_TRANSPORT: 'inmemory',
        },
        warningState,
      });
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('selects the local profile when no environment is provided', () => {
    const effective: EffectiveConfig = resolveEffectiveConfig({ runtime: {} });
    expect(effective.environment).toBe('local');
    expect(effective.config).toEqual(LOCAL_PROFILE);
  });

  it('keeps remote configuration values unset until runtime vars arrive', () => {
    const sandbox = resolveEffectiveConfig({ environment: 'sandbox', runtime: {} });
    const production = resolveEffectiveConfig({ environment: 'production', runtime: {} });
    expect(sandbox.config.AUTH_MAIL_TRANSPORT).toBe('');
    expect(production.config.AUTH_MAIL_TRANSPORT).toBe('');
  });

  it('lets same-name runtime values override profile values', () => {
    const effective = resolveEffectiveConfig({
      environment: 'local',
      runtime: { AUTH_REGISTRATION_ENABLED: 'false', AUTH_APP_NAME: 'Local Suite' },
    });
    expect(effective.config.AUTH_REGISTRATION_ENABLED).toBe('false');
    expect(effective.config.AUTH_APP_NAME).toBe('Local Suite');
    expect(effective.config.AUTH_EMAIL_PASSWORD_ENABLED).toBe(
      LOCAL_PROFILE.AUTH_EMAIL_PASSWORD_ENABLED,
    );
  });

  it('ignores undefined runtime values so they never blank profile defaults', () => {
    const effective = resolveEffectiveConfig({
      environment: 'local',
      runtime: { AUTH_APP_NAME: undefined },
    });
    expect(effective.config.AUTH_APP_NAME).toBe(LOCAL_PROFILE.AUTH_APP_NAME);
  });

  it('never lets runtime secrets enter the merged non-secret configuration', () => {
    const effective = resolveEffectiveConfig({
      environment: 'local',
      runtime: {
        BETTER_AUTH_SECRET: 'super-secret-value',
        RESEND_API_KEY: 're_secret_value',
        SMTP_USER: 'mailer@example.com',
        SMTP_PASSWORD: 'smtp_secret_value',
        AUTH_APP_NAME: 'Local Suite',
      },
    });
    expect(JSON.stringify(effective.config)).not.toContain('super-secret-value');
    expect(JSON.stringify(effective.config)).not.toContain('re_secret_value');
    expect(JSON.stringify(effective.config)).not.toContain('smtp_secret_value');
    expect(effective.config).not.toHaveProperty('BETTER_AUTH_SECRET');
    expect(effective.config).not.toHaveProperty('RESEND_API_KEY');
    expect(effective.config).not.toHaveProperty('SMTP_USER');
    expect(effective.config).not.toHaveProperty('SMTP_PASSWORD');
    expect(effective.config.AUTH_APP_NAME).toBe('Local Suite');
  });

  it('maps the legacy staging name onto the sandbox profile without adding staging config', () => {
    const effective = resolveEffectiveConfig({ environment: 'staging', runtime: {} });
    expect(effective.environment).toBe('sandbox');
    expect(effective.config.ENVIRONMENT).toBe('sandbox');
    expect(Object.keys(ENVIRONMENT_PROFILES)).not.toContain('staging');
  });

  it('keeps the isolated test context on the local profile shape', () => {
    const effective = resolveEffectiveConfig({
      environment: 'test',
      runtime: { AUTH_REGISTRATION_ENABLED: 'true' },
    });
    expect(effective.environment).toBe('test');
    expect(effective.config.AUTH_REGISTRATION_ENABLED).toBe('true');
  });

  it('rejects unknown environments with a redacted error', () => {
    expect(() => resolveEffectiveConfig({ environment: 'qa', runtime: {} })).toThrow(
      /local.*sandbox.*production/,
    );
  });

  it('rejects malformed boolean overrides instead of silently changing policy', () => {
    expect(() =>
      resolveEffectiveConfig({
        environment: 'local',
        runtime: { AUTH_REQUIRE_EMAIL_VERIFICATION: 'treu' },
      }),
    ).toThrow(/AUTH_REQUIRE_EMAIL_VERIFICATION/);
  });

  it('defaults Administrator invitations to 24 hours and rejects unsafe TTL values', () => {
    expect(
      resolveEffectiveConfig({ environment: 'local', runtime: {} }).config
        .ADMIN_INVITATION_TTL_SECONDS,
    ).toBe('86400');
    expect(() =>
      resolveEffectiveConfig({
        environment: 'local',
        runtime: { ADMIN_INVITATION_TTL_SECONDS: '0' },
      }),
    ).toThrow(/ADMIN_INVITATION_TTL_SECONDS/);
    expect(() =>
      resolveEffectiveConfig({
        environment: 'local',
        runtime: { ADMIN_INVITATION_TTL_SECONDS: 'not-a-number' },
      }),
    ).toThrow(/ADMIN_INVITATION_TTL_SECONDS/);
  });

  it('rejects password category minima whose combined requirement cannot fit', () => {
    expect(() =>
      resolveEffectiveConfig({
        environment: 'local',
        runtime: {
          AUTH_PASSWORD_MIN_LENGTH: '4',
          AUTH_PASSWORD_MAX_LENGTH: '4',
          AUTH_PASSWORD_MIN_UPPERCASE: '2',
          AUTH_PASSWORD_MIN_LOWERCASE: '1',
          AUTH_PASSWORD_MIN_DIGITS: '1',
          AUTH_PASSWORD_MIN_SYMBOLS: '1',
        },
      }),
    ).toThrow(/AUTH_PASSWORD_MAX_LENGTH/);
  });

  it('accepts category minima that exactly fit the maximum password length', () => {
    const effective = resolveEffectiveConfig({
      environment: 'local',
      runtime: {
        AUTH_PASSWORD_MIN_LENGTH: '5',
        AUTH_PASSWORD_MAX_LENGTH: '5',
        AUTH_PASSWORD_MIN_UPPERCASE: '2',
        AUTH_PASSWORD_MIN_LOWERCASE: '1',
        AUTH_PASSWORD_MIN_DIGITS: '1',
        AUTH_PASSWORD_MIN_SYMBOLS: '1',
      },
    });

    expect(effective.config.AUTH_PASSWORD_MAX_LENGTH).toBe('5');
  });

  it('rejects unknown mail transports', () => {
    expect(() =>
      resolveEffectiveConfig({
        environment: 'local',
        runtime: { AUTH_MAIL_TRANSPORT: 'sendmail' },
      }),
    ).toThrow(/AUTH_MAIL_TRANSPORT/);
  });

  it('accepts the SMTP transport and its TLS mode values', () => {
    expect(
      resolveEffectiveConfig({
        environment: 'local',
        runtime: {
          AUTH_MAIL_TRANSPORT: 'smtp',
          SMTP_HOST: 'smtp.example.com',
          SMTP_PORT: '587',
          SMTP_SECURE: 'false',
        },
      }).config.AUTH_MAIL_TRANSPORT,
    ).toBe('smtp');
    expect(
      resolveEffectiveConfig({
        environment: 'local',
        runtime: { AUTH_MAIL_TRANSPORT: 'smtp', SMTP_SECURE: 'true' },
      }).config.SMTP_SECURE,
    ).toBe('true');
  });

  it('rejects malformed SMTP TLS modes instead of silently changing transport security', () => {
    expect(() =>
      resolveEffectiveConfig({
        environment: 'local',
        runtime: { SMTP_SECURE: 'starttls' },
      }),
    ).toThrow(/SMTP_SECURE/);
  });

  it('validates exact HTTPS Google redirect and registered consumer completions only when enabled', () => {
    expect(() => resolveEffectiveConfig({ environment: 'test', runtime: {} })).not.toThrow();
    const valid = {
      AUTH_GOOGLE_REDIRECT_ENABLED: 'true',
      AUTH_GOOGLE_CLIENT_ID: '1234567890-fixture.apps.googleusercontent.com',
      AUTH_GOOGLE_REDIRECT_URI: 'https://identity.example.test/v1/auth/google/callback',
      AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
        'https://consumer.example.test': 'https://consumer.example.test/auth/complete',
      }),
      AUTH_CONSUMER_ORIGINS: 'https://consumer.example.test',
    };
    expect(() => resolveEffectiveConfig({ environment: 'test', runtime: valid })).not.toThrow();
    expect(() =>
      resolveEffectiveConfig({
        environment: 'test',
        runtime: {
          ...valid,
          AUTH_GOOGLE_CONSUMER_REDIRECTS:
            '{"https://other.example.test":"https://other.example.test/"}',
        },
      }),
    ).toThrow(/registered Consumer Origin/);
    expect(() =>
      resolveEffectiveConfig({
        environment: 'test',
        runtime: {
          ...valid,
          AUTH_GOOGLE_REDIRECT_URI: 'https://identity.example.test/callback?returnTo=x',
        },
      }),
    ).toThrow(/HTTPS redirect URI/);
  });

  it.each(['localhost', '127.0.0.1', '[::1]'])(
    'accepts an explicitly registered HTTP completion at loopback host %s',
    (host) => {
      const origin = `http://${host}:4321`;
      const loopbackConfig = {
        AUTH_GOOGLE_REDIRECT_ENABLED: 'true',
        AUTH_GOOGLE_CLIENT_ID: '1234567890-fixture.apps.googleusercontent.com',
        AUTH_GOOGLE_REDIRECT_URI: 'https://identity.example.test/v1/auth/google/callback',
        AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
          [origin]: `${origin}/auth/complete`,
        }),
        AUTH_CONSUMER_ORIGINS: origin,
      };

      expect(() =>
        resolveEffectiveConfig({ environment: 'test', runtime: loopbackConfig }),
      ).not.toThrow();
    },
  );

  it.each([
    [
      'remote HTTP origin',
      'http://consumer.example.test:4321',
      'http://consumer.example.test:4321/auth/complete',
    ],
    ['mismatched loopback port', 'http://localhost:4321', 'http://localhost:4322/auth/complete'],
    ['mismatched loopback host', 'http://localhost:4321', 'http://127.0.0.1:4321/auth/complete'],
  ])('rejects %s for a Google completion', (_label, origin, completion) => {
    expect(() =>
      resolveEffectiveConfig({
        environment: 'test',
        runtime: {
          AUTH_GOOGLE_REDIRECT_ENABLED: 'true',
          AUTH_GOOGLE_CLIENT_ID: '1234567890-fixture.apps.googleusercontent.com',
          AUTH_GOOGLE_REDIRECT_URI: 'https://identity.example.test/v1/auth/google/callback',
          AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({ [origin]: completion }),
          AUTH_CONSUMER_ORIGINS: origin,
        },
      }),
    ).toThrow(/registered Consumer Origin/);
  });

  it('allows a localhost HTTP Google callback only in the local development environment', () => {
    const local = {
      AUTH_GOOGLE_REDIRECT_ENABLED: 'true',
      AUTH_GOOGLE_CLIENT_ID: '1234567890-fixture.apps.googleusercontent.com',
      AUTH_GOOGLE_REDIRECT_URI: 'http://localhost:8787/v1/auth/google/callback',
      AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
        'http://localhost:4321': 'http://localhost:4321/auth/complete',
      }),
      AUTH_CONSUMER_ORIGINS: 'http://localhost:4321',
    };

    expect(() => resolveEffectiveConfig({ environment: 'local', runtime: local })).not.toThrow();
    for (const environment of ['test', 'sandbox', 'production']) {
      expect(() => resolveEffectiveConfig({ environment, runtime: local })).toThrow(
        /HTTPS redirect URI/,
      );
    }
  });

  it.each(['sandbox', 'production'])(
    'rejects a loopback HTTP Google callback in the compiled %s profile',
    (environment) => {
      const redirectUri = 'http://localhost:8787/v1/auth/google/callback';
      const consumerOrigin = 'http://localhost:4321';
      const compiledRemote = {
        ...PRODUCTION_PROFILE,
        ENVIRONMENT: environment,
        AUTH_GOOGLE_REDIRECT_ENABLED: 'true',
        AUTH_GOOGLE_CLIENT_ID: '1234567890-compiled.apps.googleusercontent.com',
        AUTH_GOOGLE_REDIRECT_URI: redirectUri,
        AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
          [consumerOrigin]: `${consumerOrigin}/auth/complete`,
        }),
        AUTH_CONSUMER_ORIGINS: consumerOrigin,
      } satisfies NonSecretProfile;
      expect(() =>
        resolveEffectiveConfig({
          compiledProfile: compiledRemote,
          runtime: {
            AUTH_GOOGLE_REDIRECT_URI: 'https://ignored.example.test/v1/auth/google/callback',
          },
        }),
      ).toThrow(/HTTPS redirect URI/);
    },
  );

  it.each(['localhost', '127.0.0.1', '[::1]'])(
    'accepts the canonical loopback host %s for a local HTTP Google callback',
    (host) => {
      const redirectUri = `http://${host}:8787/v1/auth/google/callback`;
      expect(() =>
        resolveEffectiveConfig({
          environment: 'local',
          runtime: {
            AUTH_GOOGLE_REDIRECT_ENABLED: 'true',
            AUTH_GOOGLE_CLIENT_ID: '1234567890-fixture.apps.googleusercontent.com',
            AUTH_GOOGLE_REDIRECT_URI: redirectUri,
            AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
              'http://localhost:4321': 'http://localhost:4321/auth/complete',
            }),
            AUTH_CONSUMER_ORIGINS: 'http://localhost:4321',
          },
        }),
      ).not.toThrow();
    },
  );

  it.each([
    ['remote HTTP host', 'http://identity.example.test:8787/v1/auth/google/callback'],
    ['wrong callback path', 'http://localhost:8787/callback'],
    ['query string', 'http://localhost:8787/v1/auth/google/callback?returnTo=x'],
    ['fragment', 'http://localhost:8787/v1/auth/google/callback#fragment'],
    ['credentials', 'http://user:pass@localhost:8787/v1/auth/google/callback'],
    ['noncanonical loopback alias', 'http://localhost.:8787/v1/auth/google/callback'],
    ['noncanonical hostname case', 'http://LOCALHOST:8787/v1/auth/google/callback'],
    ['noncanonical default port', 'http://localhost:80/v1/auth/google/callback'],
  ])('rejects local HTTP Google callback with %s', (_label, redirectUri) => {
    expect(() =>
      resolveEffectiveConfig({
        environment: 'local',
        runtime: {
          AUTH_GOOGLE_REDIRECT_ENABLED: 'true',
          AUTH_GOOGLE_CLIENT_ID: '1234567890-fixture.apps.googleusercontent.com',
          AUTH_GOOGLE_REDIRECT_URI: redirectUri,
          AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
            'http://localhost:4321': 'http://localhost:4321/auth/complete',
          }),
          AUTH_CONSUMER_ORIGINS: 'http://localhost:4321',
        },
      }),
    ).toThrow(/HTTPS redirect URI/);
  });

  it('accepts loopback HTTP in a compiled profile after profile-key validation', () => {
    const origin = 'http://localhost:4321';
    const compiledProfile = {
      ...LOCAL_PROFILE,
      ENVIRONMENT: 'production',
      AUTH_GOOGLE_REDIRECT_ENABLED: 'true',
      AUTH_GOOGLE_CLIENT_ID: '1234567890-compiled.apps.googleusercontent.com',
      AUTH_GOOGLE_REDIRECT_URI: 'https://identity.example.test/v1/auth/google/callback',
      AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
        [origin]: `${origin}/auth/complete`,
      }),
      AUTH_CONSUMER_ORIGINS: origin,
    } satisfies NonSecretProfile;

    expect(() =>
      resolveEffectiveConfig({
        compiledProfile,
        runtime: { AUTH_CONSUMER_ORIGINS: 'https://ignored.test' },
      }),
    ).not.toThrow();
  });

  it('never echoes runtime values in validation errors', () => {
    let message = '';
    try {
      resolveEffectiveConfig({
        environment: 'local',
        runtime: {
          AUTH_REQUIRE_EMAIL_VERIFICATION: 'treu-super-secret-marker',
          RESEND_API_KEY: 're_secret_marker',
        },
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message.length).toBeGreaterThan(0);
    expect(message).not.toContain('treu-super-secret-marker');
    expect(message).not.toContain('re_secret_marker');
  });
});

describe('assertValidNonSecretConfig', () => {
  it('accepts the existing isolated test environment inputs', () => {
    expect(() => {
      assertValidNonSecretConfig({
        ENVIRONMENT: 'test',
        AUTH_REGISTRATION_ENABLED: 'true',
        AUTH_EMAIL_PASSWORD_ENABLED: 'true',
        AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
      });
    }).not.toThrow();
  });

  it('rejects malformed values at the application boundary', () => {
    expect(() => {
      assertValidNonSecretConfig({
        ENVIRONMENT: 'local',
        AUTH_REGISTRATION_ENABLED: 'yes',
      });
    }).toThrow(/AUTH_REGISTRATION_ENABLED/);
  });
});
