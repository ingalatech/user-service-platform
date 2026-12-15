import {
  check,
  index,
  integer,
  sqliteTable,
  sqliteView,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const passwordPolicyOverride = sqliteTable(
  'password_policy_override',
  {
    id: integer('id').primaryKey(),
    policyJson: text('policy_json').notNull(),
    revision: integer('revision').notNull().default(1),
    mutationToken: text('mutation_token'),
  },
  (table) => [check('password_policy_override_singleton_id', sql`${table.id} = 1`)],
);

export const passwordPolicyGeneration = sqliteTable(
  'password_policy_generation',
  {
    id: integer('id').primaryKey(),
    revision: integer('revision').notNull(),
    mutationToken: text('mutation_token'),
  },
  (table) => [check('password_policy_generation_singleton_id', sql`${table.id} = 1`)],
);

// Logical Reader state projected from the legacy tables during the rollback
// compatibility window; writes continue to target those tables only.
export const readerPasswordPolicyState = sqliteView('reader_password_policy_state', {
  id: integer('id').notNull(),
  policyJson: text('policy_json'),
  revision: integer('revision').notNull(),
}).existing();

// Identity persistence owned by the identity feature slice (ADR-0002,
// ADR-0004). These tables back Better Auth through its Drizzle adapter; they
// are the only place D1 row shapes exist. Public contracts, domain behaviour
// and other feature slices must never import this module — they consume the
// stable application-owned identity boundary instead (ticket #10).
export const user = sqliteTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: integer('email_verified', { mode: 'boolean' }).notNull(),
  image: text('image'),
  firstName: text('first_name'),
  lastName: text('last_name'),
  birthDate: text('birth_date'),
  phone: text('phone'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  // Better Auth Admin plugin capability (ticket #59). `role` carries the
  // administrative role (`admin`) versus the default (`user`); ban fields
  // support the engine's ban lifecycle. All are nullable at the storage
  // level (pre-admin rows predate the capability); the plugin supplies the
  // application defaults. No row here ever seeds credentials or privileged
  // identities: the first administrator is created by the explicit bootstrap
  // operation through Better Auth APIs.
  role: text('role'),
  banned: integer('banned', { mode: 'boolean' }).notNull().default(false),
  banReason: text('ban_reason'),
  banExpires: integer('ban_expires', { mode: 'timestamp' }),
});

// Administration identities use their own Better Auth models and tables. The
// matching Auth model keys are supplied by adminIdentitySchema below; table
// names are physical D1 boundaries, not aliases for Reader `user` rows.
export const adminUser = sqliteTable('admin_user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: integer('email_verified', { mode: 'boolean' }).notNull(),
  image: text('image'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  role: text('role'),
  banned: integer('banned', { mode: 'boolean' }).notNull().default(false),
  banReason: text('ban_reason'),
  banExpires: integer('ban_expires', { mode: 'timestamp' }),
});

export const adminSession = sqliteTable('admin_session', {
  id: text('id').primaryKey(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  token: text('token').notNull().unique(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  impersonatedBy: text('impersonated_by'),
  userId: text('user_id')
    .notNull()
    .references(() => adminUser.id, { onDelete: 'cascade' }),
});

export const adminAccount = sqliteTable('admin_account', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: text('user_id')
    .notNull()
    .references(() => adminUser.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: integer('access_token_expires_at', { mode: 'timestamp' }),
  refreshTokenExpiresAt: integer('refresh_token_expires_at', { mode: 'timestamp' }),
  scope: text('scope'),
  password: text('password'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

export const adminVerification = sqliteTable('admin_verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }),
  updatedAt: integer('updated_at', { mode: 'timestamp' }),
});

export const session = sqliteTable('session', {
  id: text('id').primaryKey(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  token: text('token').notNull().unique(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  // Better Auth Admin plugin session field for impersonation tracking
  // (ticket #59). Null for ordinary sessions.
  impersonatedBy: text('impersonated_by'),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
});

export const readerJwtSession = sqliteTable(
  'reader_jwt_session',
  {
    sessionId: text('session_id')
      .primaryKey()
      .references(() => session.id, { onDelete: 'cascade' }),
    renewalDigest: text('renewal_digest').notNull().unique(),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [index('reader_jwt_session_expiry_idx').on(table.expiresAt)],
);

export const account = sqliteTable('account', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: integer('access_token_expires_at', { mode: 'timestamp' }),
  refreshTokenExpiresAt: integer('refresh_token_expires_at', { mode: 'timestamp' }),
  scope: text('scope'),
  password: text('password'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

export const googleRedirectCode = sqliteTable(
  'google_redirect_code',
  {
    id: text('id').primaryKey(),
    consumerOrigin: text('consumer_origin').notNull(),
    verifierDigest: text('verifier_digest').notNull(),
    codeDigest: text('code_digest').unique(),
    sessionId: text('session_id').references(() => session.id, { onDelete: 'cascade' }),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [index('google_redirect_code_expiry_idx').on(table.expiresAt)],
);

export const verification = sqliteTable('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }),
  updatedAt: integer('updated_at', { mode: 'timestamp' }),
});

// Application-owned latest-token guard. Better Auth remains the signer and
// verifier; this table only stores a digest and lifecycle metadata.
export const emailVerificationToken = sqliteTable('email_verification_token', {
  targetEmail: text('target_email').primaryKey(),
  tokenDigest: text('token_digest').notNull().unique(),
  expiresAt: integer('expires_at').notNull(),
  issuedAt: integer('issued_at').notNull(),
  consumedAt: integer('consumed_at'),
});

export const adminEmailVerificationToken = sqliteTable('admin_email_verification_token', {
  targetEmail: text('target_email').primaryKey(),
  tokenDigest: text('token_digest').notNull().unique(),
  expiresAt: integer('expires_at').notNull(),
  issuedAt: integer('issued_at').notNull(),
  consumedAt: integer('consumed_at'),
});

// Singleton application-owned first-admin state machine. The expiry makes an
// unclaimed lease recoverable; provisionalUserId is preallocated before calling
// Better Auth so a crash after createUser remains identifiable. winnerUserId is
// the durable, non-expiring claim that fences later promotion/cleanup. Delivery
// status remains pending until the AuthMailer promise succeeds.
export const adminBootstrapGuard = sqliteTable('admin_bootstrap_guard', {
  id: integer('id').primaryKey(),
  ownerNonce: text('owner_nonce').notNull(),
  expiresAt: integer('expires_at').notNull(),
  completedAt: integer('completed_at'),
  provisionalUserId: text('provisional_user_id'),
  winnerUserId: text('winner_user_id'),
  verificationStatus: text('verification_status'),
});

// Application-owned record of every preallocated provisional identity. Keeping
// each attempt separate lets a new lease owner use a fresh ID without losing
// the exact IDs an older, crashed Better Auth createUser may have persisted.
export const adminBootstrapAttempt = sqliteTable('admin_bootstrap_attempt', {
  userId: text('user_id').primaryKey(),
  ownerNonce: text('owner_nonce').notNull(),
  state: text('state').notNull(),
  createdAt: integer('created_at').notNull(),
});

// The one-time first-Administrator invitation has its own durable singleton.
// It intentionally retains no email, token, or message payload after acceptance.
export const administratorInitialInvitation = sqliteTable(
  'administrator_initial_invitation',
  {
    id: integer('id').primaryKey(),
    state: text('state').notNull(),
    invitationId: text('invitation_id').notNull().unique(),
    claimToken: text('claim_token'),
    claimExpiresAt: integer('claim_expires_at'),
    createdAt: integer('created_at').notNull(),
    completedAt: integer('completed_at'),
  },
  (table) => [check('administrator_initial_invitation_singleton_id', sql`${table.id} = 1`)],
);

// Durable consumer-JWT signing-key ring (spec #150, ADR-0013). This table
// backs the pinned Better Auth JWT capability through its Drizzle adapter:
// one row per asymmetric signing key, with the private key encrypted through
// the engine facility. Keys persist per deployment in D1 so separate
// auth/Worker instances with the same database reuse them; no per-request or
// per-isolate ephemeral generation. Only public key material ever leaves the
// service through GET /v1/auth/jwks.
export const jwks = sqliteTable('jwks', {
  id: text('id').primaryKey(),
  publicKey: text('public_key').notNull(),
  privateKey: text('private_key').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }),
  alg: text('alg'),
  crv: text('crv'),
});

// R2-backed Account Photos (ticket #247, ADR-0003). The public flag is opt-in
// only for new explicit owner uploads; existing rows remain private by default.
// Better Auth's user.image contains only the opaque service route reference;
// the R2 object key stays private in D1. Superseded-object deletion is durable.
export const userPhoto = sqliteTable(
  'user_photo',
  {
    photoId: text('photo_id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    objectKey: text('object_key').notNull().unique(),
    contentType: text('content_type').notNull(),
    byteLength: integer('byte_length').notNull(),
    state: text('state').notNull(),
    isPublic: integer('is_public', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at').notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextAttemptAt: integer('next_attempt_at').notNull().default(0),
  },
  (table) => [
    index('user_photo_state_next_created_idx').on(
      table.state,
      table.nextAttemptAt,
      table.createdAt,
    ),
  ],
);

// A short-lived per-User mutation lease serializes photo replacement/removal
// while allowing ordinary Account Details writes that do not touch `image`.
export const userPhotoLock = sqliteTable('user_photo_lock', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  lockToken: text('lock_token').notNull(),
  expiresAt: integer('expires_at').notNull(),
});

// Durable cleanup intent survives R2 failures and Worker restarts. Staged rows
// are reconciled against the authoritative Better Auth image reference before
// the old object may be deleted.
export const userPhotoCleanup = sqliteTable(
  'user_photo_cleanup',
  {
    cleanupId: text('cleanup_id').primaryKey(),
    userId: text('user_id').notNull(),
    objectKey: text('object_key').notNull(),
    photoId: text('photo_id'),
    sourcePhotoId: text('source_photo_id'),
    replacementPhotoId: text('replacement_photo_id'),
    state: text('state').notNull(),
    createdAt: integer('created_at').notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextAttemptAt: integer('next_attempt_at').notNull().default(0),
  },
  (table) => [
    index('user_photo_cleanup_state_next_created_idx').on(
      table.state,
      table.nextAttemptAt,
      table.createdAt,
    ),
  ],
);

export const readerAccessState = sqliteTable('reader_access_state', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  state: text('state').notNull().default('active'),
  revision: integer('revision').notNull().default(1),
  // Per-mutation fence for revision CAS. Dependent token/event statements in
  // the same D1 batch must match this opaque token, so an ABA CAS loser cannot
  // act on a revision that a concurrent winner already advanced.
  mutationToken: text('mutation_token'),
  updatedAt: integer('updated_at').notNull(),
});

// Detached minimum evidence for a completed Reader erasure. It deliberately
// contains no Reader ID, deletion-request ID, email, provider subject or notes.
export const readerErasureReceipt = sqliteTable(
  'reader_erasure_receipt',
  {
    operationId: text('operation_id').primaryKey(),
    administratorId: text('administrator_id').notNull(),
    idempotencyKeyDigest: text('idempotency_key_digest').notNull(),
    commandDigest: text('command_digest').notNull(),
    completedAt: integer('completed_at').notNull(),
    result: text('result').notNull(),
  },
  (table) => [
    uniqueIndex('reader_erasure_receipt_actor_key_idx').on(
      table.administratorId,
      table.idempotencyKeyDigest,
    ),
    check('reader_erasure_receipt_result_check', sql`${table.result} = 'completed'`),
  ],
);

// Per-event correlation for Audit Admin only. Event Ledger rows remain
// redacted; this relation retains no data other than the original Reader ID.
export const readerErasureAuditReference = sqliteTable(
  'reader_erasure_audit_reference',
  {
    eventId: text('event_id').primaryKey(),
    readerId: text('reader_id').notNull(),
  },
  (table) => [index('reader_erasure_audit_reference_reader_idx').on(table.readerId)],
);

export const readerGoogleLoginAttempt = sqliteTable(
  'reader_google_login_attempt',
  {
    nonceDigest: text('nonce_digest').primaryKey(),
    browserDigest: text('browser_digest').notNull(),
    expiresAt: integer('expires_at').notNull(),
    consumedAt: integer('consumed_at'),
  },
  (table) => [index('reader_google_login_attempt_expiry_idx').on(table.expiresAt)],
);

export const readerGoogleLinkAttempt = sqliteTable(
  'reader_google_link_attempt',
  {
    nonceDigest: text('nonce_digest').primaryKey(),
    browserDigest: text('browser_digest').notNull(),
    readerId: text('reader_id').notNull(),
    sessionId: text('session_id').notNull(),
    expiresAt: integer('expires_at').notNull(),
    consumedAt: integer('consumed_at'),
  },
  (table) => [index('reader_google_link_attempt_expiry_idx').on(table.expiresAt)],
);

export const administratorAccessState = sqliteTable('administrator_access_state', {
  userId: text('user_id')
    .primaryKey()
    .references(() => adminUser.id, { onDelete: 'cascade' }),
  state: text('state').notNull().default('active'),
  revision: integer('revision').notNull().default(1),
  mutationToken: text('mutation_token'),
  updatedAt: integer('updated_at').notNull(),
});

export const administratorInvitation = sqliteTable(
  'administrator_invitation',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    normalizedEmail: text('normalized_email').notNull(),
    tokenDigest: text('token_digest').notNull().unique(),
    state: text('state').notNull(),
    revision: integer('revision').notNull().default(1),
    expiresAt: integer('expires_at').notNull(),
    cooldownUntil: integer('cooldown_until').notNull(),
    sealedPayload: text('sealed_payload'),
    claimToken: text('claim_token'),
    claimExpiresAt: integer('claim_expires_at'),
    createdBy: text('created_by').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    acceptedAt: integer('accepted_at'),
  },
  (table) => [
    check(
      'administrator_invitation_state_check',
      sql`${table.state} IN ('pending', 'accepted', 'cancelled', 'superseded', 'expired')`,
    ),
    uniqueIndex('administrator_invitation_pending_email_idx')
      .on(table.normalizedEmail)
      .where(sql`${table.state} = 'pending'`),
    index('administrator_invitation_state_created_idx').on(table.state, table.createdAt),
    index('administrator_invitation_expiry_idx').on(table.expiresAt),
  ],
);

export const administratorMessageWorkflow = sqliteTable(
  // One retained latest workflow per Administrator and message kind. `pending`
  // is an active scheduling claim; verification-token expiry does not expire
  // this row, and terminal action-token states are not materialized here. A
  // later eligible request updates the retained row.
  'administrator_message_workflow',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => adminUser.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    state: text('state').notNull(),
    cooldownUntil: integer('cooldown_until').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    lastScheduledAt: integer('last_scheduled_at'),
    claimToken: text('claim_token'),
    claimedAt: integer('claimed_at'),
  },
  (table) => [
    uniqueIndex('administrator_message_workflow_user_kind_idx').on(table.userId, table.kind),
    index('administrator_message_workflow_cooldown_idx').on(table.cooldownUntil),
  ],
);

// Application-owned append-only ledger. Feature code only projects explicitly
// allowlisted event types and metadata; raw rows are never an HTTP contract.
export const identityEvent = sqliteTable(
  'identity_event',
  {
    id: text('id').primaryKey(),
    version: integer('version').notNull().default(1),
    type: text('type').notNull(),
    occurredAt: integer('occurred_at').notNull(),
    actorRealm: text('actor_realm').notNull(),
    actorId: text('actor_id').notNull(),
    subjectRealm: text('subject_realm'),
    subjectId: text('subject_id'),
    result: text('result').notNull(),
    requestId: text('request_id').notNull(),
    problemCode: text('problem_code'),
    metadata: text('metadata'),
  },
  (table) => [
    index('identity_event_subject_time_idx').on(
      table.subjectRealm,
      table.subjectId,
      table.occurredAt,
      table.id,
    ),
    index('identity_event_actor_time_idx').on(
      table.actorRealm,
      table.actorId,
      table.occurredAt,
      table.id,
    ),
  ],
);

export const identityReservation = sqliteTable(
  'identity_reservation',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    realm: text('realm').notNull(),
    normalizedValue: text('normalized_value').notNull(),
    subjectId: text('subject_id').notNull(),
    workflowId: text('workflow_id').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [
    uniqueIndex('identity_reservation_global_value_idx').on(table.kind, table.normalizedValue),
    index('identity_reservation_expiry_idx').on(table.expiresAt),
  ],
);

export const adminIdempotencyRecord = sqliteTable(
  'admin_idempotency_record',
  {
    id: text('id').primaryKey(),
    actorId: text('actor_id').notNull(),
    key: text('key').notNull(),
    method: text('method').notNull(),
    normalizedPath: text('normalized_path').notNull(),
    targetId: text('target_id').notNull(),
    bodyHash: text('body_hash').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBody: text('response_body').notNull(),
    retryPayload: text('retry_payload'),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (table) => [
    uniqueIndex('admin_idempotency_scope_key_idx').on(
      table.actorId,
      table.method,
      table.normalizedPath,
      table.targetId,
      table.key,
    ),
    index('admin_idempotency_expiry_idx').on(table.expiresAt),
  ],
);

export const readerMessageWorkflow = sqliteTable(
  'reader_message_workflow',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    state: text('state').notNull(),
    cooldownUntil: integer('cooldown_until').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    lastScheduledAt: integer('last_scheduled_at'),
    // Durable claim lease. The controller that commits the workflow claim
    // owns the same opaque token used to fence its post-commit scheduling
    // result; a crashed claimant becomes reclaimable after the lease expires.
    claimToken: text('claim_token'),
    claimedAt: integer('claimed_at'),
  },
  (table) => [
    uniqueIndex('reader_message_workflow_user_kind_idx').on(table.userId, table.kind),
    index('reader_message_workflow_cooldown_idx').on(table.cooldownUntil),
  ],
);

export const readerEmailChangeWorkflow = sqliteTable(
  'reader_email_change_workflow',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    oldEmail: text('old_email').notNull(),
    newEmail: text('new_email').notNull(),
    normalizedNewEmail: text('normalized_new_email').notNull(),
    state: text('state').notNull(),
    revision: integer('revision').notNull().default(1),
    supersedesId: text('supersedes_id'),
    creatorId: text('creator_id').notNull(),
    creationKey: text('creation_key').notNull(),
    expiresAt: integer('expires_at').notNull(),
    cooldownUntil: integer('cooldown_until').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    lastScheduledAt: integer('last_scheduled_at'),
    claimToken: text('claim_token'),
    claimedAt: integer('claimed_at'),
  },
  (table) => [
    uniqueIndex('reader_email_change_pending_user_idx')
      .on(table.userId)
      .where(sql`${table.state} = 'pending'`),
    index('reader_email_change_user_created_idx').on(table.userId, table.createdAt, table.id),
    index('reader_email_change_expiry_idx').on(table.expiresAt),
  ],
);

export const readerDeletionRequest = sqliteTable(
  'reader_deletion_request',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    state: text('state').notNull(),
    revision: integer('revision').notNull().default(1),
    previousAccessState: text('previous_access_state').notNull(),
    requestNote: text('request_note'),
    decisionNote: text('decision_note'),
    cancellationNote: text('cancellation_note'),
    createdBy: text('created_by').notNull(),
    updatedBy: text('updated_by').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    check(
      'reader_deletion_request_state_check',
      sql`${table.state} IN ('pending_review', 'approved', 'rejected', 'cancelled')`,
    ),
    check(
      'reader_deletion_request_snapshot_check',
      sql`${table.previousAccessState} IN ('active', 'disabled')`,
    ),
    check(
      'reader_deletion_request_decision_note_check',
      sql`${table.state} NOT IN ('approved', 'rejected') OR ${table.decisionNote} IS NOT NULL`,
    ),
    uniqueIndex('reader_deletion_request_active_user_idx')
      .on(table.userId)
      .where(sql`${table.state} IN ('pending_review', 'approved')`),
    index('reader_deletion_request_user_created_idx').on(table.userId, table.createdAt, table.id),
  ],
);

// Adapter-facing schema object for Better Auth's Drizzle adapter. Kept next
// to the tables so the mapping cannot drift from the table definitions.
export const identitySchema = {
  user,
  session,
  account,
  verification,
  emailVerificationToken,
  adminBootstrapGuard,
  adminBootstrapAttempt,
  jwks,
};

export const adminIdentitySchema = {
  user: adminUser,
  session: adminSession,
  account: adminAccount,
  verification: adminVerification,
  adminEmailVerificationToken,
  adminBootstrapGuard,
  adminBootstrapAttempt,
};
