import type { D1Database } from '@cloudflare/workers-types';
import type { JWTVerifyGetKey } from 'jose';
import { isGoogleBrowserBinding, verifyGoogleCredential } from './google-login.js';

export const GOOGLE_LINK_NONCE_LIFETIME_SECONDS = 300;
export interface GoogleLinkNonce {
  readonly nonce: string;
  readonly expiresInSeconds: number;
}

export type GoogleLinkNonceOutcome =
  | {
      readonly kind: 'success';
      readonly value: GoogleLinkNonce;
      readonly browserBinding: string;
    }
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'internal-error' };

export type GoogleLinkOutcome =
  | { readonly kind: 'success'; readonly value: { readonly kind: 'linked' | 'already-linked' } }
  | { readonly kind: 'invalid-credential' }
  | { readonly kind: 'identity-unavailable' }
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'internal-error' };

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function digest(value: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function createGoogleLinkNonce(input: {
  readonly db: D1Database;
  readonly readerId: string;
  readonly sessionId: string;
  readonly now?: number;
}): Promise<GoogleLinkNonceOutcome> {
  const now = input.now ?? Date.now();
  const nonce = randomToken();
  const browserBinding = randomToken();
  const nonceDigest = await digest(nonce);
  const browserDigest = await digest(browserBinding);
  const expiresAt = now + GOOGLE_LINK_NONCE_LIFETIME_SECONDS * 1_000;

  try {
    const result = await input.db
      .prepare(
        `INSERT INTO reader_google_link_attempt
         (nonce_digest, browser_digest, reader_id, session_id, expires_at, consumed_at)
         SELECT ?, ?, ?, ?, ?, NULL
         WHERE EXISTS (
           SELECT 1 FROM session
           WHERE id = ? AND user_id = ? AND expires_at > ?
         )
           AND EXISTS (
             SELECT 1 FROM "user" AS reader
             LEFT JOIN reader_access_state AS access ON access.user_id = reader.id
             WHERE reader.id = ?
               AND (reader.role IS NULL OR reader.role <> 'admin')
               AND COALESCE(access.state, 'active') = 'active'
               AND NOT EXISTS (
                 SELECT 1 FROM reader_deletion_request AS deletion
                 WHERE deletion.user_id = reader.id
                   AND deletion.state IN ('pending_review', 'approved')
               )
           )`,
      )
      .bind(
        nonceDigest,
        browserDigest,
        input.readerId,
        input.sessionId,
        expiresAt,
        input.sessionId,
        input.readerId,
        Math.floor(now / 1_000),
        input.readerId,
      )
      .run();
    if (result.meta.changes !== 1) return { kind: 'unauthenticated' };
    await input.db
      .prepare('DELETE FROM reader_google_link_attempt WHERE expires_at <= ?')
      .bind(now)
      .run();
    return {
      kind: 'success',
      value: { nonce, expiresInSeconds: GOOGLE_LINK_NONCE_LIFETIME_SECONDS },
      browserBinding,
    };
  } catch {
    return { kind: 'internal-error' };
  }
}

export async function completeGoogleIdentityLink(input: {
  readonly db: D1Database;
  readonly credential: string;
  readonly browserBinding: string | undefined;
  readonly readerId: string;
  readonly sessionId: string;
  readonly clientId: string;
  readonly keyResolver?: JWTVerifyGetKey;
  readonly now?: number;
}): Promise<GoogleLinkOutcome> {
  if (!isGoogleBrowserBinding(input.browserBinding)) return { kind: 'invalid-credential' };
  const verification = await verifyGoogleCredential(
    input.credential,
    input.clientId,
    input.keyResolver,
  );
  if (verification.kind !== 'success') return { kind: 'invalid-credential' };

  const now = input.now ?? Date.now();
  const [nonceDigest, browserDigest] = await Promise.all([
    digest(verification.credential.nonce),
    digest(input.browserBinding),
  ]);
  const reservationId = crypto.randomUUID();
  const workflowId = crypto.randomUUID();
  const accountId = crypto.randomUUID();
  const eventId = crypto.randomUUID();
  const reservationExpiry = now + GOOGLE_LINK_NONCE_LIFETIME_SECONDS * 1_000;
  const createdAt = Math.floor(now / 1_000);
  let results;
  try {
    results = await input.db.batch([
      input.db.prepare('DELETE FROM identity_reservation WHERE expires_at <= ?').bind(now),
      input.db
        .prepare(
          `UPDATE reader_google_link_attempt
           SET consumed_at = ?
           WHERE nonce_digest = ? AND browser_digest = ? AND reader_id = ? AND session_id = ?
             AND expires_at > ? AND consumed_at IS NULL
             AND EXISTS (
               SELECT 1 FROM session
               WHERE id = ? AND user_id = ? AND expires_at > ?
             )
             AND EXISTS (
               SELECT 1 FROM "user" AS reader
               LEFT JOIN reader_access_state AS access ON access.user_id = reader.id
               WHERE reader.id = ?
                 AND (reader.role IS NULL OR reader.role <> 'admin')
                 AND COALESCE(access.state, 'active') = 'active'
                 AND NOT EXISTS (
                   SELECT 1 FROM reader_deletion_request AS deletion
                   WHERE deletion.user_id = reader.id
                     AND deletion.state IN ('pending_review', 'approved')
                 )
             )`,
        )
        .bind(
          now,
          nonceDigest,
          browserDigest,
          input.readerId,
          input.sessionId,
          now,
          input.sessionId,
          input.readerId,
          createdAt,
          input.readerId,
        ),
      input.db
        .prepare(
          `INSERT INTO identity_reservation
           (id, kind, realm, normalized_value, subject_id, workflow_id, created_at, expires_at)
           SELECT ?, 'google-sub', 'reader', ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM reader_google_link_attempt
             WHERE nonce_digest = ? AND consumed_at = ?
               AND reader_id = ? AND session_id = ?
           )
             AND NOT EXISTS (
               SELECT 1 FROM account
               WHERE provider_id = 'google' AND account_id = ?
             )
             AND NOT EXISTS (
               SELECT 1 FROM identity_reservation
               WHERE kind = 'google-sub' AND normalized_value = ? AND expires_at > ?
             )`,
        )
        .bind(
          reservationId,
          verification.credential.subject,
          input.readerId,
          workflowId,
          now,
          reservationExpiry,
          nonceDigest,
          now,
          input.readerId,
          input.sessionId,
          verification.credential.subject,
          verification.credential.subject,
          now,
        ),
      input.db
        .prepare(
          `INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
           SELECT ?, ?, 'google', ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM identity_reservation
             WHERE id = ? AND kind = 'google-sub' AND realm = 'reader'
               AND normalized_value = ? AND subject_id = ? AND workflow_id = ?
           )
             AND EXISTS (
               SELECT 1 FROM session
               WHERE id = ? AND user_id = ? AND expires_at > ?
             )
             AND EXISTS (
               SELECT 1 FROM "user" AS reader
               LEFT JOIN reader_access_state AS access ON access.user_id = reader.id
               WHERE reader.id = ?
                 AND (reader.role IS NULL OR reader.role <> 'admin')
                 AND COALESCE(access.state, 'active') = 'active'
                 AND NOT EXISTS (
                   SELECT 1 FROM reader_deletion_request AS deletion
                   WHERE deletion.user_id = reader.id
                     AND deletion.state IN ('pending_review', 'approved')
                 )
             )
             AND NOT EXISTS (
               SELECT 1 FROM account
               WHERE provider_id = 'google' AND account_id = ?
             )`,
        )
        .bind(
          accountId,
          verification.credential.subject,
          input.readerId,
          createdAt,
          createdAt,
          reservationId,
          verification.credential.subject,
          input.readerId,
          workflowId,
          input.sessionId,
          input.readerId,
          createdAt,
          input.readerId,
          verification.credential.subject,
        ),
      input.db
        .prepare(
          `INSERT INTO identity_event
           (id, version, type, occurred_at, actor_realm, actor_id, subject_realm, subject_id,
            result, request_id, problem_code, metadata)
           SELECT ?, 1, 'google-identity-linked', ?, 'reader', ?, 'reader', ?, 'success', ?, NULL,
             '{"provider":"google","mode":"explicit"}'
           WHERE EXISTS (
             SELECT 1 FROM account WHERE id = ? AND user_id = ? AND provider_id = 'google'
           )`,
        )
        .bind(eventId, now, input.readerId, input.readerId, workflowId, accountId, input.readerId),
      input.db
        .prepare('DELETE FROM identity_reservation WHERE id = ? AND workflow_id = ?')
        .bind(reservationId, workflowId),
    ]);
  } catch {
    return { kind: 'internal-error' };
  }
  if (results[1]?.meta.changes !== 1) return { kind: 'unauthenticated' };
  if (results[3]?.meta.changes === 1) {
    return { kind: 'success', value: { kind: 'linked' } };
  }

  try {
    const linked = await input.db
      .prepare("SELECT user_id FROM account WHERE provider_id = 'google' AND account_id = ?")
      .bind(verification.credential.subject)
      .first<{ user_id: string }>();
    if (linked?.user_id === input.readerId) {
      return { kind: 'success', value: { kind: 'already-linked' } };
    }
    return { kind: 'identity-unavailable' };
  } catch {
    return { kind: 'internal-error' };
  }
}
