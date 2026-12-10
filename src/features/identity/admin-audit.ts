import type { D1Database } from '@cloudflare/workers-types';
import type { createAdministrationAuth } from './auth.js';
import type {
  AdminAuditEvent,
  AdminAuditEvents,
  AdminAuditEventsQuery,
  AdminAuditProblemCode,
} from './contract.js';
import {
  AdminAuditEventSchema,
  AdminAuditMetadataSchema,
  AdminAuditProblemCodeSchema,
  SocialIdentityUnlinkedMetadataSchema,
  ReaderAccessDisabledMetadataSchema,
  ReaderDeletionRequestedMetadataSchema,
  ReaderEmailChangedMetadataSchema,
  ReaderSessionRevokedMetadataSchema,
  ReaderSessionsRevokedMetadataSchema,
  ReaderSessionsRevokeAttemptMetadataSchema,
  AdministratorMessageAttemptMetadataSchema,
  AdministratorMessageRequestedMetadataSchema,
} from './contract.js';
import { authorizeAdministrator } from './admin-authorization.js';

const RAW_SCAN_CHUNK_SIZE = 50;
const MAX_RAW_SCAN_ROWS = 1_000;

const ADMIN_AUDIT_EVENT_ALLOWLIST = [
  { version: 1, type: 'access-attempt' },
  { version: 1, type: 'access-disabled' },
  { version: 1, type: 'access-rehabilitated' },
  { version: 1, type: 'email-verification-attempt' },
  { version: 1, type: 'email-verification-requested' },
  { version: 1, type: 'email-verified' },
  { version: 1, type: 'email-change-attempt' },
  { version: 1, type: 'email-change-requested' },
  { version: 1, type: 'email-change-message-attempt' },
  { version: 1, type: 'email-change-message-requested' },
  { version: 1, type: 'email-change-cancelled' },
  { version: 1, type: 'email-changed' },
  { version: 1, type: 'social-unlink-attempt' },
  { version: 1, type: 'social-identity-unlinked' },
  { version: 1, type: 'session-revoke-attempt' },
  { version: 1, type: 'sessions-revoke-attempt' },
  { version: 1, type: 'session-revoked' },
  { version: 1, type: 'sessions-revoked' },
  { version: 1, type: 'deletion-request-attempt' },
  { version: 1, type: 'deletion-requested' },
  { version: 1, type: 'deletion-approved' },
  { version: 1, type: 'deletion-rejected' },
  { version: 1, type: 'deletion-cancelled' },
  { version: 1, type: 'password-recovery-attempt' },
  { version: 1, type: 'password-recovery-requested' },
  { version: 1, type: 'administrator-invitation-created' },
  { version: 1, type: 'administrator-invitation-attempt' },
  { version: 1, type: 'administrator-invitation-command-attempt' },
  { version: 1, type: 'administrator-invitation-resent' },
  { version: 1, type: 'administrator-invitation-cancelled' },
  { version: 1, type: 'administrator-invitation-expired' },
  { version: 1, type: 'administrator-invitation-accepted' },
  { version: 1, type: 'administrator-first-created' },
  { version: 1, type: 'reader-erasure-completed' },
] as const;

const PROBLEM_CODE_SET = new Set<string>(AdminAuditProblemCodeSchema.options);

const METADATA_FIELDS_BY_TYPE: Readonly<Record<string, readonly string[]>> = {
  'access-attempt': ['changed'],
  'access-disabled': ['revision', 'revokedSessionCount'],
  'access-rehabilitated': ['revision'],
  'email-verification-attempt': ['changed', 'retryAfterSeconds', 'state'],
  'email-verified': ['operation', 'revision'],
  'email-verification-requested': ['workflowId'],
  'email-change-attempt': ['changed', 'revision', 'state', 'supersedesId'],
  'email-change-requested': ['workflowId', 'supersedesId'],
  'email-change-message-attempt': ['retryAfterSeconds', 'state'],
  'email-change-message-requested': ['workflowId'],
  'email-change-cancelled': ['changed', 'revision', 'workflowId'],
  'email-changed': ['revision', 'workflowId', 'revokedSessionCount'],
  'social-unlink-attempt': ['changed', 'revision'],
  'social-identity-unlinked': ['associationId', 'provider', 'revision', 'revokedSessionCount'],
  'session-revoke-attempt': ['changed', 'revision'],
  'sessions-revoke-attempt': ['changed', 'count', 'revision'],
  'session-revoked': ['selector', 'revision'],
  'sessions-revoked': ['count', 'revision'],
  'deletion-request-attempt': ['changed', 'previousAccessState', 'revision', 'state', 'workflowId'],
  'deletion-requested': ['previousAccessState', 'revision', 'workflowId', 'revokedSessionCount'],
  'deletion-approved': ['previousAccessState', 'revision', 'state', 'workflowId'],
  'deletion-rejected': ['previousAccessState', 'revision', 'state', 'workflowId'],
  'deletion-cancelled': ['previousAccessState', 'revision', 'state', 'workflowId'],
  'password-recovery-attempt': ['retryAfterSeconds', 'state'],
  'password-recovery-requested': ['workflowId'],
  'administrator-invitation-attempt': [],
  'administrator-invitation-command-attempt': ['operation', 'retryAfterSeconds', 'revision'],
  'administrator-first-created': ['emailAttestation'],
};

interface AuditCursor {
  readonly occurredAt: number;
  readonly id: string;
}

interface AuditRow {
  readonly id: string;
  readonly version: number;
  readonly type: string;
  readonly occurred_at: number;
  readonly actor_realm: string;
  readonly actor_id: string;
  readonly subject_realm: string | null;
  readonly subject_id: string | null;
  readonly result: 'success' | 'failure';
  readonly request_id: string;
  readonly deleted_reader_id: string | null;
  readonly problem_code: string | null;
  readonly metadata: string | null;
}

export type AdminAuditEventsOutcome =
  | { readonly kind: 'success'; readonly value: AdminAuditEvents }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'administrator-disabled' }
  | { readonly kind: 'bad-cursor' }
  | { readonly kind: 'internal-error' };

function encodeCursor(cursor: AuditCursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decodeCursor(value: string): AuditCursor | null {
  try {
    const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
    const decoded: unknown = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')));
    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      !('occurredAt' in decoded) ||
      !('id' in decoded) ||
      typeof decoded.occurredAt !== 'number' ||
      !Number.isSafeInteger(decoded.occurredAt) ||
      typeof decoded.id !== 'string' ||
      decoded.id.length === 0 ||
      decoded.id.length > 128
    ) {
      return null;
    }
    return { occurredAt: decoded.occurredAt, id: decoded.id };
  } catch {
    return null;
  }
}

function isOpaqueIdentifier(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeMetadata(type: string, serialized: string | null): AdminAuditEvent['metadata'] {
  if (serialized === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  if (type === 'social-identity-unlinked') {
    const socialMetadata = SocialIdentityUnlinkedMetadataSchema.safeParse(parsed);
    if (!socialMetadata.success) return null;
    const safeSocialMetadata = AdminAuditMetadataSchema.safeParse(socialMetadata.data);
    return safeSocialMetadata.success ? safeSocialMetadata.data : null;
  }
  const canonicalSchemas = {
    'email-verification-attempt': AdministratorMessageAttemptMetadataSchema,
    'password-recovery-attempt': AdministratorMessageAttemptMetadataSchema,
    'email-verification-requested': AdministratorMessageRequestedMetadataSchema,
    'password-recovery-requested': AdministratorMessageRequestedMetadataSchema,
    'access-disabled': ReaderAccessDisabledMetadataSchema,
    'deletion-requested': ReaderDeletionRequestedMetadataSchema,
    'email-changed': ReaderEmailChangedMetadataSchema,
    'session-revoked': ReaderSessionRevokedMetadataSchema,
    'sessions-revoked': ReaderSessionsRevokedMetadataSchema,
    'sessions-revoke-attempt': ReaderSessionsRevokeAttemptMetadataSchema,
  } as const;
  if (type in canonicalSchemas) {
    const schema = canonicalSchemas[type as keyof typeof canonicalSchemas];
    const canonical = schema.safeParse(parsed);
    if (!canonical.success) return null;
    const safeCanonical = AdminAuditMetadataSchema.safeParse(canonical.data);
    return safeCanonical.success ? safeCanonical.data : null;
  }

  const safe: Record<string, boolean | number | string> = {};
  for (const field of METADATA_FIELDS_BY_TYPE[type] ?? []) {
    const value = parsed[field];
    if (field === 'changed' && typeof value === 'boolean') safe.changed = value;
    if (
      field === 'revision' &&
      typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value > 0
    ) {
      safe.revision = value;
    }
    if (field === 'previousAccessState' && (value === 'active' || value === 'disabled')) {
      safe.previousAccessState = value;
    }
    if (
      field === 'retryAfterSeconds' &&
      typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 1 &&
      value <= 86_400
    ) {
      safe.retryAfterSeconds = value;
    }
    if (
      field === 'workflowId' &&
      typeof value === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(value)
    ) {
      safe.workflowId = value;
    }
    if (
      field === 'supersedesId' &&
      typeof value === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(value)
    ) {
      safe.supersedesId = value;
    }
    if (
      field === 'operation' &&
      typeof value === 'string' &&
      value.length <= 64 &&
      /^[a-z][a-z0-9-]*$/.test(value)
    ) {
      safe.operation = value;
    }
    if (field === 'emailAttestation' && value === 'operator-service-key') {
      safe.emailAttestation = value;
    }
    if (
      field === 'state' &&
      (value === 'committed' ||
        value === 'scheduling-failed' ||
        value === 'pending_review' ||
        value === 'approved' ||
        value === 'rejected' ||
        value === 'cancelled')
    ) {
      safe.state = value;
    }
  }
  if (Object.keys(safe).length === 0) return null;
  const parsedSafe = AdminAuditMetadataSchema.safeParse(safe);
  return parsedSafe.success ? parsedSafe.data : null;
}

function isAdminAuditProblemCode(value: string): value is AdminAuditProblemCode {
  return PROBLEM_CODE_SET.has(value);
}

function safeProblemCode(value: string | null): AdminAuditProblemCode | null {
  return value !== null && isAdminAuditProblemCode(value) ? value : null;
}

function projectEvent(row: AuditRow): AdminAuditEvent | null {
  const redacted =
    row.type !== 'reader-erasure-completed' &&
    row.request_id === '[redacted]' &&
    row.metadata === null &&
    ((row.actor_realm === 'reader' && row.actor_id === '[redacted]') ||
      (row.subject_realm === 'redacted' && row.subject_id === '[redacted]'));
  let completionMetadata: unknown;
  try {
    completionMetadata = row.metadata === null ? null : JSON.parse(row.metadata);
  } catch {
    completionMetadata = null;
  }
  const completion =
    row.type === 'reader-erasure-completed' &&
    row.version === 1 &&
    row.deleted_reader_id !== null &&
    row.actor_realm === 'administrator' &&
    isOpaqueIdentifier(row.actor_id) &&
    row.subject_realm === 'redacted' &&
    row.subject_id === '[redacted]' &&
    row.result === 'success' &&
    row.problem_code === null &&
    isOpaqueIdentifier(row.request_id) &&
    isPlainRecord(completionMetadata) &&
    Object.keys(completionMetadata).length === 1 &&
    completionMetadata.operationId === row.request_id;
  const deletedReaderId =
    row.deleted_reader_id !== null && isOpaqueIdentifier(row.deleted_reader_id)
      ? row.deleted_reader_id
      : null;
  const actor =
    row.actor_realm === 'administrator' && isOpaqueIdentifier(row.actor_id)
      ? { id: row.actor_id, realm: 'administrator' as const }
      : row.actor_realm === 'operator' && isOpaqueIdentifier(row.actor_id)
        ? { id: row.actor_id, realm: 'operator' as const }
        : row.actor_realm === 'anonymous' &&
            row.actor_id === 'anonymous' &&
            row.type === 'administrator-invitation-attempt'
          ? { realm: 'anonymous' as const }
          : row.actor_realm === 'reader' && row.actor_id === '[redacted]' && redacted
            ? { realm: 'reader' as const }
            : null;
  if (
    !ADMIN_AUDIT_EVENT_ALLOWLIST.some(
      (event) => event.version === row.version && event.type === row.type,
    ) ||
    !isOpaqueIdentifier(row.id) ||
    actor === null ||
    (!isOpaqueIdentifier(row.request_id) && !redacted && !completion) ||
    ((row.request_id === '[redacted]' || row.type === 'reader-erasure-completed') &&
      !redacted &&
      !completion) ||
    !/^[a-z][a-z0-9.-]{0,127}$/.test(row.type) ||
    !Number.isSafeInteger(row.version) ||
    !Number.isSafeInteger(row.occurred_at)
  ) {
    return null;
  }
  if (row.subject_id !== null && !isOpaqueIdentifier(row.subject_id) && !redacted && !completion)
    return null;
  const subject: AdminAuditEvent['subject'] =
    row.subject_id !== null &&
    (row.subject_realm === 'reader' || row.subject_realm === 'administrator')
      ? { id: row.subject_id, realm: row.subject_realm }
      : null;
  if (redacted || completion) {
    if (row.subject_realm !== 'redacted' || row.subject_id !== '[redacted]') return null;
  }
  const candidate: unknown = {
    id: row.id,
    version: row.version,
    type: row.type,
    occurredAt: new Date(row.occurred_at).toISOString(),
    actor,
    subject,
    result: row.result,
    requestId: redacted || completion ? null : row.request_id,
    deletedReaderId,
    problemCode: safeProblemCode(row.problem_code),
    metadata: safeMetadata(row.type, row.metadata),
  };
  const parsed = AdminAuditEventSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

async function fetchAuditRows(input: {
  readonly db: D1Database;
  readonly query: AdminAuditEventsQuery;
  readonly after?: AuditCursor;
  readonly limit: number;
}): Promise<AuditRow[]> {
  const conditions = [
    "(event.actor_realm IN ('administrator','operator') OR (event.actor_realm = 'anonymous' AND event.actor_id = 'anonymous' AND event.type = 'administrator-invitation-attempt') OR (event.actor_realm = 'reader' AND event.actor_id = '[redacted]' AND event.request_id = '[redacted]') OR event.type = 'reader-erasure-completed')",
    "event.result IN ('success', 'failure')",
    // These two fields form the cursor key. Keep them safe before encoding a
    // continuation; all other shape failures are handled by projectEvent and
    // skipped while scanning bounded raw chunks.
    "typeof(event.id) = 'text' AND length(event.id) BETWEEN 1 AND 128 AND event.id NOT GLOB '*[^A-Za-z0-9_-]*'",
    "typeof(event.occurred_at) = 'integer' AND event.occurred_at BETWEEN -8640000000000000 AND 8640000000000000",
    `(${ADMIN_AUDIT_EVENT_ALLOWLIST.map(() => '(event.version = ? AND event.type = ?)').join(' OR ')})`,
  ];
  const bindings: (string | number)[] = ADMIN_AUDIT_EVENT_ALLOWLIST.flatMap((event) => [
    event.version,
    event.type,
  ]);
  if (input.query.actorId !== undefined) {
    conditions.push('event.actor_id = ?');
    bindings.push(input.query.actorId);
  }
  if (input.query.readerId !== undefined) {
    conditions.push('reader_reference.reader_id = ?');
    bindings.push(input.query.readerId);
  }
  if (input.query.action !== undefined) {
    conditions.push('event.type = ?');
    bindings.push(input.query.action);
  }
  if (input.query.result !== undefined) {
    conditions.push('event.result = ?');
    bindings.push(input.query.result);
  }
  if (input.query.from !== undefined) {
    conditions.push('event.occurred_at >= ?');
    bindings.push(Date.parse(input.query.from));
  }
  if (input.query.to !== undefined) {
    conditions.push('event.occurred_at <= ?');
    bindings.push(Date.parse(input.query.to));
  }
  if (input.after !== undefined) {
    conditions.push('(event.occurred_at < ? OR (event.occurred_at = ? AND event.id < ?))');
    bindings.push(input.after.occurredAt, input.after.occurredAt, input.after.id);
  }
  bindings.push(input.limit);
  const result = await input.db
    .prepare(
      `SELECT event.id, event.version, event.type, event.occurred_at, event.actor_realm, event.actor_id,
              event.subject_realm, event.subject_id, event.result, event.request_id,
              event.problem_code, event.metadata, reader_reference.reader_id AS deleted_reader_id
        FROM identity_event AS event
        LEFT JOIN reader_erasure_audit_reference AS reader_reference ON reader_reference.event_id = event.id
        WHERE ${conditions.join(' AND ')}
        ORDER BY event.occurred_at DESC, event.id DESC
       LIMIT ?`,
    )
    .bind(...bindings)
    .all<AuditRow>();
  return result.results;
}

export async function readAdminAuditEvents(input: {
  readonly auth: ReturnType<typeof createAdministrationAuth>;
  readonly db: D1Database;
  readonly administratorId: string;
  readonly headers: Headers;
  readonly query: AdminAuditEventsQuery;
}): Promise<AdminAuditEventsOutcome> {
  let authorization: Awaited<ReturnType<typeof authorizeAdministrator>>;
  try {
    authorization = await authorizeAdministrator({
      auth: input.auth,
      db: input.db,
      administratorId: input.administratorId,
      headers: input.headers,
    });
  } catch {
    return { kind: 'internal-error' };
  }
  if (authorization.kind !== 'allowed') return { kind: authorization.kind };

  const cursor = input.query.cursor === undefined ? undefined : decodeCursor(input.query.cursor);
  if (input.query.cursor !== undefined && cursor === null) return { kind: 'bad-cursor' };

  try {
    const items: AdminAuditEvent[] = [];
    let after = cursor ?? undefined;
    let lastScanned: AuditCursor | undefined;
    let scanned = 0;
    while (scanned < MAX_RAW_SCAN_ROWS) {
      const chunkLimit = Math.min(RAW_SCAN_CHUNK_SIZE, MAX_RAW_SCAN_ROWS - scanned);
      const rows = await fetchAuditRows({
        db: input.db,
        query: input.query,
        ...(after === undefined ? {} : { after }),
        limit: chunkLimit,
      });
      if (rows.length === 0) return { kind: 'success', value: { items, nextCursor: null } };
      for (const row of rows) {
        scanned += 1;
        const event = projectEvent(row);
        if (event !== null && items.length === input.query.limit) {
          return {
            kind: 'success',
            value: {
              items,
              nextCursor: lastScanned === undefined ? null : encodeCursor(lastScanned),
            },
          };
        }
        if (event !== null) items.push(event);
        lastScanned = { occurredAt: row.occurred_at, id: row.id };
      }
      after = lastScanned;
      if (rows.length < chunkLimit) {
        return { kind: 'success', value: { items, nextCursor: null } };
      }
    }
    const moreRows = await fetchAuditRows({
      db: input.db,
      query: input.query,
      ...(lastScanned === undefined ? {} : { after: lastScanned }),
      limit: 1,
    });
    return {
      kind: 'success',
      value: {
        items,
        nextCursor:
          moreRows.length > 0 && lastScanned !== undefined ? encodeCursor(lastScanned) : null,
      },
    };
  } catch {
    return { kind: 'internal-error' };
  }
}
