import type { Env } from '../../env.js';
import type { PasswordPolicy } from './password-policy.js';
import { resolveConsumerOrigins } from './origin-guard.js';

// Application-owned authentication policy (ADR-0005). Deployment-level
// configuration that controls supported authentication behaviour without
// exposing Better Auth configuration to feature code. The identity
// infrastructure layer translates this policy into Better Auth options per
// request; business feature slices never see either representation.
export interface AuthPolicy {
  // Whether public email/password registration accepts new accounts.
  readonly registrationEnabled: boolean;
  // Whether email/password authentication is available at all.
  readonly emailPasswordEnabled: boolean;
  // Whether an email/password session requires a verified email address.
  // The initial deployment requires verification (GLOSSARY.md).
  readonly requireEmailVerification: boolean;
  readonly socialProviders: readonly SocialProvider[];
  readonly googleLogin:
    { readonly enabled: false } | { readonly enabled: true; readonly clientId: string };
  readonly googleRedirect: { readonly enabled: boolean };
  // Lifetime of Better Auth verification tokens, in seconds.
  readonly emailVerificationTTLSeconds: number;
  readonly passwordPolicy: PasswordPolicy;
}

export type SocialProvider = 'google' | 'facebook';
export const SOCIAL_PROVIDER_DISPLAY_NAMES: Readonly<
  Record<SocialProvider, 'Google' | 'Facebook'>
> = {
  google: 'Google',
  facebook: 'Facebook',
};

// Deployment defaults for the initial single-client release: open
// registration with email/password, gated on verified email.
export const DEFAULT_AUTH_POLICY: AuthPolicy = {
  registrationEnabled: true,
  emailPasswordEnabled: true,
  requireEmailVerification: true,
  socialProviders: [],
  googleLogin: { enabled: false },
  googleRedirect: { enabled: false },
  emailVerificationTTLSeconds: 3600,
  passwordPolicy: {
    minLength: 8,
    maxLength: 128,
    minUppercase: 1,
    minLowercase: 1,
    minDigits: 1,
    minSymbols: 0,
  },
};

function parseFlag(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined) {
    return fallback;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }
  throw new Error(`Invalid boolean for ${name}: expected "true" or "false".`);
}

function parseSocialProviders(value: string | undefined): readonly SocialProvider[] {
  if (value === undefined || value.trim() === '') return [];
  const values = value.split(',').map((provider) => provider.trim().toLowerCase());
  if (
    values.some((provider) => provider !== 'google' && provider !== 'facebook') ||
    new Set(values).size !== values.length
  ) {
    throw new Error(
      'Invalid AUTH_SOCIAL_PROVIDERS: expected a comma-separated list of google,facebook.',
    );
  }
  return values as SocialProvider[];
}

function parsePositiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid positive integer for ${name}.`);
  }
  return parsed;
}

// Resolves the effective policy from Worker environment vars. Absent values
// fall back to the deployment defaults; only the explicit strings "true" /
// "false" (case-insensitive) are accepted. Malformed values reject
// configuration by throwing so a typo such as
// AUTH_REQUIRE_EMAIL_VERIFICATION=treu can never silently disable the
// verification gate (fail closed via the application 500 boundary).
export function resolveAuthPolicy(
  env: Pick<
    Env,
    | 'AUTH_REGISTRATION_ENABLED'
    | 'AUTH_EMAIL_PASSWORD_ENABLED'
    | 'AUTH_REQUIRE_EMAIL_VERIFICATION'
    | 'AUTH_SOCIAL_PROVIDERS'
    | 'AUTH_GOOGLE_ENABLED'
    | 'AUTH_GOOGLE_CLIENT_ID'
    | 'AUTH_GOOGLE_REDIRECT_ENABLED'
    | 'AUTH_CONSUMER_ORIGINS'
    | 'AUTH_EMAIL_VERIFICATION_TTL_SECONDS'
    | 'AUTH_PASSWORD_MIN_LENGTH'
    | 'AUTH_PASSWORD_MAX_LENGTH'
    | 'AUTH_PASSWORD_MIN_UPPERCASE'
    | 'AUTH_PASSWORD_MIN_LOWERCASE'
    | 'AUTH_PASSWORD_MIN_DIGITS'
    | 'AUTH_PASSWORD_MIN_SYMBOLS'
  >,
): AuthPolicy {
  const number = (
    name:
      | 'AUTH_PASSWORD_MIN_LENGTH'
      | 'AUTH_PASSWORD_MAX_LENGTH'
      | 'AUTH_PASSWORD_MIN_UPPERCASE'
      | 'AUTH_PASSWORD_MIN_LOWERCASE'
      | 'AUTH_PASSWORD_MIN_DIGITS'
      | 'AUTH_PASSWORD_MIN_SYMBOLS',
    fallback: number,
  ): number => {
    const value = env[name];
    return value === undefined ? fallback : Number(value);
  };
  return {
    registrationEnabled: parseFlag(
      env.AUTH_REGISTRATION_ENABLED,
      DEFAULT_AUTH_POLICY.registrationEnabled,
      'AUTH_REGISTRATION_ENABLED',
    ),
    emailPasswordEnabled: parseFlag(
      env.AUTH_EMAIL_PASSWORD_ENABLED,
      DEFAULT_AUTH_POLICY.emailPasswordEnabled,
      'AUTH_EMAIL_PASSWORD_ENABLED',
    ),
    requireEmailVerification: parseFlag(
      env.AUTH_REQUIRE_EMAIL_VERIFICATION,
      DEFAULT_AUTH_POLICY.requireEmailVerification,
      'AUTH_REQUIRE_EMAIL_VERIFICATION',
    ),
    socialProviders: parseSocialProviders(env.AUTH_SOCIAL_PROVIDERS),
    googleLogin: resolveGoogleLogin(env),
    googleRedirect: {
      enabled: parseFlag(env.AUTH_GOOGLE_REDIRECT_ENABLED, false, 'AUTH_GOOGLE_REDIRECT_ENABLED'),
    },
    emailVerificationTTLSeconds: parsePositiveInteger(
      env.AUTH_EMAIL_VERIFICATION_TTL_SECONDS,
      DEFAULT_AUTH_POLICY.emailVerificationTTLSeconds,
      'AUTH_EMAIL_VERIFICATION_TTL_SECONDS',
    ),
    passwordPolicy: {
      minLength: number('AUTH_PASSWORD_MIN_LENGTH', DEFAULT_AUTH_POLICY.passwordPolicy.minLength),
      maxLength: number('AUTH_PASSWORD_MAX_LENGTH', DEFAULT_AUTH_POLICY.passwordPolicy.maxLength),
      minUppercase: number(
        'AUTH_PASSWORD_MIN_UPPERCASE',
        DEFAULT_AUTH_POLICY.passwordPolicy.minUppercase,
      ),
      minLowercase: number(
        'AUTH_PASSWORD_MIN_LOWERCASE',
        DEFAULT_AUTH_POLICY.passwordPolicy.minLowercase,
      ),
      minDigits: number('AUTH_PASSWORD_MIN_DIGITS', DEFAULT_AUTH_POLICY.passwordPolicy.minDigits),
      minSymbols: number(
        'AUTH_PASSWORD_MIN_SYMBOLS',
        DEFAULT_AUTH_POLICY.passwordPolicy.minSymbols,
      ),
    },
  };
}

function resolveGoogleLogin(
  env: Pick<Env, 'AUTH_GOOGLE_ENABLED' | 'AUTH_GOOGLE_CLIENT_ID' | 'AUTH_CONSUMER_ORIGINS'>,
): AuthPolicy['googleLogin'] {
  const enabled = parseFlag(env.AUTH_GOOGLE_ENABLED, false, 'AUTH_GOOGLE_ENABLED');
  if (!enabled) return { enabled: false };
  const clientId = env.AUTH_GOOGLE_CLIENT_ID?.trim() ?? '';
  if (!/^\d+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
    throw new Error('Invalid AUTH_GOOGLE_CLIENT_ID for enabled Google login.');
  }
  if (resolveConsumerOrigins(env.AUTH_CONSUMER_ORIGINS).length === 0) {
    throw new Error('AUTH_CONSUMER_ORIGINS must include an exact origin for enabled Google login.');
  }
  return { enabled: true, clientId };
}
