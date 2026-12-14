import { applyD1Migrations, env } from 'cloudflare:test';
import type { D1Migration } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import type { Env } from '../../env.js';
import { createIdentityRuntime } from './identity-runtime.js';
import { AdminReaderDetailSchema } from './contract.js';
import {
  READER_EMAIL_VERIFICATION_MESSAGE_PATH,
  requestReaderMessage,
} from './admin-reader-email.js';
import { InMemoryAuthMailer } from './mailer.js';
import { seedAndLoginFixtureAdministrator } from '../../../test/fixtures/administrator.js';

// Seam under test (ticket #126, ADR-0011): the public HTTP boundary of the
// built Worker, executed inside the Cloudflare Workers runtime with the
// isolated test D1 database. These tests prove the application-owned
// `GET /v1/admin/users/{userId}` detail boundary: verified administrators
// read one real User through the exact safe projection, missing Users end in
// a distinct 404, invalid identifiers end in the existing 400 contract, and
// anonymous/regular/revoked sessions are rejected before any User lookup.
// Telemetry assertions prove parameterized detail logs carry the matched
// route pattern instead of raw User identifiers or personal data. Only
// status codes, stable problem codes and the exact public representation are
// observed.
const workerEnv = env;
const testMigrations = env.TEST_MIGRATIONS as D1Migration[];

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: workerEnv.DB,
    ENVIRONMENT: 'test',
    AUTH_REGISTRATION_ENABLED: 'true',
    AUTH_EMAIL_PASSWORD_ENABLED: 'true',
    AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
    ...overrides,
  };
}

const mailer = new InMemoryAuthMailer();
const app = createApp({ authMailer: mailer });
let failScheduling = false;
const executionContext = {
  waitUntil: () => {
    if (failScheduling) throw new Error('scheduler failed');
  },
  passThroughOnException: () => undefined,
  props: {},
};

async function post(path: string, body: unknown, overrides: Partial<Env> = {}): Promise<Response> {
  return app.request(
    path,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    testEnv(overrides),
    executionContext,
  );
}

async function get(
  path: string,
  init: { cookie?: string | null; overrides?: Partial<Env> } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (init.cookie !== undefined && init.cookie !== null && init.cookie.length > 0) {
    Object.assign(headers, credentialHeaders(init.cookie));
  }
  return app.request(path, { method: 'GET', headers }, testEnv(init.overrides), executionContext);
}

async function postWithCookie(
  path: string,
  body: unknown,
  cookie: string | null,
  overrides: Partial<Env> = {},
  requestHeaders: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...requestHeaders };
  if (cookie !== null && cookie.length > 0) {
    Object.assign(headers, credentialHeaders(cookie));
  }
  return app.request(
    path,
    { method: 'POST', headers, body: JSON.stringify(body) },
    testEnv(overrides),
    executionContext,
  );
}

async function putWithCookie(
  path: string,
  cookie: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return app.request(
    path,
    { method: 'PUT', headers: { ...credentialHeaders(cookie), ...headers } },
    testEnv(),
    executionContext,
  );
}

async function patchWithCookie(
  path: string,
  body: unknown,
  cookie: string | null,
  overrides: Partial<Env> = {},
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie !== null && cookie.length > 0) Object.assign(headers, credentialHeaders(cookie));
  return app.request(
    path,
    { method: 'PATCH', headers, body: JSON.stringify(body) },
    testEnv(overrides),
    executionContext,
  );
}

function credentialHeaders(credential: string): Record<string, string> {
  return /^[\w-]+\.[\w-]+\.[\w-]+$/.test(credential)
    ? { authorization: `Bearer ${credential}` }
    : { cookie: credential };
}

async function readerAccessTokenFrom(res: Response): Promise<string | null> {
  const payload = (await res
    .clone()
    .json()
    .catch(() => null)) as {
    readonly accessToken?: string;
  } | null;
  return payload?.accessToken ?? null;
}

function tokenFromLastVerificationMessage(): string {
  const messages = mailer.sent;
  expect(messages.length).toBeGreaterThan(0);
  const last = messages[messages.length - 1];
  if (last === undefined) {
    throw new Error('Expected a captured verification message.');
  }
  const token = new URL(last.url).searchParams.get('token');
  if (token === null) {
    throw new Error('Expected a token in the captured verification action URL.');
  }
  return token;
}

async function tokenDigest(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function verifyEmailAddress(email: string, administrator = false): Promise<void> {
  const prefix = administrator ? '/v1/admin/auth' : '/v1/auth';
  const requestRes = await post(`${prefix}/request-verification`, { email });
  expect(requestRes.status).toBe(202);
  const verifyRes = await post(`${prefix}/verify-email`, {
    token: tokenFromLastVerificationMessage(),
  });
  expect(verifyRes.status).toBe(200);
}

async function registerVerifiedUser(name: string, email: string): Promise<void> {
  const registerRes = await post('/v1/auth/register', {
    name,
    email,
    password: 'Correct-horse-41',
  });
  expect(registerRes.status).toBe(201);
  await verifyEmailAddress(email);
}

async function userIdForCookie(cookie: string, administrator = false): Promise<string> {
  const res = await get(administrator ? '/v1/admin/me' : '/v1/me', { cookie });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { id?: unknown };
  expect(typeof body.id).toBe('string');
  return body.id as string;
}

async function bootstrapVerifiedAdmin(
  email = 'admin@example.com',
): Promise<{ cookie: string; adminId: string }> {
  const administrator = await seedAndLoginFixtureAdministrator({
    db: workerEnv.DB,
    name: 'Ada Admin',
    email,
    password: 'Correct-horse-41',
    login: () => post('/v1/admin/auth/login', { email, password: 'Correct-horse-41' }),
  });
  return {
    cookie: administrator.cookie,
    adminId: await userIdForCookie(administrator.cookie, true),
  };
}

async function verifiedRegularCookie(
  email = 'ordinary@example.com',
): Promise<{ cookie: string; userId: string }> {
  await registerVerifiedUser('Ordinary User', email);
  const loginRes = await post('/v1/auth/reader-session/login', {
    email,
    password: 'Correct-horse-41',
  });
  expect(loginRes.status).toBe(200);
  const accessToken = await readerAccessTokenFrom(loginRes);
  expect(accessToken).not.toBeNull();
  if (accessToken === null) {
    throw new Error('Expected a Reader access token for the verified User.');
  }
  return { cookie: accessToken, userId: await userIdForCookie(accessToken) };
}

async function registerUnverifiedReader(
  name: string,
  email: string,
  adminCookie: string,
): Promise<string> {
  const register = await post('/v1/auth/register', {
    name,
    email,
    password: 'Correct-horse-41',
  });
  expect(register.status).toBe(201);
  return (await adminReaderByEmail(adminCookie, email)).id;
}

async function adminReaderByEmail(
  cookie: string,
  email: string,
): Promise<{ id: string; email: string }> {
  const usersRes = await get('/v1/admin/users?limit=100&offset=0', { cookie });
  expect(usersRes.status).toBe(200);
  const users = (await usersRes.json()) as { items: { id: string; email: string }[] };
  const reader = users.items.find((item) => item.email === email);
  expect(reader).toBeDefined();
  if (reader === undefined) throw new Error(`Expected the Reader ${email}.`);
  return reader;
}

function capturedLogs(): { logs: string[]; restore: () => void } {
  const logs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((message?: unknown) => {
    logs.push(String(message));
  });
  return {
    logs,
    restore: () => {
      spy.mockRestore();
    },
  };
}

function loggedPaths(logs: readonly string[]): string[] {
  const paths: string[] = [];
  for (const entry of logs) {
    try {
      const record = JSON.parse(entry) as { path?: unknown };
      if (typeof record.path === 'string') {
        paths.push(record.path);
      }
    } catch {
      // Non-JSON console output is not request telemetry.
    }
  }
  return paths;
}

beforeAll(async () => {
  await applyD1Migrations(workerEnv.DB, testMigrations);
});

beforeEach(async () => {
  const db = workerEnv.DB;
  await db.batch([
    db.prepare('DELETE FROM "admin_session"'),
    db.prepare('DELETE FROM "admin_account"'),
    db.prepare('DELETE FROM "admin_verification"'),
    db.prepare('DELETE FROM "admin_email_verification_token"'),
    db.prepare('DELETE FROM "identity_event"'),
    db.prepare('DELETE FROM "admin_idempotency_record"'),
    db.prepare('DELETE FROM "identity_reservation"'),
    db.prepare('DELETE FROM "administrator_access_state"'),
    db.prepare('DELETE FROM "admin_user"'),
    db.prepare('DELETE FROM "reader_access_state"'),
    db.prepare('DELETE FROM "session"'),
    db.prepare('DELETE FROM "account"'),
    db.prepare('DELETE FROM "verification"'),
    db.prepare('DELETE FROM "email_verification_token"'),
    db.prepare('DELETE FROM "admin_bootstrap_attempt"'),
    db.prepare('DELETE FROM "admin_bootstrap_guard"'),
    db.prepare('DELETE FROM "user"'),
  ]);
  mailer.clear();
  failScheduling = false;
});

describe('GET /v1/admin/users/{userId}', () => {
  it('rejects anonymous requests with the existing unauthenticated problem', async () => {
    const res = await get('/v1/admin/users/some-opaque-id');

    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(await res.json()).toMatchObject({ code: 'unauthenticated', status: 401 });
  });

  it('returns the exact safe projection for an existing User', async () => {
    const { cookie } = await bootstrapVerifiedAdmin();
    const { userId } = await verifiedRegularCookie('ordinary@example.com');

    const res = await get(`/v1/admin/users/${encodeURIComponent(userId)}`, { cookie });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      'access',
      'activeWorkflows',
      'deletionState',
      'email',
      'emailVerified',
      'id',
      'methods',
      'realm',
      'revision',
      'role',
      'socialIdentities',
      'summary',
    ]);
    expect(body.realm).toBe('reader');
    expect(body).toMatchObject({
      id: userId,
      email: 'ordinary@example.com',
      emailVerified: true,
      realm: 'reader',
      role: 'user',
      revision: 1,
      access: {
        state: 'active',
        effectiveState: 'active',
      },
      activeWorkflows: [],
      socialIdentities: [],
    });
    expect(body.methods).toEqual([{ type: 'password' }]);
    expect(res.headers.get('etag')).toBe('"1"');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const serialized = JSON.stringify(body).toLowerCase();
    expect(serialized).not.toContain('passwordhash');
    expect(serialized).not.toContain('password_hash');
    expect(serialized).not.toContain('token');
    expect(serialized).not.toContain('session');
  });

  it('returns a distinct not-found problem for an authorized missing User', async () => {
    const { cookie } = await bootstrapVerifiedAdmin();

    const res = await get('/v1/admin/users/does-not-exist-41', { cookie });

    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(await res.json()).toMatchObject({ code: 'reader-not-found', status: 404 });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('rejects overlong identifiers through the public validation contract', async () => {
    const { cookie } = await bootstrapVerifiedAdmin();

    const res = await get(`/v1/admin/users/${'a'.repeat(129)}`, { cookie });

    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(await res.json()).toMatchObject({ code: 'bad-request', status: 400 });
  });

  it('does not resolve a Reader session for a missing administrative target', async () => {
    await bootstrapVerifiedAdmin();
    const { cookie } = await verifiedRegularCookie('ordinary@example.com');

    const res = await get('/v1/admin/users/does-not-exist-41', { cookie });

    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(await res.json()).toMatchObject({ code: 'forbidden', status: 403 });
  });

  it('rejects a revoked session as unauthenticated', async () => {
    const { cookie, adminId } = await bootstrapVerifiedAdmin();
    const signOutRes = await postWithCookie('/v1/admin/auth/sign-out', {}, cookie);
    expect(signOutRes.status).toBe(200);

    const res = await get(`/v1/admin/users/${encodeURIComponent(adminId)}`, { cookie });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: 'unauthenticated', status: 401 });
  });

  it('rejects an expired session as unauthenticated', async () => {
    const { cookie, adminId } = await bootstrapVerifiedAdmin();
    await workerEnv.DB.prepare('UPDATE "admin_session" SET expires_at = 0').run();

    const res = await get(`/v1/admin/users/${encodeURIComponent(adminId)}`, { cookie });

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: 'unauthenticated' });
  });

  it('logs the matched route pattern without raw identifiers or personal data', async () => {
    const { cookie } = await bootstrapVerifiedAdmin();
    const { userId, cookie: regularCookie } = await verifiedRegularCookie(
      'telemetry-subject@example.com',
    );
    const { logs, restore } = capturedLogs();
    try {
      const success = await get(`/v1/admin/users/${encodeURIComponent(userId)}`, { cookie });
      expect(success.status).toBe(200);
      await success.arrayBuffer();
      const missing = await get('/v1/admin/users/does-not-exist-41', { cookie });
      expect(missing.status).toBe(404);
      await missing.arrayBuffer();
      const denied = await get(`/v1/admin/users/${encodeURIComponent(userId)}`, {
        cookie: regularCookie,
      });
      expect(denied.status).toBe(403);
      await denied.arrayBuffer();
      const anonymous = await get(`/v1/admin/users/${encodeURIComponent(userId)}`);
      expect(anonymous.status).toBe(401);
      await anonymous.arrayBuffer();
      const invalid = await get(`/v1/admin/users/${'a'.repeat(129)}`, { cookie });
      expect(invalid.status).toBe(400);
      await invalid.arrayBuffer();
    } finally {
      restore();
    }

    const joined = logs.join('\n');
    expect(joined).not.toContain(userId);
    expect(joined).not.toContain('does-not-exist-41');
    expect(joined).not.toContain('telemetry-subject@example.com');
    expect(joined).not.toContain('a'.repeat(129));
    const paths = loggedPaths(logs);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths).toContain('/v1/admin/users/:userId');
    for (const path of paths) {
      expect(path).not.toContain(userId);
    }
  });

  it('keeps the matched route pattern on retryable infrastructure failure', async () => {
    const { cookie, adminId } = await bootstrapVerifiedAdmin();
    await workerEnv.DB.prepare(
      'ALTER TABLE "user" RENAME TO "reader_user_detail_unavailable"',
    ).run();
    const { logs, restore } = capturedLogs();
    try {
      const res = await get(`/v1/admin/users/${encodeURIComponent(adminId)}`, { cookie });
      expect(res.status).toBe(500);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      await res.arrayBuffer();
    } finally {
      restore();
      await workerEnv.DB.prepare(
        'ALTER TABLE "reader_user_detail_unavailable" RENAME TO "user"',
      ).run();
    }

    const joined = logs.join('\n');
    expect(joined).not.toContain(adminId);
    const paths = loggedPaths(logs);
    expect(paths).toContain('/v1/admin/users/:userId');
  });

  it('returns the same disabled-actor problem before existing or missing Reader lookup', async () => {
    const { cookie, adminId } = await bootstrapVerifiedAdmin();
    const { userId } = await verifiedRegularCookie('disabled-actor-target@example.com');
    await workerEnv.DB.prepare(
      'INSERT INTO administrator_access_state (user_id, state, revision, updated_at) VALUES (?, ?, ?, ?)',
    )
      .bind(adminId, 'disabled', 2, Date.now())
      .run();

    for (const target of [userId, 'does-not-exist-41']) {
      const response = await get(`/v1/admin/users/${encodeURIComponent(target)}`, { cookie });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: 'administrator-disabled',
        status: 403,
      });
      expect(response.headers.get('cache-control')).toBe('private, no-store');
    }
  });
});

describe('Reader verification and recovery commands', () => {
  it('rejects anonymous and Reader actors at the HTTP boundary', async () => {
    const anonymous = await postWithCookie(
      '/v1/admin/users/opaque-reader/email-verification/messages',
      {},
      null,
      {},
      { 'idempotency-key': 'anonymous-message-1' },
    );
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ code: 'unauthenticated' });

    const { cookie } = await verifiedRegularCookie('reader-actor@example.com');
    const forbidden = await postWithCookie(
      '/v1/admin/users/opaque-reader/password-recovery/messages',
      {},
      cookie,
      {},
      { 'idempotency-key': 'reader-message-1' },
    );
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: 'forbidden' });
  });

  it('rejects cross-site mutations before resolving the Administrator session', async () => {
    const cookie = 'rch-admin.session_token=not-a-real-session';
    const originHeaders = {
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
    };
    const verification = await putWithCookie(
      '/v1/admin/users/opaque-reader/email-verification',
      cookie,
      originHeaders,
    );
    expect(verification.status).toBe(403);
    expect(await verification.json()).toMatchObject({ code: 'forbidden' });

    const messageHeaders = { ...originHeaders, 'idempotency-key': 'cross-site-1' };
    const verificationMessage = await postWithCookie(
      '/v1/admin/users/opaque-reader/email-verification/messages',
      {},
      cookie,
      {},
      messageHeaders,
    );
    expect(verificationMessage.status).toBe(403);
    const recoveryMessage = await postWithCookie(
      '/v1/admin/users/opaque-reader/password-recovery/messages',
      {},
      cookie,
      {},
      { ...messageHeaders, 'idempotency-key': 'cross-site-2' },
    );
    expect(recoveryMessage.status).toBe(403);
  });

  it('forces canonical email verification with an ETag precondition', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('commands-admin@example.com');
    const register = await post('/v1/auth/register', {
      name: 'Unverified Reader',
      email: 'unverified-reader@example.com',
      password: 'Correct-horse-41',
    });
    expect(register.status).toBe(201);
    const target = await get('/v1/admin/users?limit=25&offset=0', { cookie });
    expect(target.status).toBe(200);
    const users = (await target.json()) as { items: { id: string; email: string }[] };
    const reader = users.items.find((item) => item.email === 'unverified-reader@example.com');
    expect(reader).toBeDefined();
    if (reader === undefined) throw new Error('Expected the unverified Reader.');
    const detail = await get(`/v1/admin/users/${reader.id}`, { cookie });
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as { revision: number };
    await workerEnv.DB.prepare(
      `INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        'better-auth-verification-row',
        reader.email,
        'better-auth-token',
        Date.now() + 60_000,
        Date.now(),
        Date.now(),
      )
      .run();
    const scheduledMessage = await postWithCookie(
      `/v1/admin/users/${reader.id}/email-verification/messages`,
      {},
      cookie,
      {},
      { 'idempotency-key': 'force-after-message-1' },
    );
    expect(scheduledMessage.status).toBe(202);

    const forced = await putWithCookie(`/v1/admin/users/${reader.id}/email-verification`, cookie, {
      'if-match': `"${String(detailBody.revision)}"`,
    });
    expect(forced.status).toBe(200);
    expect(forced.headers.get('etag')).toBe('"2"');
    expect(await forced.json()).toMatchObject({ emailVerified: true, changed: true, revision: 2 });
    const refreshedDetail = await get(`/v1/admin/users/${reader.id}`, { cookie });
    expect(refreshedDetail.status).toBe(200);
    const refreshedDetailPayload: unknown = await refreshedDetail.json();
    const refreshedReader = AdminReaderDetailSchema.safeParse(refreshedDetailPayload);
    expect(refreshedReader.success).toBe(true);
    const invalidated = await workerEnv.DB.prepare(
      `SELECT
          (SELECT COUNT(*) FROM email_verification_token WHERE target_email = ?) AS app_tokens,
          (SELECT COUNT(*) FROM verification WHERE identifier = ? AND value = ?) AS better_auth_tokens`,
    )
      .bind('unverified-reader@example.com', reader.email, 'better-auth-token')
      .first<{ app_tokens: number; better_auth_tokens: number }>();
    expect(invalidated).toEqual({ app_tokens: 0, better_auth_tokens: 0 });

    const stale = await putWithCookie(`/v1/admin/users/${reader.id}/email-verification`, cookie, {
      'if-match': '"1"',
    });
    expect(stale.status).toBe(412);
    expect(await stale.json()).toMatchObject({ code: 'stale-revision' });
  });

  it('accepts one verification message and applies the cooldown', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('message-admin@example.com');
    const register = await post('/v1/auth/register', {
      name: 'Message Reader',
      email: 'message-reader@example.com',
      password: 'Correct-horse-41',
    });
    expect(register.status).toBe(201);
    const usersRes = await get('/v1/admin/users?limit=25&offset=0', { cookie });
    const users = (await usersRes.json()) as { items: { id: string; email: string }[] };
    const reader = users.items.find((item) => item.email === 'message-reader@example.com');
    expect(reader).toBeDefined();
    if (reader === undefined) throw new Error('Expected the message Reader.');
    const path = `/v1/admin/users/${reader.id}/email-verification/messages`;
    const first = await postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'message-1' });
    expect(first.status).toBe(202);
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    const detail = await get(`/v1/admin/users/${reader.id}`, { cookie });
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      activeWorkflows: {
        type: string;
        state: string;
        cooldownUntil?: string;
      }[];
    };
    expect(detailBody.activeWorkflows).toHaveLength(1);
    const [verificationWorkflow] = detailBody.activeWorkflows;
    expect(verificationWorkflow).toMatchObject({
      type: 'email-verification-message',
      state: 'scheduled',
    });
    expect(typeof verificationWorkflow?.cooldownUntil).toBe('string');
    const replay = await postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'message-1' });
    expect(replay.status).toBe(202);
    const cooldown = await postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'message-2' });
    expect(cooldown.status).toBe(429);
    expect(cooldown.headers.get('retry-after')).not.toBeNull();
    const recovery = await postWithCookie(
      `/v1/admin/users/${reader.id}/password-recovery/messages`,
      {},
      cookie,
      {},
      { 'idempotency-key': 'recovery-1' },
    );
    expect(recovery.status).toBe(202);
  });

  it('requires If-Match before force verification', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('precondition-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'No Precondition',
      'no-precondition@example.com',
      cookie,
    );

    const res = await putWithCookie(`/v1/admin/users/${readerId}/email-verification`, cookie);

    expect(res.status).toBe(428);
    expect(await res.json()).toMatchObject({ code: 'precondition-required', status: 428 });
  });

  it('requires an idempotency key before requesting a message', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('message-precondition-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'Message Precondition Reader',
      'message-precondition-reader@example.com',
      cookie,
    );

    const res = await postWithCookie(
      `/v1/admin/users/${readerId}/email-verification/messages`,
      {},
      cookie,
    );

    expect(res.status).toBe(428);
    expect(await res.json()).toMatchObject({ code: 'precondition-required', status: 428 });
  });

  it('returns changed:false without a lifecycle event for an already verified email', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('no-op-admin@example.com');
    const { userId } = await verifiedRegularCookie('no-op-reader@example.com');
    const path = `/v1/admin/users/${userId}/email-verification`;

    const forced = await putWithCookie(path, cookie, { 'if-match': '"1"' });

    expect(forced.status).toBe(200);
    expect(forced.headers.get('etag')).toBe('"1"');
    expect(await forced.json()).toMatchObject({
      email: 'no-op-reader@example.com',
      emailVerified: true,
      changed: false,
      revision: 1,
    });
    const lifecycle = await workerEnv.DB.prepare(
      `SELECT COUNT(*) AS count FROM identity_event
       WHERE subject_id = ? AND type = 'email-verified'`,
    )
      .bind(userId)
      .first<{ count: number }>();
    expect(lifecycle?.count).toBe(0);
    const attempted = await workerEnv.DB.prepare(
      `SELECT COUNT(*) AS count FROM identity_event
       WHERE subject_id = ? AND type = 'email-verification-attempt'
         AND result = 'success' AND metadata LIKE '%changed%'`,
    )
      .bind(userId)
      .first<{ count: number }>();
    expect(attempted?.count).toBe(1);
  });

  it('rejects contradictory verification resends and recovery without a usable credential', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('transition-admin@example.com');
    const { userId } = await verifiedRegularCookie('transition-reader@example.com');

    const verification = await postWithCookie(
      `/v1/admin/users/${userId}/email-verification/messages`,
      {},
      cookie,
      {},
      { 'idempotency-key': 'invalid-transition-1' },
    );
    expect(verification.status).toBe(409);
    expect(await verification.json()).toMatchObject({ code: 'invalid-transition' });

    await workerEnv.DB.prepare(
      `UPDATE account SET password = NULL WHERE user_id = ? AND provider_id = 'credential'`,
    )
      .bind(userId)
      .run();
    const detail = await get(`/v1/admin/users/${userId}`, { cookie });
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ methods: [] });
    const recovery = await postWithCookie(
      `/v1/admin/users/${userId}/password-recovery/messages`,
      {},
      cookie,
      {},
      { 'idempotency-key': 'no-method-1' },
    );
    expect(recovery.status).toBe(409);
    expect(await recovery.json()).toMatchObject({ code: 'no-usable-login-method' });
  });

  it('rejects a reused idempotency key with a different request fingerprint', async () => {
    const { cookie, adminId } = await bootstrapVerifiedAdmin('reused-key-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'Reused Key Reader',
      'reused-key-reader@example.com',
      cookie,
    );
    const now = Date.now();
    await workerEnv.DB.prepare(
      `INSERT INTO admin_idempotency_record
       (id, actor_id, key, method, normalized_path, target_id, body_hash, response_status,
        response_body, created_at, expires_at)
       VALUES (?, ?, ?, 'POST', ?, ?, ?, 202, ?, ?, ?)`,
    )
      .bind(
        'reused-key-record',
        adminId,
        'reused-key',
        READER_EMAIL_VERIFICATION_MESSAGE_PATH,
        readerId,
        'some-other-body-hash',
        '{}',
        now,
        now + 86_400_000,
      )
      .run();

    const res = await postWithCookie(
      `/v1/admin/users/${readerId}/email-verification/messages`,
      {},
      cookie,
      {},
      { 'idempotency-key': 'reused-key' },
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'idempotency-key-reused' });
  });

  it('renews an expired idempotency record before accepting a fresh command', async () => {
    const { cookie, adminId } = await bootstrapVerifiedAdmin('expired-key-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'Expired Key Reader',
      'expired-key-reader@example.com',
      cookie,
    );
    const path = `/v1/admin/users/${readerId}/email-verification/messages`;
    mailer.clear();

    const first = await postWithCookie(
      path,
      {},
      cookie,
      {},
      { 'idempotency-key': 'expired-key-1' },
    );
    expect(first.status).toBe(202);
    const expiredAt = Date.now() - 1;
    await workerEnv.DB.batch([
      workerEnv.DB.prepare(
        `UPDATE admin_idempotency_record SET expires_at = ? WHERE actor_id = ? AND key = ?`,
      ).bind(expiredAt, adminId, 'expired-key-1'),
      workerEnv.DB.prepare(
        `UPDATE reader_message_workflow SET cooldown_until = ? WHERE user_id = ?`,
      ).bind(expiredAt, readerId),
    ]);

    const renewed = await postWithCookie(
      path,
      {},
      cookie,
      {},
      {
        'idempotency-key': 'expired-key-1',
      },
    );
    expect(renewed.status).toBe(202);
    expect(mailer.sent).toHaveLength(2);
    const record = await workerEnv.DB.prepare(
      `SELECT created_at, expires_at FROM admin_idempotency_record
       WHERE actor_id = ? AND key = ?`,
    )
      .bind(adminId, 'expired-key-1')
      .first<{ created_at: number; expires_at: number }>();
    expect(record).not.toBeNull();
    expect(record?.created_at).toBeGreaterThan(expiredAt);
    expect((record?.expires_at ?? 0) - (record?.created_at ?? 0)).toBe(86_400_000);

    const replay = await postWithCookie(
      path,
      {},
      cookie,
      {},
      { 'idempotency-key': 'expired-key-1' },
    );
    expect(replay.status).toBe(202);
    expect(mailer.sent).toHaveLength(2);
  });

  it('replays a concurrent same-key claim instead of reporting a cooldown', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('same-key-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'Same Key Reader',
      'same-key-reader@example.com',
      cookie,
    );
    const path = `/v1/admin/users/${readerId}/email-verification/messages`;

    const results = await Promise.all([
      postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'same-key-1' }),
      postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'same-key-1' }),
    ]);
    const statuses = results.map((result) => result.status);

    expect(statuses).toEqual([202, 202]);
  });

  it('reclaims a stale pending workflow for the same idempotency key', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('stale-claim-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'Stale Claim Reader',
      'stale-claim-reader@example.com',
      cookie,
    );
    const path = `/v1/admin/users/${readerId}/email-verification/messages`;
    failScheduling = true;
    try {
      const failed = await postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'stale-1' });
      expect(failed.status).toBe(503);
    } finally {
      failScheduling = false;
    }
    const staleAt = Date.now() - 120_000;
    await workerEnv.DB.prepare(
      `UPDATE reader_message_workflow
       SET state = 'pending', claim_token = 'crashed', claimed_at = ?, updated_at = ?
       WHERE user_id = ? AND kind = 'email-verification'`,
    )
      .bind(staleAt, staleAt, readerId)
      .run();

    const retry = await postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'stale-1' });

    expect(retry.status).toBe(202);
    const workflow = await workerEnv.DB.prepare(
      `SELECT state FROM reader_message_workflow WHERE user_id = ? AND kind = 'email-verification'`,
    )
      .bind(readerId)
      .first<{ state: string }>();
    expect(workflow).toEqual({ state: 'scheduled' });
  });

  it('does not let a different key replace a failed message token', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('failed-key-owner-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'Failed Key Owner Reader',
      'failed-key-owner-reader@example.com',
      cookie,
    );
    const path = `/v1/admin/users/${readerId}/email-verification/messages`;
    failScheduling = true;
    try {
      const failed = await postWithCookie(
        path,
        {},
        cookie,
        {},
        {
          'idempotency-key': 'failed-owner-1',
        },
      );
      expect(failed.status).toBe(503);
    } finally {
      failScheduling = false;
    }
    await workerEnv.DB.prepare(
      `UPDATE reader_message_workflow SET cooldown_until = ? WHERE user_id = ?`,
    )
      .bind(Date.now() - 1, readerId)
      .run();

    const replacement = await postWithCookie(
      path,
      {},
      cookie,
      {},
      {
        'idempotency-key': 'failed-owner-2',
      },
    );
    expect(replacement.status).toBe(429);
    expect(await replacement.json()).toMatchObject({ code: 'cooldown-active' });

    const retry = await postWithCookie(
      path,
      {},
      cookie,
      {},
      {
        'idempotency-key': 'failed-owner-1',
      },
    );
    expect(retry.status).toBe(202);
  });

  it('emits a new email-verified event after the canonical email changes', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('email-change-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'Email Change Reader',
      'email-change-reader@example.com',
      cookie,
    );
    const path = `/v1/admin/users/${readerId}/email-verification`;
    const first = await putWithCookie(path, cookie, { 'if-match': '"1"' });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ changed: true, revision: 2 });

    const now = Date.now();
    await workerEnv.DB.prepare(
      `UPDATE user SET email = ?, email_verified = 0, updated_at = ? WHERE id = ?`,
    )
      .bind('changed-canonical@example.com', now, readerId)
      .run();
    await workerEnv.DB.prepare(
      `UPDATE reader_access_state SET revision = 3, mutation_token = NULL, updated_at = ?
       WHERE user_id = ?`,
    )
      .bind(now, readerId)
      .run();

    const second = await putWithCookie(path, cookie, { 'if-match': '"3"' });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ changed: true, revision: 4 });
    const events = await workerEnv.DB.prepare(
      `SELECT metadata FROM identity_event
       WHERE subject_id = ? AND type = 'email-verified'`,
    )
      .bind(readerId)
      .all<{ metadata: string | null }>();
    expect(events.results).toHaveLength(2);
    expect(events.results.map((event) => event.metadata).join(' ')).not.toContain('@example.com');
  });

  it('keeps verification and recovery available for disabled and suspended Readers', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('access-state-admin@example.com');
    const now = Date.now();
    for (const state of ['disabled', 'suspended']) {
      const email = `${state}-reader@example.com`;
      const readerId = await registerUnverifiedReader(`${state} Reader`, email, cookie);
      await workerEnv.DB.prepare(
        `INSERT INTO reader_access_state (user_id, state, revision, updated_at)
         VALUES (?, ?, 2, ?)`,
      )
        .bind(readerId, state, now)
        .run();

      const message = await postWithCookie(
        `/v1/admin/users/${readerId}/email-verification/messages`,
        {},
        cookie,
        {},
        { 'idempotency-key': `${state}-message-1` },
      );
      expect(message.status).toBe(202);

      const forced = await putWithCookie(`/v1/admin/users/${readerId}/email-verification`, cookie, {
        'if-match': '"2"',
      });
      expect(forced.status).toBe(200);
      const access = await workerEnv.DB.prepare(
        'SELECT state FROM reader_access_state WHERE user_id = ?',
      )
        .bind(readerId)
        .first<{ state: string }>();
      expect(access).toEqual({ state });
    }
  });

  it('returns 500 when an authenticated audit cannot be persisted', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('audit-failure-admin@example.com');
    const { userId } = await verifiedRegularCookie('audit-failure-reader@example.com');
    await workerEnv.DB.prepare(
      'ALTER TABLE "identity_event" RENAME TO "identity_event_unavailable"',
    ).run();
    try {
      const res = await putWithCookie(`/v1/admin/users/${userId}/email-verification`, cookie, {
        'if-match': '"1"',
      });
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ code: 'internal-error', status: 500 });
    } finally {
      await workerEnv.DB.prepare(
        'ALTER TABLE "identity_event_unavailable" RENAME TO "identity_event"',
      ).run();
    }
  });

  it('returns an observable 503 over HTTP and retries the same key', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('http-failure-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'HTTP Failure Reader',
      'http-failure-reader@example.com',
      cookie,
    );
    const path = `/v1/admin/users/${readerId}/email-verification/messages`;
    failScheduling = true;
    try {
      const res = await postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'http-503-1' });
      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(await res.json()).toMatchObject({ code: 'delivery-scheduling-failed', status: 503 });
    } finally {
      failScheduling = false;
    }

    const retry = await postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'http-503-1' });
    expect(retry.status).toBe(202);
  });

  it('returns 202 when an accepted provider task fails later', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('provider-failure-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'Provider Failure Reader',
      'provider-failure-reader@example.com',
      cookie,
    );
    const providerFailure = vi
      .spyOn(mailer, 'sendVerificationEmail')
      .mockRejectedValue(new Error('provider failed'));
    try {
      const res = await postWithCookie(
        `/v1/admin/users/${readerId}/email-verification/messages`,
        {},
        cookie,
        {},
        { 'idempotency-key': 'provider-failure-1' },
      );
      expect(res.status).toBe(202);
    } finally {
      providerFailure.mockRestore();
    }
  });

  it('expires an unreadable retry envelope instead of blocking the Reader', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('rotated-envelope-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'Rotated Envelope Reader',
      'rotated-envelope-reader@example.com',
      cookie,
    );
    const path = `/v1/admin/users/${readerId}/email-verification/messages`;
    failScheduling = true;
    try {
      const failed = await postWithCookie(
        path,
        {},
        cookie,
        {},
        {
          'idempotency-key': 'rotated-envelope-1',
        },
      );
      expect(failed.status).toBe(503);
    } finally {
      failScheduling = false;
    }
    await workerEnv.DB.prepare(
      `UPDATE admin_idempotency_record SET retry_payload = 'unreadable'
       WHERE key = 'rotated-envelope-1'`,
    ).run();

    const invalid = await postWithCookie(
      path,
      {},
      cookie,
      {},
      {
        'idempotency-key': 'rotated-envelope-1',
      },
    );
    expect(invalid.status).toBe(500);
    const recovered = await postWithCookie(
      path,
      {},
      cookie,
      {},
      {
        'idempotency-key': 'rotated-envelope-1',
      },
    );
    expect(recovered.status).toBe(202);
  });

  it('stores the stable route template rather than the raw request pathname', async () => {
    const { cookie, adminId } = await bootstrapVerifiedAdmin('template-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'Template Reader',
      'template-reader@example.com',
      cookie,
    );
    const res = await postWithCookie(
      `/v1/admin/users/${readerId}/email-verification/messages`,
      {},
      cookie,
      {},
      { 'idempotency-key': 'template-1' },
    );
    expect(res.status).toBe(202);

    const record = await workerEnv.DB.prepare(
      `SELECT normalized_path FROM admin_idempotency_record
       WHERE actor_id = ? AND key = ? AND target_id = ?`,
    )
      .bind(adminId, 'template-1', readerId)
      .first<{ normalized_path: string }>();
    expect(record).toEqual({ normalized_path: READER_EMAIL_VERIFICATION_MESSAGE_PATH });
    expect(record?.normalized_path).not.toContain(readerId);
  });

  it('allows only one concurrent force-verification CAS winner', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('cas-admin@example.com');
    const register = await post('/v1/auth/register', {
      name: 'CAS Reader',
      email: 'cas-reader@example.com',
      password: 'Correct-horse-41',
    });
    expect(register.status).toBe(201);
    const usersRes = await get('/v1/admin/users?limit=25&offset=0', { cookie });
    const users = (await usersRes.json()) as { items: { id: string; email: string }[] };
    const reader = users.items.find((item) => item.email === 'cas-reader@example.com');
    expect(reader).toBeDefined();
    if (reader === undefined) throw new Error('Expected the CAS Reader.');
    const detail = await get(`/v1/admin/users/${reader.id}`, { cookie });
    const detailBody = (await detail.json()) as { revision: number };
    const path = `/v1/admin/users/${reader.id}/email-verification`;
    const results = await Promise.all([
      putWithCookie(path, cookie, { 'if-match': `"${String(detailBody.revision)}"` }),
      putWithCookie(path, cookie, { 'if-match': `"${String(detailBody.revision)}"` }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 412]);
    const lifecycle = await workerEnv.DB.prepare(
      `SELECT COUNT(*) AS count FROM identity_event
       WHERE subject_id = ? AND type = 'email-verified'`,
    )
      .bind(reader.id)
      .first<{ count: number }>();
    expect(lifecycle?.count).toBe(1);
  });

  it('serializes force verification against a pending verification message', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('force-message-race-admin@example.com');
    const readerId = await registerUnverifiedReader(
      'Force Message Race Reader',
      'force-message-race-reader@example.com',
      cookie,
    );
    const path = `/v1/admin/users/${readerId}`;
    const messagesBeforeRace = mailer.sent.filter(
      (entry) => entry.to === 'force-message-race-reader@example.com',
    ).length;

    const [forced, message] = await Promise.all([
      putWithCookie(`${path}/email-verification`, cookie, { 'if-match': '"1"' }),
      postWithCookie(
        `${path}/email-verification/messages`,
        {},
        cookie,
        {},
        { 'idempotency-key': 'force-message-race-1' },
      ),
    ]);

    expect([
      [200, 409],
      [412, 202],
    ]).toContainEqual([forced.status, message.status]);
    expect(
      mailer.sent.filter((entry) => entry.to === 'force-message-race-reader@example.com'),
    ).toHaveLength(messagesBeforeRace + (forced.status === 200 ? 0 : 1));
  });

  it('allows only one concurrent message cooldown claimant', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('cooldown-race-admin@example.com');
    const register = await post('/v1/auth/register', {
      name: 'Cooldown Race Reader',
      email: 'cooldown-race-reader@example.com',
      password: 'Correct-horse-41',
    });
    expect(register.status).toBe(201);
    const usersRes = await get('/v1/admin/users?limit=25&offset=0', { cookie });
    const users = (await usersRes.json()) as { items: { id: string; email: string }[] };
    const reader = users.items.find((item) => item.email === 'cooldown-race-reader@example.com');
    expect(reader).toBeDefined();
    if (reader === undefined) throw new Error('Expected the cooldown race Reader.');
    const path = `/v1/admin/users/${reader.id}/email-verification/messages`;
    const results = await Promise.all([
      postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'cooldown-race-1' }),
      postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'cooldown-race-2' }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([202, 429]);
  });

  it('replays an accepted idempotent response after the Reader disappears', async () => {
    const { cookie } = await bootstrapVerifiedAdmin('replay-admin@example.com');
    const register = await post('/v1/auth/register', {
      name: 'Replay Reader',
      email: 'replay-reader@example.com',
      password: 'Correct-horse-41',
    });
    expect(register.status).toBe(201);
    const usersRes = await get('/v1/admin/users?limit=25&offset=0', { cookie });
    const users = (await usersRes.json()) as { items: { id: string; email: string }[] };
    const reader = users.items.find((item) => item.email === 'replay-reader@example.com');
    expect(reader).toBeDefined();
    if (reader === undefined) throw new Error('Expected the replay Reader.');
    const path = `/v1/admin/users/${reader.id}/email-verification/messages`;
    const first = await postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'replay-1' });
    expect(first.status).toBe(202);
    const firstBody = await first.json();
    await workerEnv.DB.prepare('DELETE FROM "user" WHERE id = ?').bind(reader.id).run();
    const replay = await postWithCookie(path, {}, cookie, {}, { 'idempotency-key': 'replay-1' });
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(firstBody);
  });

  it('records absent subjects as null for missing Readers and disabled Administrators', async () => {
    const { cookie, adminId } = await bootstrapVerifiedAdmin('audit-admin@example.com');
    const missing = await postWithCookie(
      '/v1/admin/users/missing-reader/email-verification/messages',
      {},
      cookie,
      {},
      { 'idempotency-key': 'missing-reader-1' },
    );
    expect(missing.status).toBe(404);
    const missingEvent = await workerEnv.DB.prepare(
      `SELECT subject_realm, subject_id FROM identity_event
       WHERE type = 'email-verification-attempt' ORDER BY occurred_at DESC LIMIT 1`,
    ).first<{ subject_realm: string | null; subject_id: string | null }>();
    expect(missingEvent).toEqual({ subject_realm: null, subject_id: null });

    await workerEnv.DB.prepare(
      `INSERT INTO administrator_access_state (user_id, state, revision, updated_at)
       VALUES (?, 'disabled', 1, ?)`,
    )
      .bind(adminId, Date.now())
      .run();
    const disabledState = await workerEnv.DB.prepare(
      'SELECT state FROM administrator_access_state WHERE user_id = ?',
    )
      .bind(adminId)
      .first<{ state: string }>();
    expect(disabledState).toEqual({ state: 'disabled' });
    const disabled = await postWithCookie(
      '/v1/admin/users/arbitrary-reader/email-verification/messages',
      {},
      cookie,
      {},
      { 'idempotency-key': 'disabled-admin-1' },
    );
    expect(disabled.status).toBe(403);
    const disabledEvent = await workerEnv.DB.prepare(
      `SELECT subject_realm, subject_id FROM identity_event
       WHERE problem_code = 'administrator-disabled' ORDER BY occurred_at DESC LIMIT 1`,
    ).first<{ subject_realm: string | null; subject_id: string | null }>();
    expect(disabledEvent).toEqual({ subject_realm: null, subject_id: null });

    await workerEnv.DB.prepare(
      `UPDATE administrator_access_state SET state = 'active' WHERE user_id = ?`,
    )
      .bind(adminId)
      .run();
    const runtime = createIdentityRuntime({
      env: testEnv(),
      requestUrl:
        'https://service.example/v1/admin/users/arbitrary-reader/email-verification/messages',
      executionContext: { waitUntil: () => undefined },
      authMailer: mailer,
    });
    const administration = runtime.administration();
    vi.spyOn(administration.api, 'userHasPermission').mockResolvedValue({
      success: false,
      error: null,
    });
    vi.spyOn(runtime, 'administration').mockReturnValue(administration);
    const forbidden = await requestReaderMessage({
      db: workerEnv.DB,
      runtime,
      administratorId: adminId,
      readerId: 'arbitrary-reader',
      kind: 'email-verification',
      headers: new Headers(),
      idempotencyKey: 'forbidden-admin-1',
      body: {},
      normalizedPath: READER_EMAIL_VERIFICATION_MESSAGE_PATH,
      instancePath: '/v1/admin/users/arbitrary-reader/email-verification/messages',
      requestId: 'forbidden-request',
    });
    expect(forbidden.kind).toBe('forbidden');
    const forbiddenEvent = await workerEnv.DB.prepare(
      `SELECT subject_realm, subject_id FROM identity_event
       WHERE problem_code = 'forbidden' ORDER BY occurred_at DESC LIMIT 1`,
    ).first<{ subject_realm: string | null; subject_id: string | null }>();
    expect(forbiddenEvent).toEqual({ subject_realm: null, subject_id: null });
  });

  it('returns a scheduling failure synchronously and retries the same idempotency key', async () => {
    const { cookie, adminId } = await bootstrapVerifiedAdmin('failure-admin@example.com');
    const register = await post('/v1/auth/register', {
      name: 'Failure Reader',
      email: 'failure-reader@example.com',
      password: 'Correct-horse-41',
    });
    expect(register.status).toBe(201);
    const usersRes = await get('/v1/admin/users?limit=25&offset=0', { cookie });
    const users = (await usersRes.json()) as { items: { id: string; email: string }[] };
    const reader = users.items.find((item) => item.email === 'failure-reader@example.com');
    expect(reader).toBeDefined();
    if (reader === undefined) throw new Error('Expected the failure Reader.');
    const path = `/v1/admin/users/${reader.id}/email-verification/messages`;
    const request = {
      db: workerEnv.DB,
      administratorId: adminId,
      readerId: reader.id,
      kind: 'email-verification' as const,
      headers: new Headers({ cookie }),
      idempotencyKey: 'failure-1',
      body: {},
      normalizedPath: READER_EMAIL_VERIFICATION_MESSAGE_PATH,
      instancePath: path,
      requestId: 'failure-request',
    };
    const failingRuntime = createIdentityRuntime({
      env: testEnv(),
      requestUrl: `https://service.example${path}`,
      executionContext: {
        waitUntil: () => {
          throw new Error('scheduler failed');
        },
      },
      authMailer: mailer,
    });
    const failingAdministration = failingRuntime.administration();
    vi.spyOn(failingAdministration.api, 'userHasPermission').mockResolvedValue({
      success: true,
      error: null,
    });
    vi.spyOn(failingRuntime, 'administration').mockReturnValue(failingAdministration);
    const messagesBeforeFailure = mailer.sent.length;
    const first = await requestReaderMessage({ ...request, runtime: failingRuntime });
    expect(first.kind).toBe('delivery-scheduling-failed');
    expect(mailer.sent).toHaveLength(messagesBeforeFailure);
    const stored = await workerEnv.DB.prepare(
      `SELECT response_status FROM admin_idempotency_record WHERE actor_id = ? AND key = ?`,
    )
      .bind(adminId, 'failure-1')
      .first<{ response_status: number }>();
    expect(stored?.response_status).toBe(503);
    const failedWorkflow = await workerEnv.DB.prepare(
      `SELECT retry_payload FROM admin_idempotency_record WHERE actor_id = ? AND key = ?`,
    )
      .bind(adminId, 'failure-1')
      .first<{ retry_payload: string | null }>();
    expect(failedWorkflow?.retry_payload).toMatch(/^v1\./);
    const guardBeforeRetry = await workerEnv.DB.prepare(
      `SELECT token_digest FROM email_verification_token WHERE target_email = ?`,
    )
      .bind('failure-reader@example.com')
      .first<{ token_digest: string }>();
    expect(guardBeforeRetry).not.toBeNull();
    const retryRuntime = createIdentityRuntime({
      env: testEnv(),
      requestUrl: `https://service.example${path}`,
      executionContext: { waitUntil: () => undefined },
      authMailer: mailer,
    });
    const retryAdministration = retryRuntime.administration();
    vi.spyOn(retryAdministration.api, 'userHasPermission').mockResolvedValue({
      success: true,
      error: null,
    });
    vi.spyOn(retryRuntime, 'administration').mockReturnValue(retryAdministration);
    const retry = await requestReaderMessage({ ...request, runtime: retryRuntime });
    expect(retry.kind).toBe('accepted');
    expect(mailer.sent).toHaveLength(messagesBeforeFailure + 1);
    const deliveredToken = tokenFromLastVerificationMessage();
    expect(await tokenDigest(deliveredToken)).toBe(guardBeforeRetry?.token_digest);
    expect(failedWorkflow?.retry_payload).not.toContain(deliveredToken);
    expect(failedWorkflow?.retry_payload).not.toContain('failure-reader@example.com');
    const guardAfterRetry = await workerEnv.DB.prepare(
      `SELECT token_digest FROM email_verification_token WHERE target_email = ?`,
    )
      .bind('failure-reader@example.com')
      .first<{ token_digest: string }>();
    expect(guardAfterRetry).toEqual(guardBeforeRetry);
    const scheduledWorkflow = await workerEnv.DB.prepare(
      `SELECT retry_payload FROM admin_idempotency_record WHERE actor_id = ? AND key = ?`,
    )
      .bind(adminId, 'failure-1')
      .first<{ retry_payload: string | null }>();
    expect(scheduledWorkflow?.retry_payload).toBeNull();

    const secondRegister = await post('/v1/auth/register', {
      name: 'Disappearing Failure Reader',
      email: 'disappearing-failure-reader@example.com',
      password: 'Correct-horse-41',
    });
    expect(secondRegister.status).toBe(201);
    const refreshedUsers = await get('/v1/admin/users?limit=25&offset=0', { cookie });
    const refreshedBody = (await refreshedUsers.json()) as {
      items: { id: string; email: string }[];
    };
    const disappearing = refreshedBody.items.find(
      (item) => item.email === 'disappearing-failure-reader@example.com',
    );
    expect(disappearing).toBeDefined();
    if (disappearing === undefined) throw new Error('Expected the disappearing Reader.');
    const disappearingRequest = {
      ...request,
      readerId: disappearing.id,
      idempotencyKey: 'failure-disappearing-1',
      instancePath: `/v1/admin/users/${disappearing.id}/email-verification/messages`,
    };
    const failedDisappearing = await requestReaderMessage({
      ...disappearingRequest,
      runtime: failingRuntime,
    });
    expect(failedDisappearing.kind).toBe('delivery-scheduling-failed');
    await workerEnv.DB.prepare('DELETE FROM "user" WHERE id = ?').bind(disappearing.id).run();
    const replayAfterDelete = await requestReaderMessage({
      ...disappearingRequest,
      runtime: retryRuntime,
    });
    expect(replayAfterDelete.kind).toBe('delivery-scheduling-failed');
  });

  it('keeps Event Ledger subject columns nullable for absent subjects', async () => {
    const columns = await workerEnv.DB.prepare('PRAGMA table_info(identity_event)').all<{
      name: string;
      notnull: number;
    }>();
    const subjectId = columns.results.find((column) => column.name === 'subject_id');
    const subjectRealm = columns.results.find((column) => column.name === 'subject_realm');
    expect(subjectId?.notnull).toBe(0);
    expect(subjectRealm?.notnull).toBe(0);
  });
});

describe('GET /v1/admin/users/{userId}/activity', () => {
  it('returns allowlisted successful lifecycle events newest-first with an opaque cursor', async () => {
    const { cookie, adminId } = await bootstrapVerifiedAdmin();
    const { userId } = await verifiedRegularCookie('activity-target@example.com');
    const insert = workerEnv.DB.prepare(
      `INSERT INTO identity_event
       (id, version, type, occurred_at, actor_realm, actor_id, subject_realm, subject_id,
        result, request_id, problem_code, metadata)
       VALUES (?, 1, ?, ?, 'administrator', ?, 'reader', ?, ?, ?, ?, ?)`,
    );
    await workerEnv.DB.batch([
      insert.bind(
        'event-1',
        'email-verification-requested',
        1_700_000_001_000,
        adminId,
        userId,
        'success',
        'request-1',
        null,
        JSON.stringify({ token: 'never-project-me' }),
      ),
      insert.bind(
        'event-2',
        'password-recovery-requested',
        1_700_000_002_000,
        adminId,
        userId,
        'success',
        'request-2',
        null,
        JSON.stringify({ ip: '192.0.2.1' }),
      ),
      insert.bind(
        'event-3',
        'access-rehabilitated',
        1_700_000_003_000,
        adminId,
        userId,
        'success',
        'request-3',
        null,
        JSON.stringify({ userAgent: 'secret' }),
      ),
      insert.bind(
        'routine-login',
        'login',
        1_700_000_004_000,
        adminId,
        userId,
        'success',
        'request-4',
        null,
        null,
      ),
      insert.bind(
        'failed-event',
        'email-changed',
        1_700_000_005_000,
        adminId,
        userId,
        'failure',
        'request-5',
        'conflict',
        null,
      ),
    ]);

    const first = await get(`/v1/admin/users/${encodeURIComponent(userId)}/activity?limit=2`, {
      cookie,
    });
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    const firstBody = (await first.json()) as {
      items: Record<string, unknown>[];
      nextCursor: string | null;
    };
    expect(firstBody.items.map((event) => event.id)).toEqual(['event-3', 'event-2']);
    expect(firstBody.nextCursor).toEqual(expect.any(String));
    expect(JSON.stringify(firstBody)).not.toMatch(/token|192\.0\.2\.1|userAgent|request-/i);

    const second = await get(
      `/v1/admin/users/${encodeURIComponent(userId)}/activity?limit=2&cursor=${encodeURIComponent(firstBody.nextCursor ?? '')}`,
      { cookie },
    );
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      items: Record<string, unknown>[];
      nextCursor: string | null;
    };
    expect(secondBody.items.map((event) => event.id)).toEqual(['event-1']);
    expect(secondBody.nextCursor).toBeNull();
  });

  it('is empty for existing history and validates cursor and maximum page size privately', async () => {
    const { cookie } = await bootstrapVerifiedAdmin();
    const { userId } = await verifiedRegularCookie('empty-activity@example.com');

    const empty = await get(`/v1/admin/users/${encodeURIComponent(userId)}/activity`, { cookie });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ items: [], nextCursor: null });

    for (const suffix of ['?limit=51', '?cursor=not-a-cursor']) {
      const invalid = await get(`/v1/admin/users/${encodeURIComponent(userId)}/activity${suffix}`, {
        cookie,
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ code: 'bad-request' });
      expect(invalid.headers.get('cache-control')).toBe('private, no-store');
    }
  });
});

describe('administrative lifecycle persistence foundation', () => {
  it('provides revision defaults, scoped reservations and 24-hour idempotency expiry', async () => {
    const { adminId } = await bootstrapVerifiedAdmin();
    const { userId } = await verifiedRegularCookie('foundation@example.com');
    const now = 1_700_000_000_000;
    await workerEnv.DB.batch([
      workerEnv.DB.prepare(
        'INSERT INTO reader_access_state (user_id, updated_at) VALUES (?, ?)',
      ).bind(userId, now),
      workerEnv.DB.prepare(
        'INSERT INTO administrator_access_state (user_id, updated_at) VALUES (?, ?)',
      ).bind(adminId, now),
      workerEnv.DB.prepare(
        `INSERT INTO identity_reservation
           (id, kind, realm, normalized_value, subject_id, workflow_id, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        'reservation-1',
        'email',
        'reader',
        'future@example.com',
        userId,
        'workflow-1',
        now,
        now + 1,
      ),
      workerEnv.DB.prepare(
        `INSERT INTO admin_idempotency_record
           (id, actor_id, key, method, normalized_path, target_id, body_hash, response_status,
            response_body, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        'idempotency-1',
        adminId,
        'retry-key',
        'POST',
        '/v1/admin/users/:userId/email-changes',
        userId,
        'body-hash',
        201,
        '{}',
        now,
        now + 86_400_000,
      ),
    ]);

    const readerState = await workerEnv.DB.prepare(
      'SELECT state, revision FROM reader_access_state WHERE user_id = ?',
    )
      .bind(userId)
      .first();
    const administratorState = await workerEnv.DB.prepare(
      'SELECT state, revision FROM administrator_access_state WHERE user_id = ?',
    )
      .bind(adminId)
      .first();
    expect(readerState).toEqual({ state: 'active', revision: 1 });
    expect(administratorState).toEqual({ state: 'active', revision: 1 });
    const idempotency = await workerEnv.DB.prepare(
      'SELECT expires_at - created_at AS retention FROM admin_idempotency_record WHERE id = ?',
    )
      .bind('idempotency-1')
      .first();
    expect(idempotency).toEqual({ retention: 86_400_000 });
  });
});

describe('GET /v1/admin/users/{userId}/account-details', () => {
  it('lets an authorized administrator inspect another User’s optional details', async () => {
    const { cookie: adminCookie } = await bootstrapVerifiedAdmin();
    const { userId } = await verifiedRegularCookie('account-details-target@example.com');

    const res = await get(`/v1/admin/users/${encodeURIComponent(userId)}/account-details`, {
      cookie: adminCookie,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({
      firstName: null,
      lastName: null,
      birthDate: null,
      phone: null,
      image: null,
    });
  });

  it('authorizes before target lookup and returns not-found only to an Administrator', async () => {
    const { cookie: adminCookie } = await bootstrapVerifiedAdmin();
    const { cookie: userCookie, userId } = await verifiedRegularCookie(
      'account-details-reader@example.com',
    );
    const path = '/v1/admin/users/no-such-user-248/account-details';
    const existingPath = `/v1/admin/users/${encodeURIComponent(userId)}/account-details`;

    const anonymous = await get(path);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ code: 'unauthenticated' });

    const ordinaryExisting = await get(existingPath, { cookie: userCookie });
    const ordinaryMissing = await get(path, { cookie: userCookie });
    expect(ordinaryExisting.status).toBe(403);
    expect(ordinaryMissing.status).toBe(403);
    expect(await ordinaryExisting.json()).toMatchObject({ code: 'forbidden' });
    expect(await ordinaryMissing.json()).toMatchObject({ code: 'forbidden' });

    const administrator = await get(path, { cookie: adminCookie });
    expect(administrator.status).toBe(404);
    expect(await administrator.json()).toMatchObject({ code: 'not-found' });
  });
});

describe('PATCH /v1/admin/users/{userId}/account-details', () => {
  it('updates only validated Account Details and keeps failed requests atomic', async () => {
    const { cookie: adminCookie } = await bootstrapVerifiedAdmin();
    const { cookie: userCookie, userId } = await verifiedRegularCookie(
      'account-details-patch@example.com',
    );
    const path = `/v1/admin/users/${encodeURIComponent(userId)}/account-details`;

    const updated = await patchWithCookie(
      path,
      {
        firstName: '  Ada  ',
        lastName: '',
        birthDate: '2000-02-29',
        phone: '  ',
        image: 'https://images.example.test/ada.png',
      },
      adminCookie,
    );
    expect(updated.status).toBe(200);
    expect(updated.headers.get('cache-control')).toBe('private, no-store');
    expect(await updated.json()).toEqual({
      firstName: 'Ada',
      lastName: null,
      birthDate: '2000-02-29',
      phone: null,
      image: 'https://images.example.test/ada.png',
    });

    const invalidDate = await patchWithCookie(
      path,
      { lastName: 'Lovelace', birthDate: '1900-02-29' },
      adminCookie,
    );
    expect(invalidDate.status).toBe(400);
    expect(invalidDate.headers.get('content-type')).toContain('application/problem+json');
    expect(await invalidDate.json()).toMatchObject({ code: 'bad-request' });

    const malicious = await patchWithCookie(
      path,
      {
        firstName: 'Injected',
        email: 'attacker@example.test',
        emailVerified: false,
        role: 'admin',
        banned: true,
        banReason: 'forged',
        banExpires: 1,
        name: 'Injected technical name',
        password: 'replace-password',
        session: { token: 'forged-session' },
        arbitraryField: 'unexpected',
      },
      adminCookie,
    );
    expect(malicious.status).toBe(400);
    expect(await malicious.json()).toMatchObject({ code: 'bad-request', status: 400 });

    const genericEngineRouter = await postWithCookie(
      '/api/auth/admin/update-user',
      { userId, data: { role: 'admin' } },
      adminCookie,
    );
    expect(genericEngineRouter.status).toBe(404);

    const ordinaryUserWrite = await patchWithCookie(path, { firstName: 'Not allowed' }, userCookie);
    expect(ordinaryUserWrite.status).toBe(403);
    expect(await ordinaryUserWrite.json()).toMatchObject({ code: 'forbidden' });

    const anonymousWrite = await patchWithCookie(path, { firstName: 'Not allowed' }, null);
    expect(anonymousWrite.status).toBe(401);
    expect(await anonymousWrite.json()).toMatchObject({ code: 'unauthenticated' });

    const noTargetWrite = await patchWithCookie(
      '/v1/admin/users/no-such-user-248/account-details',
      { firstName: 'Not allowed' },
      userCookie,
    );
    expect(noTargetWrite.status).toBe(403);
    expect(await noTargetWrite.json()).toMatchObject({ code: 'forbidden' });

    const afterFailures = await get(path, { cookie: adminCookie });
    expect(afterFailures.status).toBe(200);
    expect(await afterFailures.json()).toEqual({
      firstName: 'Ada',
      lastName: null,
      birthDate: '2000-02-29',
      phone: null,
      image: 'https://images.example.test/ada.png',
    });
    expect((await get('/v1/admin/users', { cookie: adminCookie })).status).toBe(200);
  });

  it('rejects anonymous, ordinary and unknown-target writes without exposing target existence', async () => {
    const { cookie: adminCookie } = await bootstrapVerifiedAdmin();
    const { cookie: userCookie, userId } = await verifiedRegularCookie(
      'account-details-denied@example.com',
    );
    const existingPath = `/v1/admin/users/${encodeURIComponent(userId)}/account-details`;
    const missingPath = '/v1/admin/users/no-such-user-248/account-details';

    const anonymous = await patchWithCookie(existingPath, { firstName: 'Intruder' }, null);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ code: 'unauthenticated' });

    const ordinaryExisting = await patchWithCookie(
      existingPath,
      { firstName: 'Intruder' },
      userCookie,
    );
    const ordinaryMissing = await patchWithCookie(
      missingPath,
      { firstName: 'Intruder' },
      userCookie,
    );
    expect(ordinaryExisting.status).toBe(403);
    expect(ordinaryMissing.status).toBe(403);
    expect(await ordinaryExisting.json()).toMatchObject({ code: 'forbidden' });
    expect(await ordinaryMissing.json()).toMatchObject({ code: 'forbidden' });

    const adminMissing = await patchWithCookie(
      missingPath,
      { firstName: 'Missing target' },
      adminCookie,
    );
    expect(adminMissing.status).toBe(404);
    expect(await adminMissing.json()).toMatchObject({ code: 'not-found' });
    expect((await get(existingPath, { cookie: adminCookie })).status).toBe(200);
  });
});
