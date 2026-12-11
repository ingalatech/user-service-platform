import type { D1Database } from '@cloudflare/workers-types';
import { z } from 'zod';

const VERIFIER_PATTERN = /^[a-f0-9]{64}$/;
const ATTEMPT_LIFETIME_SECONDS = 600;
const CODE_LIFETIME_SECONDS = 180;

function randomCode(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function createGoogleRedirectAttempt(input: {
  readonly db: D1Database;
  readonly state: string;
  readonly consumerOrigin: string;
  readonly verifier: string;
  readonly now?: number;
}): Promise<boolean> {
  if (!VERIFIER_PATTERN.test(input.verifier)) return false;
  const now = Math.floor((input.now ?? Date.now()) / 1_000);
  await input.db.prepare('DELETE FROM google_redirect_code WHERE expires_at <= ?').bind(now).run();
  const inserted = await input.db
    .prepare(
      `INSERT INTO google_redirect_code
         (id, consumer_origin, verifier_digest, code_digest, session_id, expires_at, created_at)
       VALUES (?, ?, ?, NULL, NULL, ?, ?)`,
    )
    .bind(
      await digest(input.state),
      input.consumerOrigin,
      await digest(input.verifier),
      now + ATTEMPT_LIFETIME_SECONDS,
      now,
    )
    .run();
  return inserted.meta.changes === 1;
}

export async function consumeGoogleRedirectAttempt(input: {
  readonly db: D1Database;
  readonly state: string;
  readonly now?: number;
}): Promise<{ readonly consumerOrigin: string; readonly verifierDigest: string } | null> {
  const now = Math.floor((input.now ?? Date.now()) / 1_000);
  return input.db
    .prepare(
      `DELETE FROM google_redirect_code
       WHERE id = ? AND code_digest IS NULL AND expires_at > ?
       RETURNING consumer_origin AS consumerOrigin, verifier_digest AS verifierDigest`,
    )
    .bind(await digest(input.state), now)
    .first<{ readonly consumerOrigin: string; readonly verifierDigest: string }>();
}

export async function issueGoogleRedirectCode(input: {
  readonly db: D1Database;
  readonly attemptId: string;
  readonly consumerOrigin: string;
  readonly verifierDigest: string;
  readonly sessionId: string;
  readonly now?: number;
}): Promise<string | null> {
  const code = randomCode();
  const now = Math.floor((input.now ?? Date.now()) / 1_000);
  const inserted = await input.db
    .prepare(
      `INSERT INTO google_redirect_code
         (id, consumer_origin, verifier_digest, code_digest, session_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      await digest(input.attemptId),
      input.consumerOrigin,
      input.verifierDigest,
      await digest(code),
      input.sessionId,
      now + CODE_LIFETIME_SECONDS,
      now,
    )
    .run();
  return inserted.meta.changes === 1 ? code : null;
}

export async function consumeGoogleRedirectCode(input: {
  readonly db: D1Database;
  readonly code: string;
  readonly verifier: string;
  readonly consumerOrigin: string;
  readonly now?: number;
}): Promise<string | null> {
  if (!VERIFIER_PATTERN.test(input.verifier) || input.code.length > 128) return null;
  const now = Math.floor((input.now ?? Date.now()) / 1_000);
  const [codeDigest, verifierDigest] = await Promise.all([
    digest(input.code),
    digest(input.verifier),
  ]);
  const consumed = await input.db
    .prepare(
      `DELETE FROM google_redirect_code
       WHERE code_digest = ? AND verifier_digest = ? AND consumer_origin = ?
         AND session_id IS NOT NULL AND expires_at > ?
       RETURNING session_id AS sessionId`,
    )
    .bind(codeDigest, verifierDigest, input.consumerOrigin, now)
    .first<{ readonly sessionId: string }>();
  return consumed?.sessionId ?? null;
}

export const GoogleRedirectVerifierSchema = z.string().regex(VERIFIER_PATTERN);
