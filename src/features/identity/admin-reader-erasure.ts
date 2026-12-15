import type { D1Database, R2Bucket } from '@cloudflare/workers-types';
import type { AdminReaderErasureReceipt } from './contract.js';
import { authorizeReaderDeletionRequestActor } from './admin-reader-deletion-requests.js';
import {
  acquirePhotoLock,
  releasePhotoLock,
  renewPhotoLock,
  type PhotoLock,
} from './account-photo-operations.js';
import type { IdentityRuntime } from './identity-runtime.js';

const PHOTO_LOCK_TTL_MS = 30_000;
const PHOTO_LOCK_HEARTBEAT_MS = 10_000;
const READER_ACTOR_REDACTED = '[redacted]';

export type ReaderErasureFailure =
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'administrator-disabled' }
  | { readonly kind: 'production-operation-disabled' }
  | { readonly kind: 'reader-not-found' }
  | { readonly kind: 'deletion-request-not-found' }
  | { readonly kind: 'precondition-required' }
  | { readonly kind: 'stale-revision' }
  | { readonly kind: 'idempotency-key-reused' }
  | { readonly kind: 'invalid-transition' }
  | { readonly kind: 'reader-erasure-blocked' }
  | { readonly kind: 'internal-error' };

export type ReaderErasureOutcome =
  { readonly kind: 'success'; readonly value: AdminReaderErasureReceipt } | ReaderErasureFailure;

interface ReaderRow {
  readonly id: string;
  readonly email: string;
  readonly image: string | null;
  readonly role: string | null;
  readonly google_subject: string | null;
}

interface DeletionRequestRow {
  readonly id: string;
  readonly state: string;
  readonly revision: number;
}

interface ReceiptRow {
  readonly operation_id: string;
  readonly completed_at: number;
  readonly result: 'completed';
  readonly idempotency_key_digest: string;
  readonly command_digest: string;
}

function opaqueId(): string {
  return crypto.randomUUID();
}

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function startFenceHeartbeat(
  db: D1Database,
  lock: PhotoLock,
): {
  isLost(): boolean;
  stop(): Promise<void>;
} {
  let stopped = false;
  let lost = false;
  let running = false;
  let heartbeat = Promise.resolve();
  const timer = setInterval(() => {
    if (stopped || lost || running) return;
    running = true;
    heartbeat = renewPhotoLock(db, lock, PHOTO_LOCK_TTL_MS)
      .then((renewed) => {
        if (!renewed) lost = true;
      })
      .catch(() => {
        lost = true;
      })
      .finally(() => {
        running = false;
      });
  }, PHOTO_LOCK_HEARTBEAT_MS);
  return {
    isLost: () => lost,
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await heartbeat;
    },
  };
}

async function listAccountPhotoKeys(files: R2Bucket): Promise<Set<string> | null> {
  const keys = new Set<string>();
  let cursor: string | undefined;
  const cursors = new Set<string>();
  try {
    for (;;) {
      const page = await files.list({
        prefix: 'account-photos/',
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const object of page.objects) {
        if (!object.key.startsWith('account-photos/')) return null;
        keys.add(object.key);
      }
      if (!page.truncated) return keys;
      if (page.cursor.length === 0 || cursors.has(page.cursor)) return null;
      cursors.add(page.cursor);
      cursor = page.cursor;
    }
  } catch {
    return null;
  }
}

async function listPhotoOwnership(db: D1Database): Promise<{
  readonly photos: { object_key: string; user_id: string }[];
  readonly cleanups: { object_key: string; user_id: string }[];
} | null> {
  const photos: { object_key: string; user_id: string }[] = [];
  const cleanups: { object_key: string; user_id: string }[] = [];
  let photoCursor = '';
  let cleanupCursor = '';
  try {
    for (;;) {
      const page = await db
        .prepare(
          'SELECT object_key, user_id FROM user_photo WHERE object_key > ?1 ORDER BY object_key LIMIT 500',
        )
        .bind(photoCursor)
        .all<{ object_key: string; user_id: string }>();
      photos.push(...page.results);
      if (page.results.length < 500) break;
      const last = page.results.at(-1)?.object_key;
      if (last === undefined || last <= photoCursor) return null;
      photoCursor = last;
    }
    for (;;) {
      const page = await db
        .prepare(
          'SELECT object_key, user_id FROM user_photo_cleanup WHERE object_key > ?1 ORDER BY object_key LIMIT 500',
        )
        .bind(cleanupCursor)
        .all<{ object_key: string; user_id: string }>();
      cleanups.push(...page.results);
      if (page.results.length < 500) break;
      const last = page.results.at(-1)?.object_key;
      if (last === undefined || last <= cleanupCursor) return null;
      cleanupCursor = last;
    }
    return { photos, cleanups };
  } catch {
    return null;
  }
}

async function existingReceipt(input: {
  db: D1Database;
  administratorId: string;
  keyDigest: string;
  commandDigest: string;
}): Promise<'mismatch' | AdminReaderErasureReceipt | null> {
  const row = await input.db
    .prepare(
      'SELECT operation_id, completed_at, result, idempotency_key_digest, command_digest FROM reader_erasure_receipt WHERE administrator_id = ?1 AND idempotency_key_digest = ?2',
    )
    .bind(input.administratorId, input.keyDigest)
    .first<ReceiptRow>();
  if (row === null) return null;
  if (row.command_digest !== input.commandDigest) return 'mismatch';
  return {
    operationId: row.operation_id,
    completedAt: new Date(row.completed_at).toISOString(),
    result: row.result,
  };
}

export async function eraseReader(input: {
  readonly db: D1Database;
  readonly files: R2Bucket | undefined;
  readonly environment: string;
  readonly runtime: IdentityRuntime;
  readonly administratorId: string;
  readonly readerId: string;
  readonly requestId: string;
  readonly headers: Headers;
  readonly ifMatch?: string;
  readonly idempotencyKey?: string;
  readonly note?: string;
}): Promise<ReaderErasureOutcome> {
  if (input.environment !== 'local' && input.environment !== 'sandbox') {
    return { kind: 'production-operation-disabled' };
  }
  const authorizationFailure = await authorizeReaderDeletionRequestActor({
    db: input.db,
    runtime: input.runtime,
    administratorId: input.administratorId,
    headers: input.headers,
    requestId: input.requestId,
  });
  if (authorizationFailure !== null) {
    if (authorizationFailure.kind === 'forbidden') return { kind: 'forbidden' };
    if (authorizationFailure.kind === 'administrator-disabled')
      return { kind: 'administrator-disabled' };
    return { kind: 'internal-error' };
  }
  if (input.idempotencyKey === undefined || input.idempotencyKey.length === 0) {
    return { kind: 'precondition-required' };
  }
  const expected = input.ifMatch === undefined ? null : /^"([1-9][0-9]*)"$/.exec(input.ifMatch);
  if (expected === null)
    return { kind: input.ifMatch === undefined ? 'precondition-required' : 'stale-revision' };
  const expectedRevision = Number(expected[1]);
  if (!Number.isSafeInteger(expectedRevision)) return { kind: 'stale-revision' };
  const keyDigest = await digest(input.idempotencyKey);
  const commandDigest = await digest(
    JSON.stringify({
      operation: 'erase-reader',
      readerId: input.readerId,
      requestId: input.requestId,
      revision: expectedRevision,
      note: input.note ?? null,
    }),
  );
  const priorReceipt = await existingReceipt({
    db: input.db,
    administratorId: input.administratorId,
    keyDigest,
    commandDigest,
  }).catch(() => null);
  if (priorReceipt === 'mismatch') return { kind: 'idempotency-key-reused' };
  if (priorReceipt !== null) return { kind: 'success', value: priorReceipt };

  let reader: ReaderRow | null;
  try {
    reader = await input.db
      .prepare(
        `SELECT u.id, u.email, u.image, u.role,
                (SELECT account.account_id FROM account
                 WHERE account.user_id = u.id AND account.provider_id = 'google' LIMIT 1) AS google_subject
         FROM user AS u WHERE u.id = ?1 AND (u.role IS NULL OR u.role <> 'admin') LIMIT 1`,
      )
      .bind(input.readerId)
      .first<ReaderRow>();
  } catch {
    return { kind: 'internal-error' };
  }
  if (reader === null) return { kind: 'reader-not-found' };

  let lock: PhotoLock | null;
  try {
    lock = await acquirePhotoLock(input.db, reader.id, PHOTO_LOCK_TTL_MS);
  } catch {
    return { kind: 'internal-error' };
  }
  if (lock === null) return { kind: 'reader-erasure-blocked' };
  const heartbeat = startFenceHeartbeat(input.db, lock);

  try {
    let request: DeletionRequestRow | null;
    let accessState: { state: string; revision: number } | null;
    try {
      [request, accessState] = await Promise.all([
        input.db
          .prepare(
            'SELECT id, state, revision FROM reader_deletion_request WHERE id = ?1 AND user_id = ?2',
          )
          .bind(input.requestId, reader.id)
          .first<DeletionRequestRow>(),
        input.db
          .prepare('SELECT state, revision FROM reader_access_state WHERE user_id = ?1')
          .bind(reader.id)
          .first<{ state: string; revision: number }>(),
      ]);
    } catch {
      return { kind: 'internal-error' };
    }
    if (request === null) return { kind: 'deletion-request-not-found' };
    if (!['pending_review', 'approved'].includes(request.state)) {
      return { kind: 'invalid-transition' };
    }
    if (request.revision !== expectedRevision) return { kind: 'stale-revision' };
    if (accessState === null) return { kind: 'reader-erasure-blocked' };
    const ownership = await listPhotoOwnership(input.db);
    if (ownership === null) return { kind: 'reader-erasure-blocked' };
    const { photos, cleanups } = ownership;
    if (
      reader.image !== null ||
      photos.some((photo) => photo.user_id === reader.id) ||
      cleanups.some((row) => row.user_id === reader.id)
    ) {
      return { kind: 'reader-erasure-blocked' };
    }
    if (input.files === undefined) {
      if (input.environment !== 'sandbox' || photos.length !== 0 || cleanups.length !== 0)
        return { kind: 'reader-erasure-blocked' };
    } else {
      const keys = await listAccountPhotoKeys(input.files);
      if (keys === null) return { kind: 'reader-erasure-blocked' };
      const mappedKeys = new Set([...photos, ...cleanups].map((row) => row.object_key));
      if ([...keys].some((key) => !mappedKeys.has(key))) return { kind: 'reader-erasure-blocked' };
    }
    if (heartbeat.isLost()) return { kind: 'reader-erasure-blocked' };

    const operationId = opaqueId();
    const completionEventId = opaqueId();
    const now = Date.now();
    let relatedIdentifiers: string[];
    try {
      const related = await input.db
        .prepare(
          `SELECT id FROM account WHERE user_id = ?1
           UNION SELECT account_id FROM account WHERE user_id = ?1
           UNION SELECT id FROM reader_email_change_workflow WHERE user_id = ?1
           UNION SELECT id FROM reader_message_workflow WHERE user_id = ?1
           UNION SELECT id FROM reader_deletion_request WHERE user_id = ?1`,
        )
        .bind(reader.id)
        .all<{ id: string }>();
      relatedIdentifiers = related.results.map(({ id }) => id);
    } catch {
      return { kind: 'internal-error' };
    }
    const sensitiveValues = [
      reader.id,
      reader.email,
      reader.google_subject,
      ...relatedIdentifiers,
    ].filter((value): value is string => value !== null && value.length > 0);
    const statements = [
      input.db
        .prepare(
          `INSERT INTO reader_erasure_receipt
             (operation_id, administrator_id, idempotency_key_digest, command_digest, completed_at, result)
           SELECT ?1, ?2, ?3, ?4, ?5,
             CASE WHEN EXISTS (
               SELECT 1 FROM user AS u
               JOIN reader_access_state AS access ON access.user_id = u.id
               JOIN reader_deletion_request AS request ON request.user_id = u.id
               JOIN user_photo_lock AS fence ON fence.user_id = u.id
                WHERE u.id = ?6 AND (u.role IS NULL OR u.role <> 'admin')
                  AND u.image IS NULL
                 AND fence.lock_token = ?7 AND fence.expires_at > ?5
                 AND request.id = ?8 AND request.revision = ?9
                  AND request.state IN ('pending_review', 'approved')
                   AND access.revision = ?10 AND u.email = ?11
                   AND (SELECT account.account_id FROM account
                        WHERE account.user_id = u.id AND account.provider_id = 'google' LIMIT 1) IS ?12
                  AND NOT EXISTS (SELECT 1 FROM user_photo WHERE user_id = u.id)
                  AND NOT EXISTS (SELECT 1 FROM user_photo_cleanup WHERE user_id = u.id)
                  AND (?13 = 0 OR (NOT EXISTS (SELECT 1 FROM user_photo) AND NOT EXISTS (SELECT 1 FROM user_photo_cleanup)))
             ) THEN 'completed' ELSE NULL END`,
        )
        .bind(
          operationId,
          input.administratorId,
          keyDigest,
          commandDigest,
          now,
          reader.id,
          lock.token,
          request.id,
          expectedRevision,
          accessState.revision,
          reader.email,
          reader.google_subject,
          input.files === undefined && input.environment === 'sandbox' ? 1 : 0,
        ),
    ];

    // Every destructive statement is tied to the detached receipt claim. If
    // the claim predicate fails, its NOT NULL/CHECK constraint aborts D1 batch.
    const receiptGuard =
      'EXISTS (SELECT 1 FROM reader_erasure_receipt WHERE operation_id = ?1 AND administrator_id = ?2)';
    const receiptBindings = [operationId, input.administratorId] as const;
    const guarded = (sql: string, extra: unknown[] = []) =>
      input.db.prepare(sql).bind(...receiptBindings, ...extra);

    statements.push(
      guarded(
        `INSERT INTO reader_erasure_audit_reference (event_id, reader_id)
         SELECT event.id, ?3 FROM identity_event AS event
         WHERE ${receiptGuard} AND (
           (event.actor_realm = 'reader' AND event.actor_id = ?4) OR
           (event.subject_realm = 'reader' AND event.subject_id = ?4) OR
           event.request_id IN (SELECT related.request_id FROM identity_event AS related WHERE
             (related.actor_realm = 'reader' AND related.actor_id = ?4) OR
             (related.subject_realm = 'reader' AND related.subject_id = ?4)) OR
           ${sensitiveValues
             .map(
               (_, index) =>
                 `(instr(COALESCE(event.metadata, ''), ?${String(index + 4)}) > 0 OR instr(event.request_id, ?${String(index + 4)}) > 0)`,
             )
             .join(' OR ')}
         )`,
        [reader.id, ...sensitiveValues],
      ),
      guarded(
        `UPDATE reader_deletion_request SET state = 'approved', decision_note = COALESCE(decision_note, ?3),
           revision = revision + CASE WHEN state = 'pending_review' THEN 1 ELSE 0 END,
           updated_by = ?2, updated_at = ?4
         WHERE id = ?5 AND user_id = ?6 AND state IN ('pending_review', 'approved')
           AND revision = ?7 AND ${receiptGuard}`,
        [
          input.note ?? 'Approved and erased by Administrator.',
          now,
          request.id,
          reader.id,
          expectedRevision,
        ],
      ),
      guarded(
        `DELETE FROM reader_google_link_attempt WHERE (reader_id = ?3 OR session_id IN
           (SELECT id FROM session WHERE user_id = ?4)) AND ${receiptGuard}`,
        [reader.id, reader.id],
      ),
      guarded(
        `DELETE FROM identity_reservation WHERE realm = 'reader' AND
           (subject_id = ?3 OR workflow_id IN (
             SELECT id FROM reader_email_change_workflow WHERE user_id = ?4
             UNION SELECT id FROM reader_message_workflow WHERE user_id = ?4
             UNION SELECT id FROM reader_deletion_request WHERE user_id = ?4
           )) AND ${receiptGuard}`,
        [reader.id, reader.id],
      ),
      guarded(
        `DELETE FROM admin_idempotency_record WHERE (target_id = ?3 OR target_id IN
           (SELECT id FROM reader_deletion_request WHERE user_id = ?4)
           OR target_id IN (SELECT id FROM account WHERE user_id = ?4)
           OR target_id IN (SELECT id FROM reader_email_change_workflow WHERE user_id = ?4)
           OR target_id IN (SELECT id FROM reader_message_workflow WHERE user_id = ?4)) AND ${receiptGuard}`,
        [reader.id, reader.id],
      ),
      guarded(
        `UPDATE identity_event
         SET actor_id = CASE WHEN actor_realm = 'reader' AND actor_id = ?3 THEN '${READER_ACTOR_REDACTED}' ELSE actor_id END,
             subject_realm = CASE WHEN subject_realm = 'reader' AND subject_id = ?3 THEN 'redacted' ELSE subject_realm END,
             subject_id = CASE WHEN subject_realm = 'reader' AND subject_id = ?3 THEN '${READER_ACTOR_REDACTED}' ELSE subject_id END,
             request_id = '${READER_ACTOR_REDACTED}', metadata = NULL
         WHERE ${receiptGuard} AND (
           (actor_realm = 'reader' AND actor_id = ?3) OR
           (subject_realm = 'reader' AND subject_id = ?3) OR
           request_id IN (SELECT request_id FROM identity_event WHERE
             (actor_realm = 'reader' AND actor_id = ?3) OR (subject_realm = 'reader' AND subject_id = ?3))
             OR ${sensitiveValues
               .map(
                 (_, index) =>
                   `(instr(COALESCE(metadata, ''), ?${String(index + 4)}) > 0 OR instr(request_id, ?${String(index + 4)}) > 0)`,
               )
               .join(' OR ')}
          )`,
        [reader.id, ...sensitiveValues],
      ),
    );

    // Clear email-keyed verification guards and every Reader-owned auth row.
    statements.push(
      guarded('DELETE FROM email_verification_token WHERE target_email = ?3 AND ' + receiptGuard, [
        reader.email,
      ]),
      guarded('DELETE FROM verification WHERE identifier = ?3 AND ' + receiptGuard, [reader.email]),
      guarded(
        `INSERT INTO identity_event
           (id, version, type, occurred_at, actor_realm, actor_id, subject_realm, subject_id, result, request_id, problem_code, metadata)
         SELECT ?3, 1, 'reader-erasure-completed', ?4, 'administrator', ?2, 'redacted', '${READER_ACTOR_REDACTED}',
                 'success', ?5, NULL, json_object('operationId', ?1)
          WHERE ${receiptGuard}`,
        [completionEventId, now, operationId],
      ),
      guarded(
        `INSERT INTO reader_erasure_audit_reference (event_id, reader_id)
         SELECT ?3, ?4 WHERE ${receiptGuard}`,
        [completionEventId, reader.id],
      ),
      guarded('DELETE FROM user WHERE id = ?3 AND ' + receiptGuard, [reader.id]),
    );

    try {
      await heartbeat.stop();
      if (heartbeat.isLost()) return { kind: 'reader-erasure-blocked' };
      const result = await input.db.batch(statements);
      if (result[0]?.meta.changes !== 1) return { kind: 'stale-revision' };
      return {
        kind: 'success',
        value: {
          operationId,
          completedAt: new Date(now).toISOString(),
          result: 'completed',
        },
      };
    } catch {
      return { kind: 'internal-error' };
    }
  } finally {
    await heartbeat.stop();
    await releasePhotoLock(input.db, lock).catch(() => undefined);
  }
}
