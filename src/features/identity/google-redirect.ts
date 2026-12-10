import type { D1Database } from '@cloudflare/workers-types';

const LIFETIME_MS = 5 * 60 * 1_000;
const GOOGLE_AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

function randomValue(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface GoogleRedirectConfig {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly consumerRedirects: string;
}

export interface GoogleRedirectExchangeConfig extends GoogleRedirectConfig {
  readonly clientSecret: string;
}

export interface GoogleRedirectAttempt {
  readonly browserBinding: string;
  readonly authorizationUrl: string;
}

export async function beginGoogleRedirect(input: {
  readonly db: D1Database;
  readonly config: GoogleRedirectConfig;
  readonly consumerOrigin: string;
  readonly browserBinding?: string;
  readonly nonce?: string;
  readonly now?: number;
}): Promise<GoogleRedirectAttempt | null> {
  let redirects: unknown;
  try {
    redirects = JSON.parse(input.config.consumerRedirects);
  } catch {
    return null;
  }
  if (typeof redirects !== 'object' || redirects === null || Array.isArray(redirects)) return null;
  const completionUrl = (redirects as Record<string, unknown>)[input.consumerOrigin];
  if (typeof completionUrl !== 'string') return null;
  const state = randomValue();
  const nonce = input.nonce ?? randomValue();
  const verifier = randomValue() + randomValue();
  const challengeBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(challengeBytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
  const browserBinding = input.browserBinding ?? randomValue() + randomValue();
  const now = input.now ?? Date.now();
  await input.db.batch([
    input.db.prepare('DELETE FROM reader_google_redirect_attempt WHERE expires_at <= ?').bind(now),
    input.db
      .prepare(
        `INSERT INTO reader_google_redirect_attempt
       (state_digest, nonce, verifier, browser_digest, consumer_origin, completion_url, expires_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .bind(
        await sha256(state),
        nonce,
        verifier,
        await sha256(browserBinding),
        input.consumerOrigin,
        completionUrl,
        now + LIFETIME_MS,
      ),
  ]);
  const authorization = new URL(GOOGLE_AUTHORIZATION_ENDPOINT);
  authorization.search = new URLSearchParams({
    client_id: input.config.clientId,
    redirect_uri: input.config.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return { browserBinding, authorizationUrl: authorization.toString() };
}

export async function consumeGoogleRedirect(input: {
  readonly db: D1Database;
  readonly state: string;
  readonly browserBinding: string | undefined;
  readonly now?: number;
}): Promise<{
  readonly nonce: string;
  readonly verifier: string;
  readonly consumerOrigin: string;
  readonly completionUrl: string;
} | null> {
  if (input.browserBinding === undefined) return null;
  const now = input.now ?? Date.now();
  const digest = await sha256(input.state);
  const browserDigest = await sha256(input.browserBinding);
  const result = await input.db
    .prepare(
      `UPDATE reader_google_redirect_attempt SET consumed_at = ?
     WHERE state_digest = ? AND browser_digest = ? AND expires_at > ? AND consumed_at IS NULL
     RETURNING nonce, verifier, consumer_origin AS consumerOrigin, completion_url AS completionUrl`,
    )
    .bind(now, digest, browserDigest, now)
    .first<{
      nonce: string;
      verifier: string;
      consumerOrigin: string;
      completionUrl: string;
    }>();
  return result ?? null;
}

export async function exchangeGoogleAuthorizationCode(input: {
  readonly code: string;
  readonly verifier: string;
  readonly config: GoogleRedirectExchangeConfig;
  readonly fetcher?: typeof fetch;
}): Promise<string | null> {
  const response = await (input.fetcher ?? fetch)(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code: input.code,
      client_id: input.config.clientId,
      client_secret: input.config.clientSecret,
      redirect_uri: input.config.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: input.verifier,
    }),
  });
  if (!response.ok) return null;
  const payload: unknown = await response.json().catch(() => null);
  if (typeof payload !== 'object' || payload === null) return null;
  const idToken = (payload as { id_token?: unknown }).id_token;
  return typeof idToken === 'string' ? idToken : null;
}

export type GoogleRedirectResult =
  | 'authenticated'
  | 'verification-required'
  | 'account-exists'
  | 'registration-disabled'
  | 'cancelled';

export function googleLoginResultUrl(completionUrl: string, result: GoogleRedirectResult): string {
  const target = new URL(completionUrl);
  target.searchParams.set('google_login', result);
  return target.toString();
}
