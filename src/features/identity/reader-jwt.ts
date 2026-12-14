import type { D1Database } from '@cloudflare/workers-types';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import type { ReaderJwtCredentialsSchema } from './contract.js';

export const READER_ACCESS_TOKEN_LIFETIME_SECONDS = 300;

const READER_JWT_KEY_SALT = new TextEncoder().encode('user-service-reader-session');
const READER_JWT_KEY_INFO = new TextEncoder().encode('reader-jwt-access-v1');

const ReaderJwtClaimsSchema = z
  .object({
    sub: z.string().min(1).max(255),
    sid: z.string().min(1).max(255),
    iss: z.string().min(1).max(256),
    aud: z.string().min(1).max(256),
    iat: z.number().int().positive(),
    exp: z.number().int().positive(),
  })
  .strict();

export type ReaderJwtClaims = z.infer<typeof ReaderJwtClaimsSchema>;
export type ReaderJwtCredentials = z.infer<typeof ReaderJwtCredentialsSchema>;

export interface ReaderJwtConfig {
  readonly secret: string;
  readonly issuer: string;
  readonly audience: string;
}

export interface ReaderJwtSessionIdentity {
  readonly sessionId: string;
  readonly userId: string;
}

export interface LiveReaderJwtSession extends ReaderJwtSessionIdentity {
  readonly email: string;
  readonly emailVerified: boolean;
  readonly sessionExpiresAt: number;
}

async function signingKey(secret: string) {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: READER_JWT_KEY_SALT, info: READER_JWT_KEY_INFO },
    material,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify'],
  );
}

function randomToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function mintAccessToken(
  identity: ReaderJwtSessionIdentity,
  sessionExpiresAt: number,
  config: ReaderJwtConfig,
  nowSeconds: number,
): Promise<{ readonly token: string; readonly expiresInSeconds: number } | null> {
  const expiresAt = Math.min(nowSeconds + READER_ACCESS_TOKEN_LIFETIME_SECONDS, sessionExpiresAt);
  if (expiresAt <= nowSeconds) return null;
  const key = await signingKey(config.secret);
  const token = await new SignJWT({ sid: identity.sessionId })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(config.issuer)
    .setAudience(config.audience)
    .setSubject(identity.userId)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(expiresAt)
    .sign(key);
  return { token, expiresInSeconds: expiresAt - nowSeconds };
}

function activeReaderSessionQuery(where: string): string {
  return `SELECT s.id AS sessionId, s.user_id AS userId, s.expires_at AS sessionExpiresAt,
                 u.email AS email, u.email_verified AS emailVerified
          FROM session AS s
          JOIN "user" AS u ON u.id = s.user_id
          LEFT JOIN reader_access_state AS access ON access.user_id = u.id
          WHERE ${where}
            AND s.expires_at > ?
            AND u.email_verified = 1
            AND (u.role IS NULL OR u.role != 'admin')
            AND COALESCE(access.state, 'active') = 'active'
            AND NOT EXISTS (
              SELECT 1 FROM reader_deletion_request AS deletion
              WHERE deletion.user_id = u.id
                AND deletion.state IN ('pending_review', 'approved')
            )
          LIMIT 1`;
}

async function credentialsFor(input: {
  readonly identity: ReaderJwtSessionIdentity;
  readonly sessionExpiresAt: number;
  readonly refreshToken: string;
  readonly config: ReaderJwtConfig;
  readonly nowSeconds: number;
}): Promise<ReaderJwtCredentials | null> {
  const access = await mintAccessToken(
    input.identity,
    input.sessionExpiresAt,
    input.config,
    input.nowSeconds,
  );
  if (access === null) return null;
  return {
    accessToken: access.token,
    accessTokenExpiresInSeconds: access.expiresInSeconds,
    refreshToken: input.refreshToken,
    refreshTokenExpiresAt: input.sessionExpiresAt,
  };
}

export async function issueReaderJwtCredentials(input: {
  readonly db: D1Database;
  readonly identity: ReaderJwtSessionIdentity;
  readonly config: ReaderJwtConfig;
  readonly now?: number;
}): Promise<ReaderJwtCredentials | null> {
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1_000);
  const session = await input.db
    .prepare(activeReaderSessionQuery('s.id = ? AND s.user_id = ?'))
    .bind(input.identity.sessionId, input.identity.userId, nowSeconds)
    .first<{ readonly sessionExpiresAt: number }>();
  if (session === null) return null;

  const refreshToken = randomToken();
  const tokenDigest = await digest(refreshToken);
  const inserted = await input.db
    .prepare(
      `INSERT INTO reader_jwt_session (session_id, renewal_digest, expires_at, created_at, updated_at)
       SELECT s.id, ?, s.expires_at, ?, ?
       FROM session AS s
       JOIN "user" AS u ON u.id = s.user_id
       LEFT JOIN reader_access_state AS access ON access.user_id = u.id
       WHERE s.id = ? AND s.user_id = ? AND s.expires_at > ?
         AND u.email_verified = 1
         AND (u.role IS NULL OR u.role != 'admin')
         AND COALESCE(access.state, 'active') = 'active'
         AND NOT EXISTS (
           SELECT 1 FROM reader_deletion_request AS deletion
           WHERE deletion.user_id = u.id
             AND deletion.state IN ('pending_review', 'approved')
         )`,
    )
    .bind(
      tokenDigest,
      nowSeconds,
      nowSeconds,
      input.identity.sessionId,
      input.identity.userId,
      nowSeconds,
    )
    .run();
  if (inserted.meta.changes !== 1) return null;

  return credentialsFor({
    identity: input.identity,
    sessionExpiresAt: session.sessionExpiresAt,
    refreshToken,
    config: input.config,
    nowSeconds,
  });
}

export async function verifyReaderJwt(
  token: string,
  config: ReaderJwtConfig,
  nowSeconds = Math.floor(Date.now() / 1_000),
): Promise<ReaderJwtClaims | null> {
  try {
    const key = await signingKey(config.secret);
    const verified = await jwtVerify(token, key, {
      algorithms: ['HS256'],
      issuer: config.issuer,
      audience: config.audience,
      currentDate: new Date(nowSeconds * 1_000),
      clockTolerance: 0,
    });
    if (
      verified.protectedHeader.alg !== 'HS256' ||
      verified.protectedHeader.typ !== 'JWT' ||
      typeof verified.payload.aud !== 'string'
    ) {
      return null;
    }
    const claims = ReaderJwtClaimsSchema.safeParse(verified.payload);
    if (
      !claims.success ||
      claims.data.iss !== config.issuer ||
      claims.data.aud !== config.audience ||
      claims.data.exp <= claims.data.iat ||
      claims.data.exp - claims.data.iat > READER_ACCESS_TOKEN_LIFETIME_SECONDS
    ) {
      return null;
    }
    return claims.data;
  } catch {
    return null;
  }
}

export async function resolveLiveReaderJwtSession(input: {
  readonly db: D1Database;
  readonly claims: ReaderJwtClaims;
  readonly now?: number;
}): Promise<LiveReaderJwtSession | null> {
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1_000);
  return input.db
    .prepare(activeReaderSessionQuery('s.id = ? AND s.user_id = ?'))
    .bind(input.claims.sid, input.claims.sub, nowSeconds)
    .first<{
      readonly sessionId: string;
      readonly userId: string;
      readonly email: string;
      readonly emailVerified: number;
      readonly sessionExpiresAt: number;
    }>()
    .then((row) =>
      row === null
        ? null
        : {
            sessionId: row.sessionId,
            userId: row.userId,
            email: row.email,
            emailVerified: row.emailVerified === 1,
            sessionExpiresAt: row.sessionExpiresAt,
          },
    );
}

export async function rotateReaderJwtCredentials(input: {
  readonly db: D1Database;
  readonly refreshToken: string;
  readonly config: ReaderJwtConfig;
  readonly now?: number;
}): Promise<ReaderJwtCredentials | null> {
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1_000);
  const currentDigest = await digest(input.refreshToken);
  const session = await input.db
    .prepare(
      activeReaderSessionQuery(
        `s.id = (SELECT renewal.session_id FROM reader_jwt_session AS renewal
                WHERE renewal.renewal_digest = ? AND renewal.expires_at > ? LIMIT 1)`,
      ),
    )
    .bind(currentDigest, nowSeconds, nowSeconds)
    .first<{
      readonly sessionId: string;
      readonly userId: string;
      readonly sessionExpiresAt: number;
    }>();
  if (session === null) return null;

  const refreshToken = randomToken();
  const replacementDigest = await digest(refreshToken);
  const updated = await input.db
    .prepare(
      `UPDATE reader_jwt_session
       SET renewal_digest = ?, updated_at = ?
       WHERE renewal_digest = ? AND expires_at > ?
         AND EXISTS (
           SELECT 1 FROM session AS s
           JOIN "user" AS u ON u.id = s.user_id
           LEFT JOIN reader_access_state AS access ON access.user_id = u.id
           WHERE s.id = reader_jwt_session.session_id
             AND s.user_id = ?
             AND s.expires_at > ?
             AND u.email_verified = 1
             AND (u.role IS NULL OR u.role != 'admin')
             AND COALESCE(access.state, 'active') = 'active'
             AND NOT EXISTS (
               SELECT 1 FROM reader_deletion_request AS deletion
               WHERE deletion.user_id = u.id
                 AND deletion.state IN ('pending_review', 'approved')
             )
         )
       RETURNING session_id`,
    )
    .bind(replacementDigest, nowSeconds, currentDigest, nowSeconds, session.userId, nowSeconds)
    .first<{ readonly session_id: string }>();
  if (updated === null) return null;

  return credentialsFor({
    identity: { sessionId: session.sessionId, userId: session.userId },
    sessionExpiresAt: session.sessionExpiresAt,
    refreshToken,
    config: input.config,
    nowSeconds,
  });
}

export async function revokeReaderJwtSession(input: {
  readonly db: D1Database;
  readonly refreshToken: string;
  readonly now?: number;
}): Promise<boolean> {
  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1_000);
  const tokenDigest = await digest(input.refreshToken);
  const revoked = await input.db
    .prepare(
      `DELETE FROM session
       WHERE id = (
         SELECT session_id FROM reader_jwt_session
         WHERE renewal_digest = ? AND expires_at > ? LIMIT 1
       )
       RETURNING id`,
    )
    .bind(tokenDigest, nowSeconds)
    .first<{ readonly id: string }>();
  return revoked !== null;
}
