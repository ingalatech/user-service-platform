import { applyD1Migrations, env } from 'cloudflare:test';
import type { D1Migration } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { R2Bucket } from '@cloudflare/workers-types';
import { createApp } from '../../app.js';
import type { Env } from '../../env.js';
import { InMemoryAuthMailer } from './mailer.js';
import { eraseReader } from './admin-reader-erasure.js';
import { createIdentityRuntime } from './identity-runtime.js';
import { seedAndLoginFixtureAdministrator } from '../../../test/fixtures/administrator.js';
import { COMPILED_CONFIG_DEFINE_NAME, LOCAL_PROFILE } from '../../config/profiles.js';

const workerEnv = env as typeof env & { readonly FILES: R2Bucket };
const migrations = env.TEST_MIGRATIONS as D1Migration[];
const mailer = new InMemoryAuthMailer();
const app = createApp({ authMailer: mailer });

function testEnv(
  db: Env['DB'] = workerEnv.DB,
  environment = 'test',
  files: R2Bucket = workerEnv.FILES,
): Env {
  return {
    DB: db,
    FILES: files,
    ENVIRONMENT: environment,
    BETTER_AUTH_SECRET: 'synthetic-reader-erasure-test-secret-32-plus',
    AUTH_REGISTRATION_ENABLED: 'true',
    AUTH_EMAIL_PASSWORD_ENABLED: 'true',
    AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
  };
}

async function request(
  path: string,
  method: 'DELETE' | 'GET' | 'POST' | 'PUT',
  options: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {},
  db: Env['DB'] = workerEnv.DB,
): Promise<Response> {
  return app.request(
    path,
    {
      method,
      headers: {
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options.cookie === undefined
          ? {}
          : !options.cookie.includes('=') && options.cookie.split('.').length === 3
            ? { authorization: `Bearer ${options.cookie}` }
            : { cookie: options.cookie }),
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    },
    testEnv(db),
  );
}

function tokenFromLastMessage(): string {
  const message = mailer.sent.at(-1);
  if (message === undefined) throw new Error('Expected a verification message.');
  const token = new URL(message.url).searchParams.get('token');
  if (token === null) throw new Error('Expected a verification token.');
  return token;
}

async function cookieFrom(response: Response): Promise<string> {
  const body = (await response.json()) as { readonly accessToken?: string };
  if (body.accessToken === undefined) throw new Error('Expected a Reader access token.');
  return body.accessToken;
}

async function bootstrapAdministrator(): Promise<string> {
  const email = 'deletion-admin@example.com';
  const administrator = await seedAndLoginFixtureAdministrator({
    db: workerEnv.DB,
    name: 'Deletion Admin',
    email,
    password: 'Correct-horse-41',
    login: () =>
      request('/v1/admin/auth/login', 'POST', {
        body: { email, password: 'Correct-horse-41' },
      }),
  });
  return administrator.cookie;
}

async function registerReader(email = 'deletion-reader@example.com'): Promise<{
  readonly id: string;
  readonly cookie: string;
}> {
  const registered = await request('/v1/auth/register', 'POST', {
    body: { email, password: 'Correct-horse-42' },
  });
  expect(registered.status).toBe(201);
  const identity = (await registered.json()) as { id: string };
  expect((await request('/v1/auth/request-verification', 'POST', { body: { email } })).status).toBe(
    202,
  );
  expect(
    (await request('/v1/auth/verify-email', 'POST', { body: { token: tokenFromLastMessage() } }))
      .status,
  ).toBe(200);
  const login = await request('/v1/auth/reader-session/login', 'POST', {
    body: { email, password: 'Correct-horse-42' },
  });
  expect(login.status).toBe(200);
  const token = await cookieFrom(login);
  return { id: identity.id, cookie: token };
}

async function registerUnverifiedReader(email: string): Promise<string> {
  const registered = await request('/v1/auth/register', 'POST', {
    body: { email, password: 'Correct-horse-42' },
  });
  expect(registered.status).toBe(201);
  const identity = (await registered.json()) as { id: string };
  return identity.id;
}

function raceDeletionIntoNextBatch(readerId: string): {
  readonly db: Env['DB'];
  injected(): boolean;
} {
  let inserted = false;
  const db = new Proxy(workerEnv.DB, {
    get(database, property) {
      if (property === 'batch') {
        return async (statements: Parameters<Env['DB']['batch']>[0]) => {
          if (!inserted) {
            inserted = true;
            const now = Date.now();
            await workerEnv.DB.prepare(
              `INSERT INTO reader_deletion_request
               (id, user_id, state, revision, previous_access_state, created_by, updated_by,
                created_at, updated_at)
               VALUES (?, ?, 'pending_review', 1, 'active', 'race-admin', 'race-admin', ?, ?)`,
            )
              .bind(crypto.randomUUID(), readerId, now, now)
              .run();
          }
          return database.batch(statements);
        };
      }
      const value: unknown = Reflect.get(database, property, database);
      if (typeof value === 'function') {
        const bound: unknown = value.bind(database);
        return bound;
      }
      return value;
    },
  });
  return { db, injected: () => inserted };
}

async function createDeletionRequest(input: {
  readonly readerId: string;
  readonly cookie: string;
  readonly accountRevision: number;
  readonly key: string;
  readonly note?: string;
  readonly files?: R2Bucket;
}): Promise<Response> {
  return request(`/v1/admin/users/${input.readerId}/deletion-requests`, 'POST', {
    cookie: input.cookie,
    headers: {
      'if-match': `"${String(input.accountRevision)}"`,
      'idempotency-key': input.key,
    },
    body: input.note === undefined ? {} : { note: input.note },
  });
}

async function transitionDeletionRequest(input: {
  readonly readerId: string;
  readonly requestId: string;
  readonly cookie: string;
  readonly revision: number;
  readonly key: string;
  readonly state: 'pending_review' | 'approved' | 'rejected' | 'cancelled';
  readonly note?: string;
}): Promise<Response> {
  return request(
    `/v1/admin/users/${input.readerId}/deletion-requests/${input.requestId}/status`,
    'PUT',
    {
      cookie: input.cookie,
      headers: { 'if-match': `"${String(input.revision)}"`, 'idempotency-key': input.key },
      body:
        input.note === undefined
          ? { state: input.state }
          : { state: input.state, note: input.note },
    },
  );
}

async function eraseDeletionRequest(input: {
  readonly readerId: string;
  readonly requestId: string;
  readonly cookie: string;
  readonly revision: number;
  readonly key: string;
  readonly note?: string;
  readonly files?: R2Bucket;
}): Promise<Response> {
  const body = input.note === undefined ? {} : { note: input.note };
  return app.request(
    `/v1/admin/users/${input.readerId}/deletion-requests/${input.requestId}/erase`,
    {
      method: 'POST',
      headers: {
        cookie: input.cookie,
        'content-type': 'application/json',
        'if-match': `"${String(input.revision)}"`,
        'idempotency-key': input.key,
      },
      body: JSON.stringify(body),
    },
    testEnv(workerEnv.DB, 'test', input.files ?? workerEnv.FILES),
  );
}

beforeAll(async () => {
  await applyD1Migrations(workerEnv.DB, migrations);
});

beforeEach(async () => {
  let cursor: string | undefined;
  for (;;) {
    const page = await workerEnv.FILES.list({
      prefix: 'account-photos/',
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (page.objects.length > 0) await workerEnv.FILES.delete(page.objects.map(({ key }) => key));
    if (!page.truncated) break;
    cursor = page.cursor;
  }
  await workerEnv.DB.batch([
    workerEnv.DB.prepare('DELETE FROM reader_erasure_audit_reference'),
    workerEnv.DB.prepare('DELETE FROM reader_erasure_receipt'),
    workerEnv.DB.prepare('DELETE FROM reader_deletion_request'),
    workerEnv.DB.prepare('DELETE FROM identity_event'),
    workerEnv.DB.prepare('DELETE FROM admin_idempotency_record'),
    workerEnv.DB.prepare('DELETE FROM reader_access_state'),
    workerEnv.DB.prepare('DELETE FROM user_photo_cleanup'),
    workerEnv.DB.prepare('DELETE FROM admin_session'),
    workerEnv.DB.prepare('DELETE FROM admin_account'),
    workerEnv.DB.prepare('DELETE FROM admin_verification'),
    workerEnv.DB.prepare('DELETE FROM admin_email_verification_token'),
    workerEnv.DB.prepare('DELETE FROM admin_user'),
    workerEnv.DB.prepare('DELETE FROM admin_bootstrap_attempt'),
    workerEnv.DB.prepare('DELETE FROM admin_bootstrap_guard'),
    workerEnv.DB.prepare('DELETE FROM session'),
    workerEnv.DB.prepare('DELETE FROM account'),
    workerEnv.DB.prepare('DELETE FROM verification'),
    workerEnv.DB.prepare('DELETE FROM email_verification_token'),
    workerEnv.DB.prepare('DELETE FROM user'),
  ]);
  mailer.clear();
});

describe('Reader deletion-request HTTP workflow', () => {
  it('upgrades existing Reader access rows and preserves the request revision default', async () => {
    const migration = migrations.find(({ name }) => name.includes('0022_'));
    if (migration === undefined) throw new Error('Expected the #274 migration.');
    const activeReader = await registerReader('upgrade-active-reader@example.com');
    const disabledReader = await registerReader('upgrade-disabled-reader@example.com');
    const now = Date.now();
    await workerEnv.DB.batch([
      workerEnv.DB.prepare(
        `INSERT INTO reader_access_state (user_id, state, revision, updated_at)
         VALUES (?, 'active', 4, ?)`,
      ).bind(activeReader.id, now),
      workerEnv.DB.prepare(
        `INSERT INTO reader_access_state (user_id, state, revision, updated_at)
         VALUES (?, 'disabled', 7, ?)`,
      ).bind(disabledReader.id, now),
    ]);
    await workerEnv.DB.prepare('DROP TRIGGER reader_deletion_snapshot_immutable').run();
    await workerEnv.DB.prepare('DROP TABLE reader_deletion_request').run();
    const upgradeTable = 'reader_deletion_upgrade_migrations';
    await workerEnv.DB.prepare(`DROP TABLE IF EXISTS ${upgradeTable}`).run();
    await applyD1Migrations(workerEnv.DB, [migration], upgradeTable);

    const states = await workerEnv.DB.prepare(
      `SELECT user_id, state, revision FROM reader_access_state
       WHERE user_id IN (?, ?) ORDER BY user_id`,
    )
      .bind(activeReader.id, disabledReader.id)
      .all<{ user_id: string; state: string; revision: number }>();
    expect(states.results).toEqual(
      expect.arrayContaining([
        { user_id: activeReader.id, state: 'active', revision: 4 },
        { user_id: disabledReader.id, state: 'disabled', revision: 7 },
      ]),
    );
    expect(states.results).toHaveLength(2);
    const insert = await workerEnv.DB.prepare(
      `INSERT INTO reader_deletion_request
       (id, user_id, state, previous_access_state, created_by, updated_by, created_at, updated_at)
       VALUES ('migration-default-request', ?, 'pending_review', 'active', 'admin', 'admin', ?, ?)`,
    )
      .bind(activeReader.id, now, now)
      .run();
    expect(insert.success).toBe(true);
    expect(
      await workerEnv.DB.prepare(
        `SELECT revision FROM reader_deletion_request WHERE id = 'migration-default-request'`,
      ).first<{ revision: number }>(),
    ).toEqual({ revision: 1 });
    await workerEnv.DB.prepare(`DROP TABLE ${upgradeTable}`).run();
  });

  it('creates a pending request, snapshots access state, revokes sessions and separates effective access', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader();
    const expiredSessionNow = Math.floor(Date.now() / 1_000);
    await workerEnv.DB.prepare(
      `INSERT INTO session(id,expires_at,token,created_at,updated_at,user_id)
       VALUES('expired-before-deletion',?,'expired-token',?,?,?)`,
    )
      .bind(expiredSessionNow - 60, expiredSessionNow - 120, expiredSessionNow - 120, reader.id)
      .run();
    const detail = await request(`/v1/admin/users/${reader.id}`, 'GET', {
      cookie: administratorCookie,
    });
    expect(detail.status).toBe(200);
    expect(detail.headers.get('etag')).toBe('"1"');
    const verificationMessageCount = mailer.sent.length;

    const created = await request(`/v1/admin/users/${reader.id}/deletion-requests`, 'POST', {
      cookie: administratorCookie,
      headers: { 'if-match': '"1"', 'idempotency-key': 'delete-reader-create-1' },
      body: { note: 'Review requested by account holder.' },
    });
    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('private, no-store');
    expect(mailer.sent).toHaveLength(verificationMessageCount);
    const createdBody = (await created.json()) as { requestId: string };
    expect(createdBody).toMatchObject({
      state: 'pending_review',
      changed: true,
      previousAccessState: 'active',
      revision: 1,
    });
    expect(JSON.stringify(createdBody)).not.toContain('Review requested by account holder.');
    expect(
      await workerEnv.DB.prepare(
        'SELECT count(*) AS count FROM session WHERE user_id = ? AND expires_at > ?',
      )
        .bind(reader.id, expiredSessionNow)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
    expect(
      await workerEnv.DB.prepare('SELECT count(*) AS count FROM session WHERE id=?')
        .bind('expired-before-deletion')
        .first<{ count: number }>(),
    ).toEqual({ count: 1 });
    const suspendedSessions = await request(`/v1/admin/users/${reader.id}/sessions`, 'GET', {
      cookie: administratorCookie,
    });
    expect(suspendedSessions.status).toBe(200);
    expect(await suspendedSessions.json()).toMatchObject({ items: [], total: 0, nextCursor: null });
    const suspendedCleanup = await request(`/v1/admin/users/${reader.id}/sessions`, 'DELETE', {
      cookie: administratorCookie,
    });
    expect(suspendedCleanup.status).toBe(200);
    expect(await suspendedCleanup.json()).toMatchObject({ state: 'suspended', changed: false });
    const events = await workerEnv.DB.prepare(
      `SELECT type, result, metadata FROM identity_event WHERE subject_id = ? ORDER BY type`,
    )
      .bind(reader.id)
      .all<{ type: string; result: string; metadata: string | null }>();
    expect(events.results.map((event) => [event.type, event.result])).toEqual([
      ['deletion-request-attempt', 'success'],
      ['deletion-requested', 'success'],
      ['sessions-revoke-attempt', 'success'],
    ]);
    const deletionLifecycle = events.results.find((event) => event.type === 'deletion-requested');
    expect(JSON.parse(deletionLifecycle?.metadata ?? '{}')).toMatchObject({
      revokedSessionCount: 1,
    });
    expect(
      events.results.some(
        (event) => event.type === 'session-revoked' || event.type === 'sessions-revoked',
      ),
    ).toBe(false);
    expect(JSON.stringify(events.results)).not.toContain('Review requested by account holder.');
    expect(
      await workerEnv.DB.prepare(
        `SELECT method, normalized_path, target_id, expires_at - created_at AS retention
         FROM admin_idempotency_record WHERE key = 'delete-reader-create-1'`,
      ).first<{
        method: string;
        normalized_path: string;
        target_id: string;
        retention: number;
      }>(),
    ).toEqual({
      method: 'POST',
      normalized_path: '/v1/admin/users/:userId/deletion-requests',
      target_id: reader.id,
      retention: 86_400_000,
    });
    const loginAfterRequest = await request('/v1/auth/reader-session/login', 'POST', {
      body: { email: 'deletion-reader@example.com', password: 'Correct-horse-42' },
    });
    expect(loginAfterRequest.status).not.toBe(200);
    expect(loginAfterRequest.headers.get('set-cookie')).toBeNull();
    expect((await request('/v1/me', 'GET', { cookie: reader.cookie })).status).toBe(401);
    const readerState = await request('/v1/auth/reader-state', 'POST', {
      cookie: reader.cookie,
      body: {},
    });
    expect(readerState.status).toBe(401);
    expect(readerState.headers.get('cache-control')).toBe('private, no-store');

    const updatedDetail = await request(`/v1/admin/users/${reader.id}`, 'GET', {
      cookie: administratorCookie,
    });
    const updatedDetailText = await updatedDetail.text();
    expect(JSON.parse(updatedDetailText)).toMatchObject({
      revision: 2,
      access: { state: 'active', effectiveState: 'suspended' },
      deletionState: 'pending_review',
      activeWorkflows: [
        expect.objectContaining({
          id: createdBody.requestId,
          type: 'deletion-request',
          state: 'pending_review',
          revision: 1,
        }),
      ],
    });
    expect(updatedDetailText).not.toContain('Review requested by account holder.');
  });

  it('enforces decision notes, state transitions, no-ops and terminal contradictions', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('state-machine-reader@example.com');
    const created = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'state-machine-create',
    });
    const requestBody = (await created.json()) as { requestId: string };

    const missingDecisionNote = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: requestBody.requestId,
      cookie: administratorCookie,
      revision: 1,
      key: 'approval-note-required',
      state: 'approved',
    });
    expect(missingDecisionNote.status).toBe(400);
    expect(missingDecisionNote.headers.get('cache-control')).toBe('private, no-store');
    expect(await missingDecisionNote.json()).toMatchObject({ code: 'bad-request' });
    const missingRejectionNote = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: requestBody.requestId,
      cookie: administratorCookie,
      revision: 1,
      key: 'rejection-note-required',
      state: 'rejected',
    });
    expect(missingRejectionNote.status).toBe(400);
    expect(await missingRejectionNote.json()).toMatchObject({ code: 'bad-request' });

    const samePending = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: requestBody.requestId,
      cookie: administratorCookie,
      revision: 1,
      key: 'same-pending-noop',
      state: 'pending_review',
    });
    expect(samePending.status).toBe(200);
    expect(await samePending.json()).toMatchObject({
      requestId: requestBody.requestId,
      state: 'pending_review',
      changed: false,
      revision: 1,
      accountRevision: 2,
    });

    const approved = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: requestBody.requestId,
      cookie: administratorCookie,
      revision: 1,
      key: 'approve-deletion',
      state: 'approved',
      note: 'Approval reviewed by the account team.',
    });
    expect(approved.status).toBe(200);
    expect(approved.headers.get('etag')).toBe('"2"');
    expect(await approved.json()).toMatchObject({ state: 'approved', changed: true, revision: 2 });
    const approvedDetail = await request(`/v1/admin/users/${reader.id}`, 'GET', {
      cookie: administratorCookie,
    });
    expect(await approvedDetail.json()).toMatchObject({
      access: { state: 'active', effectiveState: 'suspended' },
      deletionState: 'approved',
    });

    const sameApproved = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: requestBody.requestId,
      cookie: administratorCookie,
      revision: 2,
      key: 'same-approved-noop',
      state: 'approved',
      note: 'Approval remains confirmed.',
    });
    expect(sameApproved.status).toBe(200);
    expect(await sameApproved.json()).toMatchObject({
      state: 'approved',
      changed: false,
      revision: 2,
    });

    const contradiction = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: requestBody.requestId,
      cookie: administratorCookie,
      revision: 2,
      key: 'approved-to-rejected',
      state: 'rejected',
      note: 'Contradictory terminal action.',
    });
    expect(contradiction.status).toBe(409);
    expect(await contradiction.json()).toMatchObject({ code: 'invalid-transition' });

    const cancelled = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: requestBody.requestId,
      cookie: administratorCookie,
      revision: 2,
      key: 'cancel-approved',
      state: 'cancelled',
    });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({
      state: 'cancelled',
      previousAccessState: 'active',
      changed: true,
      revision: 3,
      accountRevision: 4,
    });
    const terminalNoop = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: requestBody.requestId,
      cookie: administratorCookie,
      revision: 3,
      key: 'same-cancelled-noop',
      state: 'cancelled',
    });
    expect(terminalNoop.status).toBe(200);
    expect(await terminalNoop.json()).toMatchObject({
      state: 'cancelled',
      changed: false,
      revision: 3,
    });
    const terminalContradiction = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: requestBody.requestId,
      cookie: administratorCookie,
      revision: 3,
      key: 'cancelled-to-approved',
      state: 'approved',
      note: 'Cannot re-open.',
    });
    expect(terminalContradiction.status).toBe(409);
    expect(await terminalContradiction.json()).toMatchObject({ code: 'invalid-transition' });
    const approvalReplayAfterCancellation = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: requestBody.requestId,
      cookie: administratorCookie,
      revision: 1,
      key: 'approve-deletion',
      state: 'approved',
      note: 'Approval reviewed by the account team.',
    });
    expect(approvalReplayAfterCancellation.status).toBe(200);
    expect(await approvalReplayAfterCancellation.json()).toMatchObject({
      state: 'approved',
      changed: true,
      revision: 2,
    });

    const latestDetail = await request(`/v1/admin/users/${reader.id}`, 'GET', {
      cookie: administratorCookie,
    });
    expect(await latestDetail.json()).toMatchObject({
      access: { state: 'active', effectiveState: 'active' },
      deletionState: null,
    });
  });

  it('restores a disabled access snapshot exactly when a request is rejected', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('disabled-snapshot-reader@example.com');
    await workerEnv.DB.prepare(
      `INSERT INTO reader_access_state (user_id, state, revision, updated_at)
       VALUES (?, 'disabled', 2, ?)`,
    )
      .bind(reader.id, Date.now())
      .run();
    const created = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 2,
      key: 'disabled-snapshot-create',
    });
    const createdText = await created.text();
    const requestBody = JSON.parse(createdText) as { requestId: string };
    expect(created.status).toBe(201);
    expect(JSON.parse(createdText)).toMatchObject({ previousAccessState: 'disabled' });
    await expect(
      workerEnv.DB.prepare(
        `UPDATE reader_deletion_request SET previous_access_state = 'active' WHERE id = ?`,
      )
        .bind(requestBody.requestId)
        .run(),
    ).rejects.toThrow();
    const rejected = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: requestBody.requestId,
      cookie: administratorCookie,
      revision: 1,
      key: 'disabled-snapshot-reject',
      state: 'rejected',
      note: 'Request rejected after review.',
    });
    expect(rejected.status).toBe(200);
    expect(await rejected.json()).toMatchObject({
      state: 'rejected',
      previousAccessState: 'disabled',
      changed: true,
    });
    expect(
      await workerEnv.DB.prepare('SELECT state FROM reader_access_state WHERE user_id = ?')
        .bind(reader.id)
        .first<{ state: string }>(),
    ).toEqual({ state: 'disabled' });
    const detail = await request(`/v1/admin/users/${reader.id}`, 'GET', {
      cookie: administratorCookie,
    });
    expect(await detail.json()).toMatchObject({
      access: { state: 'disabled', effectiveState: 'disabled' },
      deletionState: null,
    });
  });

  it('replays creation and transitions, rejects idempotency-key reuse and excludes notes from projections', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('deletion-idempotency-reader@example.com');
    const requestNote = 'Private request context that must never enter the ledger.';
    const logSpy = vi.spyOn(console, 'log');
    const created = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'deletion-create-idempotency',
      note: requestNote,
    });
    expect(logSpy.mock.calls.flat().join(' ')).not.toContain(requestNote);
    logSpy.mockRestore();
    const createdBody = (await created.json()) as { requestId: string };
    const replay = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'deletion-create-idempotency',
      note: requestNote,
    });
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(createdBody);
    const reused = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'deletion-create-idempotency',
      note: 'Different private context.',
    });
    expect(reused.status).toBe(409);
    expect(reused.headers.get('cache-control')).toBe('private, no-store');
    expect(await reused.json()).toMatchObject({ code: 'idempotency-key-reused' });

    const blockedEmailChange = await request(`/v1/admin/users/${reader.id}/email-changes`, 'POST', {
      cookie: administratorCookie,
      headers: { 'if-match': '"2"', 'idempotency-key': 'deletion-blocks-email-change' },
      body: { email: 'deletion-blocked-email@example.com' },
    });
    expect(blockedEmailChange.status).toBe(409);
    expect(await blockedEmailChange.json()).toMatchObject({ code: 'active-deletion-request' });

    const decisionNote = 'Confidential decision note.';
    const decisionLog = vi.spyOn(console, 'log');
    const rejected = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: createdBody.requestId,
      cookie: administratorCookie,
      revision: 1,
      key: 'deletion-transition-idempotency',
      state: 'rejected',
      note: decisionNote,
    });
    expect(decisionLog.mock.calls.flat().join(' ')).not.toContain(decisionNote);
    decisionLog.mockRestore();
    expect(rejected.status).toBe(200);
    const rejectedBody = await rejected.json();
    expect(JSON.stringify(rejectedBody)).not.toContain(decisionNote);
    const transitionReplay = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: createdBody.requestId,
      cookie: administratorCookie,
      revision: 1,
      key: 'deletion-transition-idempotency',
      state: 'rejected',
      note: decisionNote,
    });
    expect(transitionReplay.status).toBe(200);
    expect(await transitionReplay.json()).toEqual(rejectedBody);
    const createReplayAfterTerminalTransition = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'deletion-create-idempotency',
      note: requestNote,
    });
    expect(createReplayAfterTerminalTransition.status).toBe(201);
    expect(await createReplayAfterTerminalTransition.json()).toEqual(createdBody);
    const transitionKeyReuse = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: createdBody.requestId,
      cookie: administratorCookie,
      revision: 1,
      key: 'deletion-transition-idempotency',
      state: 'rejected',
      note: 'Changed decision note.',
    });
    expect(transitionKeyReuse.status).toBe(409);
    expect(await transitionKeyReuse.json()).toMatchObject({ code: 'idempotency-key-reused' });

    const activity = await request(`/v1/admin/users/${reader.id}/activity`, 'GET', {
      cookie: administratorCookie,
    });
    expect(activity.status).toBe(200);
    const activityBody = await activity.text();
    const activityValue = JSON.parse(activityBody) as { items: { type: string }[] };
    expect(activityValue.items.map((item) => item.type)).toEqual(
      expect.arrayContaining(['deletion-requested', 'deletion-rejected']),
    );
    expect(activityBody).not.toContain(requestNote);
    expect(activityBody).not.toContain(decisionNote);
    const audit = await request('/v1/admin/audit-events', 'GET', { cookie: administratorCookie });
    expect(audit.status).toBe(200);
    const auditBody = await audit.text();
    const auditValue = JSON.parse(auditBody) as {
      items: { type: string; result: string }[];
    };
    expect(auditValue.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'deletion-requested', result: 'success' }),
        expect.objectContaining({ type: 'deletion-rejected', result: 'success' }),
      ]),
    );
    expect(auditBody).not.toContain(requestNote);
    expect(auditBody).not.toContain(decisionNote);
    const notes = await workerEnv.DB.prepare(
      `SELECT metadata FROM identity_event WHERE subject_id = ?`,
    )
      .bind(reader.id)
      .all<{ metadata: string | null }>();
    expect(JSON.stringify(notes.results)).not.toContain(requestNote);
    expect(JSON.stringify(notes.results)).not.toContain(decisionNote);
  });

  it('replays committed deletion commands before looking up a Reader that no longer exists', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('deletion-replay-after-delete@example.com');
    const createInput = {
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'deletion-create-before-reader-delete',
    } as const;
    const created = await createDeletionRequest(createInput);
    const creationResult = await created.json();
    const requestId = (creationResult as { requestId: string }).requestId;
    const transitionInput = {
      readerId: reader.id,
      requestId,
      cookie: administratorCookie,
      revision: 1,
      key: 'deletion-cancel-before-reader-delete',
      state: 'cancelled',
    } as const;
    const transitioned = await transitionDeletionRequest(transitionInput);
    const transitionResult = await transitioned.json();
    expect(transitioned.status).toBe(200);
    await workerEnv.DB.prepare('DELETE FROM user WHERE id = ?').bind(reader.id).run();

    const createReplay = await createDeletionRequest(createInput);
    expect(createReplay.status).toBe(201);
    expect(await createReplay.json()).toEqual(creationResult);
    const transitionReplay = await transitionDeletionRequest(transitionInput);
    expect(transitionReplay.status).toBe(200);
    expect(await transitionReplay.json()).toEqual(transitionResult);
  });

  it('blocks force verification, verification resend, recovery, and all email-change commands while deletion is active', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('deletion-blocks-email-reader@example.com');
    const emailChange = await request(`/v1/admin/users/${reader.id}/email-changes`, 'POST', {
      cookie: administratorCookie,
      headers: { 'if-match': '"1"', 'idempotency-key': 'prepare-email-workflow' },
      body: { email: 'deletion-blocked-target@example.com' },
    });
    expect(emailChange.status).toBe(201);
    const emailChangeBody = (await emailChange.json()) as { workflowId: string };
    const deletion = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 2,
      key: 'deletion-block-email-workflow',
    });
    expect(deletion.status).toBe(201);
    const messagesBefore = mailer.sent.length;
    const emailChangePath = `/v1/admin/users/${reader.id}/email-changes/${emailChangeBody.workflowId}`;
    const blockedResponses = await Promise.all([
      request(`/v1/admin/users/${reader.id}/email-verification`, 'PUT', {
        cookie: administratorCookie,
        headers: { 'if-match': '"3"' },
      }),
      request(`/v1/admin/users/${reader.id}/email-verification/messages`, 'POST', {
        cookie: administratorCookie,
        headers: { 'idempotency-key': 'blocked-verification-message' },
        body: {},
      }),
      request(`/v1/admin/users/${reader.id}/password-recovery/messages`, 'POST', {
        cookie: administratorCookie,
        headers: { 'idempotency-key': 'blocked-recovery-message' },
        body: {},
      }),
      request(`/v1/admin/users/${reader.id}/email-changes`, 'POST', {
        cookie: administratorCookie,
        headers: { 'if-match': '"3"', 'idempotency-key': 'blocked-email-create' },
        body: { email: 'another-deletion-blocked@example.com' },
      }),
      request(`${emailChangePath}/messages`, 'POST', {
        cookie: administratorCookie,
        headers: { 'idempotency-key': 'blocked-email-resend' },
        body: {},
      }),
      request(emailChangePath, 'DELETE', {
        cookie: administratorCookie,
        headers: { 'if-match': '"1"', 'idempotency-key': 'blocked-email-cancel' },
      }),
    ]);
    for (const response of blockedResponses) {
      expect(response.status).toBe(409);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toMatchObject({ code: 'active-deletion-request' });
    }
    expect(mailer.sent).toHaveLength(messagesBefore);
  });

  it('rechecks active deletion transactionally against force-verification, resend and email-change races', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const forceReaderId = await registerUnverifiedReader('deletion-force-race@example.com');
    const forceRace = raceDeletionIntoNextBatch(forceReaderId);
    const forced = await request(
      `/v1/admin/users/${forceReaderId}/email-verification`,
      'PUT',
      { cookie: administratorCookie, headers: { 'if-match': '"1"' } },
      forceRace.db,
    );
    expect(forceRace.injected()).toBe(true);
    expect(forced.status).toBe(409);
    expect(await forced.json()).toMatchObject({ code: 'active-deletion-request' });
    expect(
      await workerEnv.DB.prepare('SELECT email_verified FROM user WHERE id = ?')
        .bind(forceReaderId)
        .first<{ email_verified: number }>(),
    ).toEqual({ email_verified: 0 });

    const messageReaderId = await registerUnverifiedReader('deletion-message-race@example.com');
    const messagesBefore = mailer.sent.length;
    const messageRace = raceDeletionIntoNextBatch(messageReaderId);
    const message = await request(
      `/v1/admin/users/${messageReaderId}/email-verification/messages`,
      'POST',
      {
        cookie: administratorCookie,
        headers: { 'idempotency-key': 'deletion-message-race' },
        body: {},
      },
      messageRace.db,
    );
    expect(messageRace.injected()).toBe(true);
    expect(message.status).toBe(409);
    expect(await message.json()).toMatchObject({ code: 'active-deletion-request' });
    expect(mailer.sent).toHaveLength(messagesBefore);
    expect(
      await workerEnv.DB.prepare(
        `SELECT count(*) AS count FROM reader_message_workflow WHERE user_id = ?`,
      )
        .bind(messageReaderId)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });

    const emailReader = await registerReader('deletion-email-change-race@example.com');
    const emailMessagesBefore = mailer.sent.length;
    const emailRace = raceDeletionIntoNextBatch(emailReader.id);
    const emailChange = await request(
      `/v1/admin/users/${emailReader.id}/email-changes`,
      'POST',
      {
        cookie: administratorCookie,
        headers: { 'if-match': '"1"', 'idempotency-key': 'deletion-email-change-race' },
        body: { email: 'deletion-email-race-target@example.com' },
      },
      emailRace.db,
    );
    expect(emailRace.injected()).toBe(true);
    expect(emailChange.status).toBe(409);
    expect(await emailChange.json()).toMatchObject({ code: 'active-deletion-request' });
    expect(mailer.sent).toHaveLength(emailMessagesBefore);
    expect(
      await workerEnv.DB.prepare(
        `SELECT count(*) AS count FROM reader_email_change_workflow WHERE user_id = ?`,
      )
        .bind(emailReader.id)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
  });

  it('authorizes before approving/rejecting note validation and audits note failures', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('deletion-note-order-reader@example.com');
    const created = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'deletion-note-order-create',
    });
    const requestBody = (await created.json()) as { requestId: string };
    const transitionPath = `/v1/admin/users/${reader.id}/deletion-requests/${requestBody.requestId}/status`;
    const anonymous = await request(
      '/v1/admin/users/missing/deletion-requests/missing/status',
      'PUT',
      {
        headers: { 'if-match': '"1"', 'idempotency-key': 'anonymous-missing-note' },
        body: { state: 'approved' },
      },
    );
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ code: 'unauthenticated' });
    const readerActorIdentity = await registerReader('deletion-actor@example.com');
    const readerActor = await request(transitionPath, 'PUT', {
      cookie: readerActorIdentity.cookie,
      headers: { 'if-match': '"1"', 'idempotency-key': 'reader-missing-note' },
      body: { state: 'approved' },
    });
    expect(readerActor.status).toBe(403);
    expect(await readerActor.json()).toMatchObject({ code: 'forbidden' });
    const anonymousInvalidNote = await request(
      '/v1/admin/users/missing/deletion-requests/missing/status',
      'PUT',
      {
        headers: { 'if-match': '"1"', 'idempotency-key': 'anonymous-invalid-note' },
        body: { state: 'approved', note: 12_345 },
      },
    );
    expect(anonymousInvalidNote.status).toBe(401);

    for (const [key, note] of [
      ['missing-approved-note', undefined],
      ['blank-rejected-note', '  '],
      ['oversized-rejected-note', 'x'.repeat(2_001)],
      ['non-string-rejected-note', 12_345],
    ] as const) {
      const response = await request(transitionPath, 'PUT', {
        cookie: administratorCookie,
        headers: { 'if-match': '"1"', 'idempotency-key': key },
        body: {
          state: key === 'missing-approved-note' ? 'approved' : 'rejected',
          ...(note === undefined ? {} : { note }),
        },
      });
      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toMatchObject({ code: 'bad-request' });
    }
    const noteFailures = await workerEnv.DB.prepare(
      `SELECT result, problem_code, metadata FROM identity_event
       WHERE type = 'deletion-request-attempt' AND result = 'failure'
         AND problem_code = 'bad-request' ORDER BY occurred_at`,
    ).all<{ result: string; problem_code: string | null; metadata: string | null }>();
    expect(noteFailures.results.slice(-4)).toEqual([
      { result: 'failure', problem_code: 'bad-request', metadata: null },
      { result: 'failure', problem_code: 'bad-request', metadata: null },
      { result: 'failure', problem_code: 'bad-request', metadata: null },
      { result: 'failure', problem_code: 'bad-request', metadata: null },
    ]);

    await workerEnv.DB.prepare(
      `CREATE TRIGGER reject_deletion_note_audit BEFORE INSERT ON identity_event
         WHEN NEW.type = 'deletion-request-attempt' AND NEW.result = 'failure'
           AND NEW.problem_code = 'bad-request'
         BEGIN SELECT RAISE(FAIL, 'audit unavailable'); END`,
    ).run();
    try {
      const unauditable = await request(transitionPath, 'PUT', {
        cookie: administratorCookie,
        headers: { 'if-match': '"1"', 'idempotency-key': 'unauditable-note-failure' },
        body: { state: 'approved' },
      });
      expect(unauditable.status).toBe(500);
      expect(await unauditable.json()).toMatchObject({ code: 'internal-error' });
    } finally {
      await workerEnv.DB.prepare('DROP TRIGGER reject_deletion_note_audit').run();
    }
    const administratorId = await workerEnv.DB.prepare('SELECT id FROM admin_user LIMIT 1').first<{
      id: string;
    }>();
    if (administratorId === null) throw new Error('Expected a bootstrapped Administrator.');
    await workerEnv.DB.prepare(
      `INSERT INTO administrator_access_state (user_id, state, revision, updated_at)
       VALUES (?, 'disabled', 2, ?)
       ON CONFLICT(user_id) DO UPDATE SET state = 'disabled', revision = 2, updated_at = excluded.updated_at`,
    )
      .bind(administratorId.id, Date.now())
      .run();
    const disabledActor = await request(transitionPath, 'PUT', {
      cookie: administratorCookie,
      headers: { 'if-match': '"1"', 'idempotency-key': 'disabled-missing-note' },
      body: { state: 'approved' },
    });
    expect(disabledActor.status).toBe(403);
    expect(await disabledActor.json()).toMatchObject({ code: 'administrator-disabled' });
  });

  it('serializes concurrent creates and authorizes the Administrator before Reader lookup', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('deletion-race-reader@example.com');
    const missingAccountPrecondition = await request(
      `/v1/admin/users/${reader.id}/deletion-requests`,
      'POST',
      {
        cookie: administratorCookie,
        headers: { 'idempotency-key': 'deletion-missing-account-etag' },
        body: {},
      },
    );
    expect(missingAccountPrecondition.status).toBe(428);
    expect(await missingAccountPrecondition.json()).toMatchObject({
      code: 'precondition-required',
    });
    const missingIdempotency = await request(
      `/v1/admin/users/${reader.id}/deletion-requests`,
      'POST',
      { cookie: administratorCookie, headers: { 'if-match': '"1"' }, body: {} },
    );
    expect(missingIdempotency.status).toBe(428);
    expect(await missingIdempotency.json()).toMatchObject({ code: 'precondition-required' });
    const staleAccountPrecondition = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 9,
      key: 'deletion-stale-account-etag',
    });
    expect(staleAccountPrecondition.status).toBe(412);
    expect(await staleAccountPrecondition.json()).toMatchObject({ code: 'stale-revision' });
    const races = await Promise.all([
      createDeletionRequest({
        readerId: reader.id,
        cookie: administratorCookie,
        accountRevision: 1,
        key: 'deletion-race-one',
      }),
      createDeletionRequest({
        readerId: reader.id,
        cookie: administratorCookie,
        accountRevision: 1,
        key: 'deletion-race-two',
      }),
    ]);
    expect(races.map((response) => response.status).sort()).toEqual([201, 412]);
    expect(
      await workerEnv.DB.prepare(
        `SELECT count(*) AS count FROM reader_deletion_request
         WHERE user_id = ? AND state IN ('pending_review', 'approved')`,
      )
        .bind(reader.id)
        .first<{ count: number }>(),
    ).toEqual({ count: 1 });
    const activeConflict = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 2,
      key: 'deletion-second-request',
    });
    expect(activeConflict.status).toBe(409);
    expect(await activeConflict.json()).toMatchObject({ code: 'active-deletion-request' });

    const missingReaderPath = '/v1/admin/users/missing-reader/deletion-requests';
    const anonymous = await request(missingReaderPath, 'POST', {
      headers: { 'if-match': '"1"', 'idempotency-key': 'anonymous-deletion' },
      body: {},
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('cache-control')).toBe('private, no-store');
    expect(await anonymous.json()).toMatchObject({ code: 'unauthenticated' });
    const readerActorIdentity = await registerReader('deletion-race-actor@example.com');
    const readerActor = await request(missingReaderPath, 'POST', {
      cookie: readerActorIdentity.cookie,
      headers: { 'if-match': '"1"', 'idempotency-key': 'reader-deletion' },
      body: {},
    });
    expect(readerActor.status).toBe(403);
    expect(await readerActor.json()).toMatchObject({ code: 'forbidden' });

    const administratorId = await workerEnv.DB.prepare('SELECT id FROM admin_user LIMIT 1').first<{
      id: string;
    }>();
    if (administratorId === null) throw new Error('Expected a bootstrapped Administrator.');
    await workerEnv.DB.prepare(
      `INSERT INTO administrator_access_state (user_id, state, revision, updated_at)
       VALUES (?, 'disabled', 2, ?)
       ON CONFLICT(user_id) DO UPDATE SET state = 'disabled', revision = 2, updated_at = excluded.updated_at`,
    )
      .bind(administratorId.id, Date.now())
      .run();
    const disabledActor = await request(missingReaderPath, 'POST', {
      cookie: administratorCookie,
      headers: { 'if-match': '"1"', 'idempotency-key': 'disabled-deletion' },
      body: {},
    });
    expect(disabledActor.status).toBe(403);
    expect(await disabledActor.json()).toMatchObject({ code: 'administrator-disabled' });
  });

  it('requires If-Match and rejects stale and concurrent transition revisions', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('deletion-cas-reader@example.com');
    const created = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'deletion-cas-create',
    });
    const requestBody = (await created.json()) as { requestId: string };
    const missing = await request(
      `/v1/admin/users/${reader.id}/deletion-requests/${requestBody.requestId}/status`,
      'PUT',
      {
        cookie: administratorCookie,
        headers: { 'idempotency-key': 'deletion-missing-etag' },
        body: { state: 'cancelled' },
      },
    );
    expect(missing.status).toBe(428);
    expect(await missing.json()).toMatchObject({ code: 'precondition-required' });
    const stale = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: requestBody.requestId,
      cookie: administratorCookie,
      revision: 8,
      key: 'deletion-stale-etag',
      state: 'cancelled',
    });
    expect(stale.status).toBe(412);
    expect(await stale.json()).toMatchObject({ code: 'stale-revision' });
    const race = await Promise.all([
      transitionDeletionRequest({
        readerId: reader.id,
        requestId: requestBody.requestId,
        cookie: administratorCookie,
        revision: 1,
        key: 'deletion-race-approve',
        state: 'approved',
        note: 'Approve race winner.',
      }),
      transitionDeletionRequest({
        readerId: reader.id,
        requestId: requestBody.requestId,
        cookie: administratorCookie,
        revision: 1,
        key: 'deletion-race-cancel',
        state: 'cancelled',
      }),
    ]);
    expect(race.map((response) => response.status).sort()).toEqual([200, 412]);
  });

  it('disables and rehabilitates Reader access with account ETags, revocation and no session restoration', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('reader-access-transition@example.com');
    const path = `/v1/admin/users/${reader.id}/access`;
    const missingEtag = await request(path, 'PUT', {
      cookie: administratorCookie,
      body: { state: 'disabled' },
    });
    expect(missingEtag.status).toBe(428);
    expect(await missingEtag.json()).toMatchObject({ code: 'precondition-required' });
    const staleEtag = await request(path, 'PUT', {
      cookie: administratorCookie,
      headers: { 'if-match': '"9"' },
      body: { state: 'disabled' },
    });
    expect(staleEtag.status).toBe(412);
    expect(await staleEtag.json()).toMatchObject({ code: 'stale-revision' });
    const disabled = await request(path, 'PUT', {
      cookie: administratorCookie,
      headers: { 'if-match': '"1"' },
      body: { state: 'disabled' },
    });
    expect(disabled.status).toBe(200);
    expect(disabled.headers.get('cache-control')).toBe('private, no-store');
    expect(await disabled.json()).toEqual({ state: 'disabled', changed: true, revision: 2 });
    expect(disabled.headers.get('etag')).toBe('"2"');
    const disabledEvent = await workerEnv.DB.prepare(
      `SELECT metadata FROM identity_event WHERE subject_id=? AND type='access-disabled'`,
    )
      .bind(reader.id)
      .first<{ metadata: string }>();
    expect(JSON.parse(disabledEvent?.metadata ?? '{}')).toMatchObject({
      revision: 2,
      revokedSessionCount: 1,
    });
    expect(
      await workerEnv.DB.prepare(
        `SELECT count(*) AS total FROM identity_event WHERE subject_id=? AND type IN ('session-revoked','sessions-revoked')`,
      )
        .bind(reader.id)
        .first<{ total: number }>(),
    ).toEqual({ total: 0 });
    expect((await request('/v1/me', 'GET', { cookie: reader.cookie })).status).toBe(401);

    const rehabilitated = await request(path, 'PUT', {
      cookie: administratorCookie,
      headers: { 'if-match': '"2"' },
      body: { state: 'active' },
    });
    expect(rehabilitated.status).toBe(200);
    expect(await rehabilitated.json()).toEqual({ state: 'active', changed: true, revision: 3 });
    expect((await request('/v1/me', 'GET', { cookie: reader.cookie })).status).toBe(401);
    const newReaderSession = await request('/v1/auth/reader-session/login', 'POST', {
      body: { email: 'reader-access-transition@example.com', password: 'Correct-horse-42' },
    });
    expect(newReaderSession.status).toBe(200);
    expect(
      (await request('/v1/me', 'GET', { cookie: await cookieFrom(newReaderSession) })).status,
    ).toBe(200);
    const noop = await request(path, 'PUT', {
      cookie: administratorCookie,
      headers: { 'if-match': '"3"' },
      body: { state: 'active' },
    });
    expect(noop.status).toBe(200);
    expect(await noop.json()).toEqual({ state: 'active', changed: false, revision: 3 });
    const accessEvents = await workerEnv.DB.prepare(
      `SELECT type, result, metadata FROM identity_event
       WHERE subject_id = ? AND type IN ('access-disabled', 'access-rehabilitated', 'access-attempt')`,
    )
      .bind(reader.id)
      .all<{ type: string; result: string; metadata: string | null }>();
    expect(accessEvents.results.map((event) => [event.type, event.result])).toEqual(
      expect.arrayContaining([
        ['access-disabled', 'success'],
        ['access-rehabilitated', 'success'],
        ['access-attempt', 'success'],
      ]),
    );
    expect(
      accessEvents.results.filter(
        (event) => event.type === 'access-attempt' && event.result === 'success',
      ),
    ).toHaveLength(3);
    expect(
      accessEvents.results.filter(
        (event) => event.type === 'access-attempt' && event.result === 'failure',
      ),
    ).toHaveLength(2);

    const deletion = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 3,
      key: 'access-blocked-deletion-create',
    });
    expect(deletion.status).toBe(201);
    const blockedAccessChange = await request(path, 'PUT', {
      cookie: administratorCookie,
      headers: { 'if-match': '"4"' },
      body: { state: 'disabled' },
    });
    expect(blockedAccessChange.status).toBe(409);
    expect(await blockedAccessChange.json()).toMatchObject({ code: 'active-deletion-request' });

    const raceReader = await registerReader('reader-access-deletion-race@example.com');
    const raceDatabase = raceDeletionIntoNextBatch(raceReader.id);
    const raceResponse = await request(
      `/v1/admin/users/${raceReader.id}/access`,
      'PUT',
      {
        cookie: administratorCookie,
        headers: { 'if-match': '"1"' },
        body: { state: 'disabled' },
      },
      raceDatabase.db,
    );
    expect(raceDatabase.injected()).toBe(true);
    expect(raceResponse.status).toBe(409);
    expect(await raceResponse.json()).toMatchObject({ code: 'active-deletion-request' });
    expect(
      await workerEnv.DB.prepare(
        'SELECT state, revision FROM reader_access_state WHERE user_id = ?',
      )
        .bind(raceReader.id)
        .first<{ state: string; revision: number }>(),
    ).toEqual({ state: 'active', revision: 1 });
  });

  it('fails closed and rolls back the request when its atomic audit write fails', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('deletion-audit-failure-reader@example.com');
    const sessionsBefore = await workerEnv.DB.prepare(
      'SELECT count(*) AS count FROM session WHERE user_id = ?',
    )
      .bind(reader.id)
      .first<{ count: number }>();
    await workerEnv.DB.prepare(
      `CREATE TRIGGER reject_deletion_success_audit BEFORE INSERT ON identity_event
       WHEN NEW.type = 'deletion-request-attempt' AND NEW.result = 'success'
       BEGIN SELECT RAISE(FAIL, 'audit unavailable'); END`,
    ).run();
    try {
      const response = await createDeletionRequest({
        readerId: reader.id,
        cookie: administratorCookie,
        accountRevision: 1,
        key: 'deletion-audit-failure',
      });
      expect(response.status).toBe(500);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toMatchObject({ code: 'internal-error' });
    } finally {
      await workerEnv.DB.prepare('DROP TRIGGER reject_deletion_success_audit').run();
    }
    expect(
      await workerEnv.DB.prepare(
        'SELECT count(*) AS count FROM reader_deletion_request WHERE user_id = ?',
      )
        .bind(reader.id)
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
    expect(
      await workerEnv.DB.prepare('SELECT revision FROM reader_access_state WHERE user_id = ?')
        .bind(reader.id)
        .first<{ revision: number }>(),
    ).toBeNull();
    expect(
      await workerEnv.DB.prepare('SELECT count(*) AS count FROM session WHERE user_id = ?')
        .bind(reader.id)
        .first<{ count: number }>(),
    ).toEqual(sessionsBefore);
    expect(
      await workerEnv.DB.prepare(
        `SELECT count(*) AS count FROM admin_idempotency_record WHERE key = 'deletion-audit-failure'`,
      ).first<{ count: number }>(),
    ).toEqual({ count: 0 });
  });

  it('returns 500 rather than an unaudited active-request conflict when failure audit is unavailable', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('deletion-failure-audit-reader@example.com');
    expect(
      (
        await createDeletionRequest({
          readerId: reader.id,
          cookie: administratorCookie,
          accountRevision: 1,
          key: 'deletion-failure-audit-first',
        })
      ).status,
    ).toBe(201);
    await workerEnv.DB.prepare(
      `CREATE TRIGGER reject_deletion_failure_audit BEFORE INSERT ON identity_event
       WHEN NEW.type = 'deletion-request-attempt' AND NEW.result = 'failure'
       BEGIN SELECT RAISE(FAIL, 'audit unavailable'); END`,
    ).run();
    try {
      const response = await createDeletionRequest({
        readerId: reader.id,
        cookie: administratorCookie,
        accountRevision: 2,
        key: 'deletion-failure-audit-second',
      });
      expect(response.status).toBe(500);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toMatchObject({ code: 'internal-error' });
    } finally {
      await workerEnv.DB.prepare('DROP TRIGGER reject_deletion_failure_audit').run();
    }
    expect(
      await workerEnv.DB.prepare(
        `SELECT count(*) AS count FROM reader_deletion_request
         WHERE user_id = ? AND state IN ('pending_review', 'approved')`,
      )
        .bind(reader.id)
        .first<{ count: number }>(),
    ).toEqual({ count: 1 });
  });

  it('lists current requests by state with a global pending count and no private notes', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const oldest = await registerReader('inbox-oldest@example.com');
    const newest = await registerReader('inbox-newest@example.com');
    const approvedReader = await registerReader('inbox-approved@example.com');
    const oldestCreated = await createDeletionRequest({
      readerId: oldest.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'inbox-oldest-request',
      note: 'private request note',
    });
    const newestCreated = await createDeletionRequest({
      readerId: newest.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'inbox-newest-request',
    });
    const approvedCreated = await createDeletionRequest({
      readerId: approvedReader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'inbox-approved-request',
    });
    const oldestRequest = (await oldestCreated.json()) as { requestId: string };
    const newestRequest = (await newestCreated.json()) as { requestId: string };
    const approvedRequest = (await approvedCreated.json()) as { requestId: string };
    await workerEnv.DB.batch([
      workerEnv.DB.prepare(
        'UPDATE reader_deletion_request SET created_at = 1000 WHERE id = ?',
      ).bind(oldestRequest.requestId),
      workerEnv.DB.prepare(
        'UPDATE reader_deletion_request SET created_at = 3000 WHERE id = ?',
      ).bind(newestRequest.requestId),
      workerEnv.DB.prepare(
        'UPDATE reader_deletion_request SET created_at = 2000 WHERE id = ?',
      ).bind(approvedRequest.requestId),
    ]);
    await transitionDeletionRequest({
      readerId: approvedReader.id,
      requestId: approvedRequest.requestId,
      cookie: administratorCookie,
      revision: 1,
      key: 'inbox-approve-request',
      state: 'approved',
      note: 'private decision note',
    });

    const anonymous = await request('/v1/admin/deletion-requests', 'GET');
    expect(anonymous.status).toBe(401);
    const pending = await request(
      '/v1/admin/deletion-requests?state=pending_review&limit=1',
      'GET',
      {
        cookie: administratorCookie,
      },
    );
    expect(pending.status).toBe(200);
    expect(pending.headers.get('cache-control')).toBe('private, no-store');
    expect(await pending.json()).toMatchObject({
      total: 2,
      pendingCount: 2,
      limit: 1,
      offset: 0,
      items: [{ userId: oldest.id, email: 'inbox-oldest@example.com', state: 'pending_review' }],
    });
    const nextPending = await request('/v1/admin/deletion-requests?limit=1&offset=1', 'GET', {
      cookie: administratorCookie,
    });
    const nextPendingBody = (await nextPending.json()) as {
      items: { userId: string; email: string }[];
    };
    expect(nextPendingBody.items[0]).toMatchObject({
      userId: newest.id,
      email: 'inbox-newest@example.com',
    });
    const approved = await request('/v1/admin/deletion-requests?state=approved', 'GET', {
      cookie: administratorCookie,
    });
    const approvedBody = await approved.text();
    expect(JSON.parse(approvedBody)).toMatchObject({
      total: 1,
      pendingCount: 2,
      items: [{ userId: approvedReader.id, state: 'approved' }],
    });
    expect(approvedBody).not.toContain('private request note');
    expect(approvedBody).not.toContain('private decision note');
  });

  it('erases a pending Reader atomically, redacts identifiers and preserves unrelated Readers', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('erasure-reader@example.com');
    const unrelated = await registerReader('erasure-unrelated@example.com');
    const googleSubject = 'synthetic-gis-subject-for-erasure';
    const linkedAt = Math.floor(Date.now() / 1_000);
    await workerEnv.DB.prepare(
      `INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
       VALUES (?, ?, 'google', ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), googleSubject, reader.id, linkedAt, linkedAt)
      .run();
    const created = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'erasure-create-pending',
    });
    const deletion = (await created.json()) as { requestId: string; revision: number };
    expect(
      await workerEnv.DB.prepare('SELECT image FROM user WHERE id = ?').bind(reader.id).first(),
    ).toEqual({ image: null });
    expect(
      await workerEnv.DB.prepare('SELECT state FROM reader_access_state WHERE user_id = ?')
        .bind(reader.id)
        .first(),
    ).toEqual({ state: 'active' });
    expect((await workerEnv.DB.prepare('SELECT object_key FROM user_photo').all()).results).toEqual(
      [],
    );
    expect(
      (await workerEnv.DB.prepare('SELECT object_key FROM user_photo_cleanup').all()).results,
    ).toEqual([]);
    expect((await workerEnv.FILES.list({ prefix: 'account-photos/' })).objects).toEqual([]);
    const requestCorrelation = crypto.randomUUID();
    await workerEnv.DB.prepare(
      `INSERT INTO identity_event
       (id, version, type, occurred_at, actor_realm, actor_id, subject_realm, subject_id,
        result, request_id, problem_code, metadata)
       VALUES (?, 1, 'test-reader-event', ?, 'administrator', ?, 'reader', ?, 'success', ?, NULL, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        Date.now(),
        'test-admin',
        reader.id,
        requestCorrelation,
        JSON.stringify({ email: 'erasure-reader@example.com', readerId: reader.id }),
      )
      .run();
    const unrelatedEventId = crypto.randomUUID();
    await workerEnv.DB.prepare(
      `INSERT INTO identity_event
       (id, version, type, occurred_at, actor_realm, actor_id, subject_realm, subject_id,
        result, request_id, problem_code, metadata)
       VALUES (?, 1, 'unrelated-reader-event', ?, 'reader', ?, 'reader', ?, 'success', ?, NULL, ?)`,
    )
      .bind(
        unrelatedEventId,
        Date.now(),
        unrelated.id,
        unrelated.id,
        crypto.randomUUID(),
        JSON.stringify({ email: 'erasure-unrelated@example.com' }),
      )
      .run();

    const erased = await eraseDeletionRequest({
      readerId: reader.id,
      requestId: deletion.requestId,
      cookie: administratorCookie,
      revision: deletion.revision,
      key: 'erasure-pending-confirmation',
      note: 'approved and erased',
    });
    if (erased.status !== 200) throw new Error(await erased.text());
    expect(erased.status).toBe(200);
    const receipt = (await erased.json()) as Record<string, unknown>;
    expect(receipt).toMatchObject({ result: 'completed' });
    expect(Object.keys(receipt).sort()).toEqual(['completedAt', 'operationId', 'result']);
    expect(JSON.stringify(receipt)).not.toContain(reader.id);
    expect(JSON.stringify(receipt)).not.toContain(deletion.requestId);
    expect(JSON.stringify(receipt)).not.toContain('erasure-reader@example.com');
    expect(
      await workerEnv.DB.prepare('SELECT id FROM user WHERE id = ?').bind(reader.id).first(),
    ).toBeNull();
    expect(
      await workerEnv.DB.prepare('SELECT id FROM account WHERE account_id = ?')
        .bind(googleSubject)
        .first(),
    ).toBeNull();
    const redacted = await workerEnv.DB.prepare(
      `SELECT actor_realm, actor_id, subject_realm, subject_id, request_id, metadata
       FROM identity_event WHERE type = 'test-reader-event'`,
    ).first<{
      actor_realm: string;
      actor_id: string;
      subject_realm: string | null;
      subject_id: string | null;
      request_id: string;
      metadata: string | null;
    }>();
    expect(redacted).toMatchObject({
      actor_realm: 'administrator',
      actor_id: 'test-admin',
      subject_realm: 'redacted',
      subject_id: '[redacted]',
      request_id: '[redacted]',
      metadata: null,
    });
    const auditReferenceRows = await workerEnv.DB.prepare(
      `SELECT reference.event_id, reference.reader_id, event.type
       FROM reader_erasure_audit_reference AS reference
       JOIN identity_event AS event ON event.id = reference.event_id
       WHERE reference.reader_id = ?`,
    )
      .bind(reader.id)
      .all<{ event_id: string; reader_id: string; type: string }>();
    expect(auditReferenceRows.results.map(({ reader_id }) => reader_id)).toEqual(
      auditReferenceRows.results.map(() => reader.id),
    );
    expect(auditReferenceRows.results.map(({ type }) => type)).toContain(
      'reader-erasure-completed',
    );
    expect(JSON.stringify(auditReferenceRows.results)).not.toContain('erasure-reader@example.com');
    expect(JSON.stringify(auditReferenceRows.results)).not.toContain(googleSubject);
    const deletedReaderAudit = await request(
      `/v1/admin/audit-events?readerId=${encodeURIComponent(reader.id)}`,
      'GET',
      { cookie: administratorCookie },
    );
    expect(deletedReaderAudit.status).toBe(200);
    const deletedAuditItems = (await deletedReaderAudit.json()) as {
      items: { type: string; deletedReaderId: string | null; requestId: string | null }[];
    };
    expect(deletedAuditItems.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'reader-erasure-completed',
          deletedReaderId: reader.id,
          requestId: null,
        }),
        expect.objectContaining({
          type: 'deletion-requested',
          deletedReaderId: reader.id,
          requestId: null,
        }),
      ]),
    );
    expect(JSON.stringify(deletedAuditItems)).not.toContain('erasure-reader@example.com');
    expect(JSON.stringify(deletedAuditItems)).not.toContain(googleSubject);
    expect(JSON.stringify(deletedAuditItems)).not.toContain('approved and erased');
    const unrelatedEvent = await workerEnv.DB.prepare(
      'SELECT actor_id, subject_id, metadata FROM identity_event WHERE id = ?',
    )
      .bind(unrelatedEventId)
      .first<{ actor_id: string; subject_id: string; metadata: string }>();
    expect(unrelatedEvent).toEqual({
      actor_id: unrelated.id,
      subject_id: unrelated.id,
      metadata: JSON.stringify({ email: 'erasure-unrelated@example.com' }),
    });
    const replacement = await registerReader('erasure-reader@example.com');
    expect(replacement.id).not.toBe(reader.id);
    const replacementAudit = await request(
      `/v1/admin/audit-events?readerId=${encodeURIComponent(replacement.id)}`,
      'GET',
      { cookie: administratorCookie },
    );
    expect(replacementAudit.status).toBe(200);
    expect(await replacementAudit.json()).toEqual({ items: [], nextCursor: null });
    const replacementMe = await request('/v1/me', 'GET', { cookie: replacement.cookie });
    expect(replacementMe.status).toBe(200);
    expect(await replacementMe.json()).toMatchObject({
      id: replacement.id,
      email: 'erasure-reader@example.com',
    });
    await workerEnv.DB.prepare(
      `INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
       VALUES (?, ?, 'google', ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), googleSubject, replacement.id, linkedAt, linkedAt)
      .run();
    expect(
      await workerEnv.DB.prepare('SELECT user_id FROM account WHERE account_id = ?')
        .bind(googleSubject)
        .first<{ user_id: string }>(),
    ).toEqual({ user_id: replacement.id });
    const replay = await eraseDeletionRequest({
      readerId: reader.id,
      requestId: deletion.requestId,
      cookie: administratorCookie,
      revision: deletion.revision,
      key: 'erasure-pending-confirmation',
      note: 'approved and erased',
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(receipt);
  });

  it('blocks production and unknown R2 objects without changing Reader or request state', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('erasure-blocked@example.com');
    const created = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'erasure-blocked-create',
    });
    const deletion = (await created.json()) as { requestId: string; revision: number };
    const administrator = await workerEnv.DB.prepare('SELECT id FROM admin_user WHERE email = ?')
      .bind('deletion-admin@example.com')
      .first<{ id: string }>();
    if (administrator === null) throw new Error('Expected the test Administrator.');
    const production = await eraseReader({
      db: workerEnv.DB,
      files: workerEnv.FILES,
      environment: 'production',
      runtime: createIdentityRuntime({
        env: testEnv(),
        requestUrl: 'https://service.fixture.test',
      }),
      administratorId: administrator.id,
      readerId: reader.id,
      requestId: deletion.requestId,
      headers: new Headers({ cookie: administratorCookie }),
      ifMatch: `"${String(deletion.revision)}"`,
      idempotencyKey: 'erasure-production-blocked',
      note: 'approval note',
    });
    expect(production).toEqual({ kind: 'production-operation-disabled' });

    const incompleteFiles = new Proxy(workerEnv.FILES, {
      get(bucket, property): unknown {
        if (property === 'list') {
          return () => Promise.reject(new Error('injected incomplete R2 listing'));
        }
        const value: unknown = Reflect.get(bucket, property, bucket);
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(bucket)
          : value;
      },
    });
    const incomplete = await eraseDeletionRequest({
      readerId: reader.id,
      requestId: deletion.requestId,
      cookie: administratorCookie,
      revision: deletion.revision,
      key: 'erasure-incomplete-list-blocked',
      note: 'approval note',
      files: incompleteFiles,
    });
    expect(incomplete.status).toBe(409);
    expect(await incomplete.json()).toMatchObject({ code: 'reader-erasure-blocked' });

    const orphanKey = `account-photos/${crypto.randomUUID()}`;
    await workerEnv.FILES.put(orphanKey, new Uint8Array([1, 2, 3]));
    const blocked = await eraseDeletionRequest({
      readerId: reader.id,
      requestId: deletion.requestId,
      cookie: administratorCookie,
      revision: deletion.revision,
      key: 'erasure-orphan-blocked',
      note: 'approval note',
    });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ code: 'reader-erasure-blocked' });
    expect(
      await workerEnv.DB.prepare('SELECT id FROM user WHERE id = ?').bind(reader.id).first(),
    ).not.toBeNull();
    expect(
      await workerEnv.DB.prepare('SELECT state, revision FROM reader_deletion_request WHERE id = ?')
        .bind(deletion.requestId)
        .first(),
    ).toEqual({ state: 'pending_review', revision: deletion.revision });
    await workerEnv.FILES.delete(orphanKey);
    const retried = await eraseDeletionRequest({
      readerId: reader.id,
      requestId: deletion.requestId,
      cookie: administratorCookie,
      revision: deletion.revision,
      key: 'erasure-orphan-blocked',
      note: 'approval note',
    });
    expect(retried.status).toBe(200);
  });

  it('erases over HTTP in compiled sandbox without FILES only after D1 photo inventory is empty', async () => {
    vi.stubGlobal(COMPILED_CONFIG_DEFINE_NAME, {
      ...LOCAL_PROFILE,
      ENVIRONMENT: 'sandbox',
    });
    try {
      const administratorEmail = 'deletion-admin@example.com';
      const administrator = await seedAndLoginFixtureAdministrator({
        db: workerEnv.DB,
        name: 'Deletion Admin',
        email: administratorEmail,
        password: 'Correct-horse-41',
        login: async () =>
          app.request(
            'https://service.fixture.test/v1/admin/auth/login',
            {
              method: 'POST',
              headers: {
                origin: 'https://service.fixture.test',
                'content-type': 'application/json',
              },
              body: JSON.stringify({ email: administratorEmail, password: 'Correct-horse-41' }),
            },
            testEnv(),
          ),
      });
      const administratorCookie = administrator.cookie;
      const readerId = await registerUnverifiedReader('erasure-sandbox-no-files@example.com');
      const created = await app.request(
        `https://service.fixture.test/v1/admin/users/${readerId}/deletion-requests`,
        {
          method: 'POST',
          headers: {
            cookie: administratorCookie,
            origin: 'https://service.fixture.test',
            'content-type': 'application/json',
            'if-match': '"1"',
            'idempotency-key': 'erasure-sandbox-no-files-create',
          },
          body: '{}',
        },
        testEnv(),
      );
      expect(created.status).toBe(201);
      const deletion = (await created.json()) as { requestId: string; revision: number };
      const cleanupId = crypto.randomUUID();
      await workerEnv.DB.prepare(
        `INSERT INTO user_photo_cleanup
         (cleanup_id, user_id, object_key, state, created_at)
         VALUES (?, ?, ?, 'pending', ?)`,
      )
        .bind(cleanupId, readerId, `account-photos/${crypto.randomUUID()}`, Date.now())
        .run();

      const envWithoutFiles: Env = {
        DB: workerEnv.DB,
        ENVIRONMENT: 'sandbox',
        BETTER_AUTH_SECRET: 'synthetic-reader-erasure-test-secret-32-plus',
        AUTH_REGISTRATION_ENABLED: 'true',
        AUTH_EMAIL_PASSWORD_ENABLED: 'true',
        AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
      };
      const eraseOverHttp = (key: string) =>
        app.request(
          `https://service.fixture.test/v1/admin/users/${readerId}/deletion-requests/${deletion.requestId}/erase`,
          {
            method: 'POST',
            headers: {
              cookie: administratorCookie,
              origin: 'https://service.fixture.test',
              'content-type': 'application/json',
              'if-match': `"${String(deletion.revision)}"`,
              'idempotency-key': key,
            },
            body: '{}',
          },
          envWithoutFiles,
        );

      const inventoryBlocked = await eraseOverHttp('erasure-sandbox-inventory-blocked');
      const blockedProblem = (await inventoryBlocked.json()) as { code?: string };
      expect(inventoryBlocked.status).toBe(409);
      expect(blockedProblem.code).toBe('reader-erasure-blocked');
      await workerEnv.DB.prepare('DELETE FROM user_photo_cleanup WHERE cleanup_id = ?')
        .bind(cleanupId)
        .run();

      const erased = await eraseOverHttp('erasure-sandbox-no-files-complete');
      expect(erased.status).toBe(200);
      expect(
        await workerEnv.DB.prepare('SELECT id FROM user WHERE id = ?').bind(readerId).first(),
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('erases a previously approved request with its current revision and rejects a stale confirmation', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('erasure-approved@example.com');
    const created = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'erasure-approved-create',
    });
    const deletion = (await created.json()) as { requestId: string; revision: number };
    const approved = await transitionDeletionRequest({
      readerId: reader.id,
      requestId: deletion.requestId,
      cookie: administratorCookie,
      revision: deletion.revision,
      key: 'erasure-approved-transition',
      state: 'approved',
      note: 'approved previously',
    });
    const approval = (await approved.json()) as { state: string; revision: number };
    expect(approval.state).toBe('approved');
    const stale = await eraseDeletionRequest({
      readerId: reader.id,
      requestId: deletion.requestId,
      cookie: administratorCookie,
      revision: deletion.revision,
      key: 'erasure-approved-stale',
    });
    expect(stale.status).toBe(412);
    expect(
      await workerEnv.DB.prepare('SELECT state, revision FROM reader_deletion_request WHERE id = ?')
        .bind(deletion.requestId)
        .first(),
    ).toEqual({ state: 'approved', revision: approval.revision });
    const erased = await eraseDeletionRequest({
      readerId: reader.id,
      requestId: deletion.requestId,
      cookie: administratorCookie,
      revision: approval.revision,
      key: 'erasure-approved-confirmation',
    });
    expect(erased.status).toBe(200);
    expect(
      await workerEnv.DB.prepare('SELECT id FROM user WHERE id = ?').bind(reader.id).first(),
    ).toBeNull();
  });

  it('allows only one concurrent confirmation to own the photo fence', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('erasure-concurrent@example.com');
    const created = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'erasure-concurrent-create',
    });
    const deletion = (await created.json()) as { requestId: string; revision: number };
    const confirmations = await Promise.all([
      eraseDeletionRequest({
        readerId: reader.id,
        requestId: deletion.requestId,
        cookie: administratorCookie,
        revision: deletion.revision,
        key: 'erasure-concurrent-confirmation-a',
        note: 'confirm A',
      }),
      eraseDeletionRequest({
        readerId: reader.id,
        requestId: deletion.requestId,
        cookie: administratorCookie,
        revision: deletion.revision,
        key: 'erasure-concurrent-confirmation-b',
        note: 'confirm B',
      }),
    ]);
    const statuses = confirmations.map(({ status }) => status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.some((status) => status === 404 || status === 409)).toBe(true);
    expect(
      await workerEnv.DB.prepare('SELECT count(*) AS count FROM reader_erasure_receipt').first<{
        count: number;
      }>(),
    ).toEqual({ count: 1 });
    expect(
      await workerEnv.DB.prepare(
        `SELECT count(*) AS count FROM reader_erasure_audit_reference AS reference
         JOIN identity_event AS event ON event.id = reference.event_id
         WHERE reference.reader_id = ? AND event.type = 'reader-erasure-completed'`,
      )
        .bind(reader.id)
        .first<{ count: number }>(),
    ).toEqual({ count: 1 });
    expect(
      await workerEnv.DB.prepare('SELECT id FROM user WHERE id = ?').bind(reader.id).first(),
    ).toBeNull();
  });

  it('fails closed for any Reader photo intent or cleanup row without deleting R2 objects', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('erasure-photo-blocked@example.com');
    const created = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'erasure-photo-blocked-create',
    });
    const deletion = (await created.json()) as { requestId: string; revision: number };
    const photoKey = `account-photos/${crypto.randomUUID()}`;
    const cleanupKey = `account-photos/${crypto.randomUUID()}`;
    await workerEnv.DB.prepare(
      `INSERT INTO user_photo
       (photo_id, user_id, object_key, content_type, byte_length, state, created_at)
       VALUES (?, ?, ?, 'image/jpeg', 3, 'uploading', ?)`,
    )
      .bind(crypto.randomUUID(), reader.id, photoKey, Date.now())
      .run();
    const photoBlocked = await eraseDeletionRequest({
      readerId: reader.id,
      requestId: deletion.requestId,
      cookie: administratorCookie,
      revision: deletion.revision,
      key: 'erasure-photo-intent-blocked',
      note: 'approval note',
    });
    expect(photoBlocked.status).toBe(409);
    expect(await workerEnv.FILES.get(photoKey)).toBeNull();

    await workerEnv.DB.prepare('DELETE FROM user_photo WHERE user_id = ?').bind(reader.id).run();
    await workerEnv.DB.prepare(
      `INSERT INTO user_photo_cleanup
       (cleanup_id, user_id, object_key, state, created_at)
       VALUES (?, ?, ?, 'pending', ?)`,
    )
      .bind(crypto.randomUUID(), reader.id, cleanupKey, Date.now())
      .run();
    const cleanupBlocked = await eraseDeletionRequest({
      readerId: reader.id,
      requestId: deletion.requestId,
      cookie: administratorCookie,
      revision: deletion.revision,
      key: 'erasure-photo-cleanup-blocked',
      note: 'approval note',
    });
    expect(cleanupBlocked.status).toBe(409);
    expect(await workerEnv.FILES.get(cleanupKey)).toBeNull();
    expect(
      await workerEnv.DB.prepare('SELECT id FROM user WHERE id = ?').bind(reader.id).first(),
    ).not.toBeNull();
    expect(
      await workerEnv.DB.prepare('SELECT state FROM reader_deletion_request WHERE id = ?')
        .bind(deletion.requestId)
        .first<{ state: string }>(),
    ).toEqual({ state: 'pending_review' });
  });

  it('does not take over an expired photo fence and leaves rejected requests intact', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const fencedReader = await registerReader('erasure-expired-fence@example.com');
    const fencedRequest = await createDeletionRequest({
      readerId: fencedReader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'erasure-expired-fence-create',
    });
    const fencedDeletion = (await fencedRequest.json()) as { requestId: string; revision: number };
    await workerEnv.DB.prepare(
      'INSERT INTO user_photo_lock (user_id, lock_token, expires_at) VALUES (?, ?, ?)',
    )
      .bind(fencedReader.id, crypto.randomUUID(), Date.now() - 1)
      .run();
    const fenced = await eraseDeletionRequest({
      readerId: fencedReader.id,
      requestId: fencedDeletion.requestId,
      cookie: administratorCookie,
      revision: fencedDeletion.revision,
      key: 'erasure-expired-fence-attempt',
      note: 'approval note',
    });
    expect(fenced.status).toBe(409);
    expect(
      await workerEnv.DB.prepare('SELECT lock_token FROM user_photo_lock WHERE user_id = ?')
        .bind(fencedReader.id)
        .first<{ lock_token: string }>(),
    ).not.toBeNull();
    expect(
      await workerEnv.DB.prepare('SELECT id FROM user WHERE id = ?').bind(fencedReader.id).first(),
    ).not.toBeNull();

    const rejectedReader = await registerReader('erasure-rejected@example.com');
    const rejectedRequest = await createDeletionRequest({
      readerId: rejectedReader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'erasure-rejected-create',
    });
    const rejectedDeletion = (await rejectedRequest.json()) as {
      requestId: string;
      revision: number;
    };
    await transitionDeletionRequest({
      readerId: rejectedReader.id,
      requestId: rejectedDeletion.requestId,
      cookie: administratorCookie,
      revision: rejectedDeletion.revision,
      key: 'erasure-reject',
      state: 'rejected',
      note: 'do not erase',
    });
    const rejectedErase = await eraseDeletionRequest({
      readerId: rejectedReader.id,
      requestId: rejectedDeletion.requestId,
      cookie: administratorCookie,
      revision: rejectedDeletion.revision + 1,
      key: 'erasure-rejected-attempt',
    });
    expect(rejectedErase.status).toBe(409);
    expect(
      await workerEnv.DB.prepare('SELECT id FROM user WHERE id = ?')
        .bind(rejectedReader.id)
        .first(),
    ).not.toBeNull();
    expect(
      await workerEnv.DB.prepare('SELECT state FROM reader_deletion_request WHERE id = ?')
        .bind(rejectedDeletion.requestId)
        .first<{ state: string }>(),
    ).toEqual({ state: 'rejected' });
  });

  it('rolls back every erasure mutation after a D1 failure and allows the same confirmation to retry', async () => {
    const administratorCookie = await bootstrapAdministrator();
    const reader = await registerReader('erasure-retry@example.com');
    const created = await createDeletionRequest({
      readerId: reader.id,
      cookie: administratorCookie,
      accountRevision: 1,
      key: 'erasure-retry-create',
    });
    const deletion = (await created.json()) as { requestId: string; revision: number };
    await workerEnv.DB.prepare(
      `CREATE TRIGGER reject_reader_erasure BEFORE DELETE ON user
       WHEN OLD.id = '${reader.id}' BEGIN SELECT RAISE(ABORT, 'injected erasure failure'); END`,
    ).run();
    try {
      const failed = await eraseDeletionRequest({
        readerId: reader.id,
        requestId: deletion.requestId,
        cookie: administratorCookie,
        revision: deletion.revision,
        key: 'erasure-retry-same-confirmation',
        note: 'approval note',
      });
      expect(failed.status).toBe(500);
    } finally {
      await workerEnv.DB.prepare('DROP TRIGGER reject_reader_erasure').run();
    }
    expect(
      await workerEnv.DB.prepare('SELECT id FROM user WHERE id = ?').bind(reader.id).first(),
    ).not.toBeNull();
    expect(
      await workerEnv.DB.prepare('SELECT state, revision FROM reader_deletion_request WHERE id = ?')
        .bind(deletion.requestId)
        .first(),
    ).toEqual({ state: 'pending_review', revision: deletion.revision });
    expect(
      await workerEnv.DB.prepare('SELECT count(*) AS count FROM reader_erasure_receipt').first<{
        count: number;
      }>(),
    ).toEqual({ count: 0 });

    const retried = await eraseDeletionRequest({
      readerId: reader.id,
      requestId: deletion.requestId,
      cookie: administratorCookie,
      revision: deletion.revision,
      key: 'erasure-retry-same-confirmation',
      note: 'approval note',
    });
    expect(retried.status).toBe(200);
    expect(
      await workerEnv.DB.prepare('SELECT id FROM user WHERE id = ?').bind(reader.id).first(),
    ).toBeNull();
  });
});
