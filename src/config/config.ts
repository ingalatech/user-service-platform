import {
  LOCAL_PROFILE,
  NON_SECRET_VAR_NAMES,
  parseNonSecretProfile,
  type CanonicalEnvironment,
  type NonSecretProfile,
} from './profiles.js';

declare const __USER_SERVICE_COMPILED_CONFIG__: NonSecretProfile | undefined;

// Resolved operational context. `test` is the isolated automated-test
// context: it reuses the local non-secret shape but is never a deployment
// target. The legacy `staging` runtime value normalizes to `sandbox`; no
// staging profile, variable or documentation is introduced.
export type ResolvedEnvironment = CanonicalEnvironment | 'test';

export interface EffectiveConfig {
  readonly environment: ResolvedEnvironment;
  // Merged non-secret configuration only. Secrets passed alongside the
  // runtime input are never copied here; callers hand them directly to the
  // identity resolvers that require them.
  readonly config: NonSecretProfile;
}

export interface ResolveEffectiveConfigInput {
  readonly environment?: string;
  // Test/release seam for the same profile Wrangler injects through `define`.
  // Production callers omit this and receive the bundled value automatically.
  readonly compiledProfile?: NonSecretProfile;
  // Raw runtime values (Worker bindings or `.env` overrides). They are merged
  // only when no compiled profile is present; compiled deployments ignore
  // same-name runtime bindings. Secrets and unknown keys are ignored.
  readonly runtime?: Record<string, unknown>;
  readonly warningState?: Set<string>;
}

function isExplicitLoopbackHttpOrigin(origin: URL): boolean {
  return (
    origin.protocol === 'http:' &&
    (origin.hostname === 'localhost' ||
      origin.hostname === '127.0.0.1' ||
      origin.hostname === '[::1]')
  );
}

function readCompiledProfile(): NonSecretProfile | undefined {
  if (typeof __USER_SERVICE_COMPILED_CONFIG__ === 'undefined') {
    return undefined;
  }
  return parseNonSecretProfile(__USER_SERVICE_COMPILED_CONFIG__);
}

export function readEffectiveEnvironment(
  runtime: {
    readonly ENVIRONMENT?: unknown;
  } = {},
  warningState?: Set<string>,
): string {
  return resolveEffectiveConfig({ runtime, warningState }).environment;
}

function warnIgnoredRuntimeBindings(
  compiledProfile: NonSecretProfile,
  runtime: Record<string, unknown>,
  warningState: Set<string>,
): void {
  const bindings = NON_SECRET_VAR_NAMES.filter((name) =>
    Object.prototype.hasOwnProperty.call(runtime, name),
  );
  if (bindings.length === 0) return;
  const signature = bindings.join('\u0000');
  if (warningState.size > 0 || warningState.has(signature)) return;
  warningState.add(signature);
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'config.runtime-binding-ignored',
      bindings,
    }),
  );
}

// Normalizes a raw environment name (`parseDontValidate`: returns the
// refined value instead of check-and-forget). Unknown names fail early with
// a redacted error that names the canonical environments but never echoes
// the offending value.
function normalizeEnvironmentName(value: string | undefined): ResolvedEnvironment {
  const normalized = (value ?? 'local').trim().toLowerCase();
  if (normalized === 'local') {
    return 'local';
  }
  if (normalized === 'sandbox') {
    return 'sandbox';
  }
  if (normalized === 'production') {
    return 'production';
  }
  if (normalized === 'staging') {
    return 'sandbox';
  }
  if (normalized === 'test') {
    return 'test';
  }
  throw new Error(
    'Configuration error: ENVIRONMENT must be one of "local", "sandbox" or "production".',
  );
}

function parseBooleanFlag(name: string, value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`Configuration error: ${name} must be "true" or "false".`);
}

function validateProfile(environment: ResolvedEnvironment, config: NonSecretProfile): void {
  parseBooleanFlag('AUTH_REGISTRATION_ENABLED', config.AUTH_REGISTRATION_ENABLED);
  parseBooleanFlag('AUTH_EMAIL_PASSWORD_ENABLED', config.AUTH_EMAIL_PASSWORD_ENABLED);
  parseBooleanFlag('AUTH_REQUIRE_EMAIL_VERIFICATION', config.AUTH_REQUIRE_EMAIL_VERIFICATION);
  const googleEnabled = parseBooleanFlag('AUTH_GOOGLE_ENABLED', config.AUTH_GOOGLE_ENABLED);
  const googleRedirectEnabled = parseBooleanFlag(
    'AUTH_GOOGLE_REDIRECT_ENABLED',
    config.AUTH_GOOGLE_REDIRECT_ENABLED,
  );
  if (
    googleEnabled &&
    !/^\d+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(config.AUTH_GOOGLE_CLIENT_ID)
  ) {
    throw new Error(
      'Configuration error: AUTH_GOOGLE_CLIENT_ID must be a Google web client ID when AUTH_GOOGLE_ENABLED is true.',
    );
  }
  if (googleRedirectEnabled) {
    let mapping: unknown;
    try {
      mapping = JSON.parse(config.AUTH_GOOGLE_CONSUMER_REDIRECTS);
    } catch {
      throw new Error('Configuration error: AUTH_GOOGLE_CONSUMER_REDIRECTS must be a JSON object.');
    }
    const redirectUri = config.AUTH_GOOGLE_REDIRECT_URI.trim();
    let parsedRedirectUri: URL | undefined;
    try {
      parsedRedirectUri = new URL(redirectUri);
    } catch {
      parsedRedirectUri = undefined;
    }
    const secureRedirectUri = parsedRedirectUri?.protocol === 'https:';
    const localLoopbackRedirectUri =
      environment === 'local' &&
      parsedRedirectUri !== undefined &&
      isExplicitLoopbackHttpOrigin(parsedRedirectUri) &&
      parsedRedirectUri.href === redirectUri;
    if (
      parsedRedirectUri === undefined ||
      (!secureRedirectUri && !localLoopbackRedirectUri) ||
      parsedRedirectUri.pathname !== '/v1/auth/google/callback' ||
      parsedRedirectUri.search !== '' ||
      parsedRedirectUri.hash !== '' ||
      parsedRedirectUri.username !== '' ||
      parsedRedirectUri.password !== '' ||
      !/^\d+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(config.AUTH_GOOGLE_CLIENT_ID)
    ) {
      throw new Error(
        'Configuration error: Google redirect OAuth requires an HTTPS redirect URI, or local loopback HTTP, and a valid client ID.',
      );
    }
    if (
      typeof mapping !== 'object' ||
      mapping === null ||
      Array.isArray(mapping) ||
      Object.keys(mapping).length === 0
    ) {
      throw new Error(
        'Configuration error: AUTH_GOOGLE_CONSUMER_REDIRECTS must register consumers.',
      );
    }
    for (const [origin, destination] of Object.entries(mapping)) {
      let parsedOrigin: URL;
      let parsedDestination: URL;
      try {
        parsedOrigin = new URL(origin);
        parsedDestination = new URL(String(destination));
      } catch {
        throw new Error(
          'Configuration error: Google consumer origins and redirect URLs must be absolute URLs.',
        );
      }
      if (
        !config.AUTH_CONSUMER_ORIGINS.split(',')
          .map((value) => value.trim())
          .includes(origin) ||
        parsedOrigin.origin !== origin ||
        (parsedDestination.protocol !== 'https:' &&
          !(
            isExplicitLoopbackHttpOrigin(parsedOrigin) && parsedDestination.protocol === 'http:'
          )) ||
        parsedDestination.origin !== origin ||
        parsedDestination.username ||
        parsedDestination.password ||
        parsedDestination.hash
      ) {
        throw new Error(
          'Configuration error: each Google completion URL must be HTTPS, or explicitly registered loopback HTTP, on its exact registered Consumer Origin.',
        );
      }
    }
  }
  const socialProviders = config.AUTH_SOCIAL_PROVIDERS.split(',').map((provider) =>
    provider.trim(),
  );
  if (
    socialProviders.some(
      (provider) => provider !== '' && provider !== 'google' && provider !== 'facebook',
    )
  ) {
    throw new Error(
      'Configuration error: AUTH_SOCIAL_PROVIDERS may contain only "google" and "facebook".',
    );
  }
  if (new Set(socialProviders.filter(Boolean)).size !== socialProviders.filter(Boolean).length) {
    throw new Error('Configuration error: AUTH_SOCIAL_PROVIDERS must not contain duplicates.');
  }
  const emailVerificationTTL = Number(config.AUTH_EMAIL_VERIFICATION_TTL_SECONDS.trim());
  if (!Number.isSafeInteger(emailVerificationTTL) || emailVerificationTTL < 1) {
    throw new Error(
      'Configuration error: AUTH_EMAIL_VERIFICATION_TTL_SECONDS must be a positive integer.',
    );
  }
  const invitationTTL = Number(config.ADMIN_INVITATION_TTL_SECONDS.trim());
  if (!Number.isSafeInteger(invitationTTL) || invitationTTL < 60 || invitationTTL > 2_592_000) {
    throw new Error(
      'Configuration error: ADMIN_INVITATION_TTL_SECONDS must be an integer from 60 to 2592000.',
    );
  }
  for (const [name, value] of [
    ['AUTH_PASSWORD_MIN_LENGTH', config.AUTH_PASSWORD_MIN_LENGTH],
    ['AUTH_PASSWORD_MAX_LENGTH', config.AUTH_PASSWORD_MAX_LENGTH],
    ['AUTH_PASSWORD_MIN_UPPERCASE', config.AUTH_PASSWORD_MIN_UPPERCASE],
    ['AUTH_PASSWORD_MIN_LOWERCASE', config.AUTH_PASSWORD_MIN_LOWERCASE],
    ['AUTH_PASSWORD_MIN_DIGITS', config.AUTH_PASSWORD_MIN_DIGITS],
    ['AUTH_PASSWORD_MIN_SYMBOLS', config.AUTH_PASSWORD_MIN_SYMBOLS],
  ] as const) {
    const parsed = Number(value.trim());
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 128) {
      throw new Error(`Configuration error: ${name} must be an integer from 0 to 128.`);
    }
  }
  const passwordMinLength = Number(config.AUTH_PASSWORD_MIN_LENGTH.trim());
  const passwordMaxLength = Number(config.AUTH_PASSWORD_MAX_LENGTH.trim());
  const requiredCategoryLength =
    Number(config.AUTH_PASSWORD_MIN_UPPERCASE.trim()) +
    Number(config.AUTH_PASSWORD_MIN_LOWERCASE.trim()) +
    Number(config.AUTH_PASSWORD_MIN_DIGITS.trim()) +
    Number(config.AUTH_PASSWORD_MIN_SYMBOLS.trim());
  if (passwordMinLength < 1 || passwordMaxLength < passwordMinLength) {
    throw new Error(
      'Configuration error: AUTH_PASSWORD_MIN_LENGTH and AUTH_PASSWORD_MAX_LENGTH are invalid.',
    );
  }
  if (requiredCategoryLength > passwordMaxLength) {
    throw new Error(
      'Configuration error: AUTH_PASSWORD_MAX_LENGTH cannot fit the required character categories.',
    );
  }
  for (const [name, value] of [
    ['AUTH_PASSWORD_MIN_UPPERCASE', config.AUTH_PASSWORD_MIN_UPPERCASE],
    ['AUTH_PASSWORD_MIN_LOWERCASE', config.AUTH_PASSWORD_MIN_LOWERCASE],
    ['AUTH_PASSWORD_MIN_DIGITS', config.AUTH_PASSWORD_MIN_DIGITS],
    ['AUTH_PASSWORD_MIN_SYMBOLS', config.AUTH_PASSWORD_MIN_SYMBOLS],
  ] as const) {
    if (Number(value) > passwordMaxLength) {
      throw new Error(`Configuration error: ${name} cannot exceed AUTH_PASSWORD_MAX_LENGTH.`);
    }
  }
  const transport = config.AUTH_MAIL_TRANSPORT.trim().toLowerCase();
  if (
    transport !== '' &&
    transport !== 'inmemory' &&
    transport !== 'resend' &&
    transport !== 'smtp'
  ) {
    throw new Error(
      'Configuration error: AUTH_MAIL_TRANSPORT must be "inmemory", "resend" or "smtp" when set.',
    );
  }
  const secure = config.SMTP_SECURE.trim().toLowerCase();
  if (secure !== '' && secure !== 'true' && secure !== 'false') {
    throw new Error('Configuration error: SMTP_SECURE must be "true" or "false" when set.');
  }
  validateAuthActionUrl(
    'AUTH_VERIFY_EMAIL_ACTION_URL',
    config.AUTH_VERIFY_EMAIL_ACTION_URL,
    config.ENVIRONMENT,
  );
  validateAuthActionUrl(
    'AUTH_RESET_PASSWORD_ACTION_URL',
    config.AUTH_RESET_PASSWORD_ACTION_URL,
    config.ENVIRONMENT,
  );
}

// Loopback hosts permitted for plain-HTTP action pages in local/test
// development (ticket #77): `localhost`, the IPv4 loopback range and the IPv6
// loopback address. Bracketed IPv6 literals are unwrapped before comparison.
function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (normalized === 'localhost' || normalized === '::1') {
    return true;
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized);
}

// Validates one canonical auth action URL slot (ticket #77). Empty means the
// service-owned fallback page. Configured values must be absolute http(s)
// action-page URLs without credentials or fragments; sandbox/production
// custom targets require HTTPS while local/test allow plain HTTP only for
// localhost/loopback development. Every failure names only the variable and
// the expected shape, never the supplied value.
function validateAuthActionUrl(name: string, value: string, environment: string): void {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Configuration error: ${name} must be an absolute http(s) action URL without credentials or fragments.`,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Configuration error: ${name} must be an absolute http(s) action URL without credentials or fragments.`,
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.hash.length > 0) {
    throw new Error(
      `Configuration error: ${name} must be an absolute http(s) action URL without credentials or fragments.`,
    );
  }
  const normalizedEnv = environment.trim().toLowerCase();
  const productionLike =
    normalizedEnv === 'sandbox' || normalizedEnv === 'staging' || normalizedEnv === 'production';
  if (productionLike) {
    if (parsed.protocol !== 'https:') {
      throw new Error(
        `Configuration error: ${name} must be an absolute https action URL without credentials or fragments.`,
      );
    }
    return;
  }
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
    throw new Error(
      `Configuration error: ${name} must be an absolute https action URL or an http action URL for localhost/loopback development without credentials or fragments.`,
    );
  }
}

// Resolves the effective non-secret configuration. Remote bundles use the
// complete profile substituted by Wrangler; local/test execution uses the
// local profile with same-name runtime values overlaid. This is the single
// parse-and-validate entry point; every failure is a redacted `Error` carrying
// variable names and expected shapes, never runtime values.
export function resolveEffectiveConfig(input: ResolveEffectiveConfigInput): EffectiveConfig {
  const compiledProfile =
    input.compiledProfile === undefined
      ? readCompiledProfile()
      : parseNonSecretProfile(input.compiledProfile);
  const environment = normalizeEnvironmentName(compiledProfile?.ENVIRONMENT ?? input.environment);
  const runtime = input.runtime ?? {};
  const merged: NonSecretProfile = compiledProfile
    ? { ...compiledProfile }
    : {
        ...LOCAL_PROFILE,
        ENVIRONMENT: environment === 'test' ? 'local' : environment,
      };
  if (compiledProfile !== undefined) {
    if (input.warningState !== undefined) {
      warnIgnoredRuntimeBindings(compiledProfile, runtime, input.warningState);
    }
  } else {
    for (const name of NON_SECRET_VAR_NAMES) {
      const value: unknown = runtime[name];
      if (typeof value === 'string') {
        merged[name] = value;
      }
    }
  }
  validateProfile(environment, merged);
  return { environment, config: merged };
}

// Application-boundary guard for request paths that still consume raw Worker
// bindings: parses and validates the effective non-secret configuration once
// and fails early. Secrets in the input are ignored here and continue to
// flow directly to the identity resolvers.
export function assertValidNonSecretConfig(runtime: Record<string, unknown>): void {
  const environment: unknown = runtime.ENVIRONMENT;
  resolveEffectiveConfig({
    environment: typeof environment === 'string' ? environment : undefined,
    runtime,
  });
}
