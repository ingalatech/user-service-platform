import type { D1Database } from '@cloudflare/workers-types';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import {
  GoogleLoginResultSchema,
  type GoogleLoginNonce,
  type GoogleLoginResult,
} from './contract.js';

export const GOOGLE_LOGIN_NONCE_LIFETIME_SECONDS = 300;
export const GOOGLE_LOGIN_BROWSER_COOKIE = 'reader_google_login_browser';

const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'), {
  timeoutDuration: 5_000,
  cacheMaxAge: 10 * 60 * 1_000,
});

export interface VerifiedGoogleCredential {
  readonly subject: string;
  readonly nonce: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly hostedDomain: string | null;
}

export type GoogleCredentialVerification =
  | { readonly kind: 'success'; readonly credential: VerifiedGoogleCredential }
  | { readonly kind: 'invalid' };

export async function verifyGoogleCredential(
  token: string,
  clientId: string,
  keyResolver: JWTVerifyGetKey = GOOGLE_JWKS,
): Promise<GoogleCredentialVerification> {
  try {
    const { payload } = await jwtVerify(token, keyResolver, {
      algorithms: ['RS256'],
      audience: clientId,
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
    });
    if (
      typeof payload.sub !== 'string' ||
      payload.sub.length === 0 ||
      typeof payload.nonce !== 'string' ||
      typeof payload.iat !== 'number' ||
      !Number.isSafeInteger(payload.iat) ||
      typeof payload.exp !== 'number' ||
      !Number.isSafeInteger(payload.exp)
    ) {
      return { kind: 'invalid' };
    }
    const nowSeconds = Math.floor(Date.now() / 1_000);
    if (payload.iat > nowSeconds + 5 || payload.exp <= nowSeconds) return { kind: 'invalid' };
    const parsedEmail =
      typeof payload.email === 'string' && payload.email.length <= 254
        ? z.email().max(254).safeParse(payload.email.trim())
        : null;
    return {
      kind: 'success',
      credential: {
        subject: payload.sub,
        nonce: payload.nonce,
        email: parsedEmail?.success === true ? parsedEmail.data.toLowerCase() : null,
        emailVerified: payload.email_verified === true,
        hostedDomain: typeof payload.hd === 'string' ? payload.hd.toLowerCase() : null,
      },
    };
  } catch {
    return { kind: 'invalid' };
  }
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function digest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function isGoogleBrowserBinding(value: string | undefined): value is string {
  return value !== undefined && /^[a-f0-9]{64}$/.test(value);
}

export function googleBrowserBindingCookie(value: string, secure: boolean): string {
  return [
    `${GOOGLE_LOGIN_BROWSER_COOKIE}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/v1/auth/google',
    `Max-Age=${String(GOOGLE_LOGIN_NONCE_LIFETIME_SECONDS)}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

export interface GoogleNonceOutcome {
  readonly value: GoogleLoginNonce;
  readonly browserBinding: string;
}

export async function createGoogleLoginNonce(input: {
  readonly db: D1Database;
  readonly browserBinding?: string;
  readonly now?: number;
}): Promise<GoogleNonceOutcome> {
  const now = input.now ?? Date.now();
  const browserBinding = isGoogleBrowserBinding(input.browserBinding)
    ? input.browserBinding
    : randomToken();
  const nonce = randomToken();
  const expiresAt = now + GOOGLE_LOGIN_NONCE_LIFETIME_SECONDS * 1_000;
  const [nonceDigest, browserDigest] = await Promise.all([digest(nonce), digest(browserBinding)]);

  await input.db.batch([
    input.db.prepare('DELETE FROM reader_google_login_attempt WHERE expires_at <= ?').bind(now),
    input.db
      .prepare(
        `INSERT INTO reader_google_login_attempt (nonce_digest, browser_digest, expires_at, consumed_at)
         VALUES (?, ?, ?, NULL)`,
      )
      .bind(nonceDigest, browserDigest, expiresAt),
  ]);

  return {
    value: { nonce, expiresInSeconds: GOOGLE_LOGIN_NONCE_LIFETIME_SECONDS },
    browserBinding,
  };
}

export type GoogleLoginOutcome =
  | {
      readonly kind: 'success';
      readonly value: GoogleLoginResult;
      readonly cookies: readonly string[];
    }
  | { readonly kind: 'invalid-credential' }
  | { readonly kind: 'internal-error' };

export async function completeGoogleLogin(input: {
  readonly db: D1Database;
  readonly credential: string;
  readonly browserBinding: string | undefined;
  readonly clientId: string;
  readonly keyResolver?: JWTVerifyGetKey;
  readonly now?: number;
  readonly expectedNonce?: string;
  readonly issueReaderSession: (
    credential: VerifiedGoogleCredential,
    headers: Headers,
  ) => Promise<Response>;
  readonly headers: Headers;
}): Promise<GoogleLoginOutcome> {
  if (!isGoogleBrowserBinding(input.browserBinding)) return { kind: 'invalid-credential' };
  const verification = await verifyGoogleCredential(
    input.credential,
    input.clientId,
    input.keyResolver,
  );
  if (verification.kind !== 'success') return { kind: 'invalid-credential' };

  if (input.expectedNonce !== undefined) {
    if (verification.credential.nonce !== input.expectedNonce)
      return { kind: 'invalid-credential' };
  } else {
    const now = input.now ?? Date.now();
    const [nonceDigest, browserDigest] = await Promise.all([
      digest(verification.credential.nonce),
      digest(input.browserBinding),
    ]);
    let consumed: { readonly meta: { readonly changes: number } };
    try {
      consumed = await input.db
        .prepare(
          `UPDATE reader_google_login_attempt
           SET consumed_at = ?
           WHERE nonce_digest = ? AND browser_digest = ? AND expires_at > ? AND consumed_at IS NULL
           RETURNING nonce_digest`,
        )
        .bind(now, nonceDigest, browserDigest, now)
        .run();
    } catch {
      return { kind: 'internal-error' };
    }
    if (consumed.meta.changes !== 1) return { kind: 'invalid-credential' };
  }

  let session: Response;
  try {
    session = await input.issueReaderSession(verification.credential, input.headers);
  } catch {
    return { kind: 'internal-error' };
  }
  if (session.status === 401) return { kind: 'invalid-credential' };
  if (!session.ok) return { kind: 'internal-error' };
  const parsed = GoogleLoginResultSchema.safeParse(
    await session
      .clone()
      .json()
      .catch(() => null),
  );
  if (!parsed.success) return { kind: 'internal-error' };
  const result = parsed.data;
  if (result.kind === 'verification-required')
    return { kind: 'success', value: result, cookies: [] };
  if (result.kind === 'account-exists' || result.kind === 'registration-disabled') {
    return { kind: 'success', value: result, cookies: [] };
  }
  const cookies =
    typeof session.headers.getSetCookie === 'function' ? session.headers.getSetCookie() : [];
  return { kind: 'success', value: { kind: 'authenticated' }, cookies };
}
