import { applyD1Migrations, env } from 'cloudflare:test';
import type { D1Migration } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import type { Env } from '../../env.js';
import { InMemoryAuthMailer } from './mailer.js';
import { digestVerificationToken } from './verification-token.js';

const workerEnv = env;
const testMigrations = env.TEST_MIGRATIONS as D1Migration[];
const serviceKey = 'synthetic-service-key-for-tests-only-0001';
const destination = 'https://sandbox.example.test/v1/operations/first-administrator';
const mailer = new InMemoryAuthMailer();
const app = createApp({ authMailer: mailer });
const executionContext = {
  waitUntil: (task: Promise<unknown>) => {
    void task;
  },
  passThroughOnException: () => undefined,
  props: {},
};

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: workerEnv.DB,
    ENVIRONMENT: 'test',
    AUTH_REGISTRATION_ENABLED: 'true',
    AUTH_EMAIL_PASSWORD_ENABLED: 'true',
    AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
    SERVICE_KEY: serviceKey,
    FIRST_ADMINISTRATOR_DESTINATION: destination,
    ...overrides,
  };
}

const validBody = {
  email: 'first-admin@example.com',
  name: 'First Admin',
  password: 'Correct-horse-41',
  passwordConfirmation: 'Correct-horse-41',
  emailAttestation: true,
} as const;

async function createFirstAdministrator(
  body: unknown = validBody,
  options: {
    readonly key?: string;
    readonly env?: Partial<Env>;
    readonly url?: string;
    readonly authorization?: string | null;
  } = {},
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.authorization !== null) {
    headers.authorization = options.authorization ?? `Bearer ${options.key ?? serviceKey}`;
  }
  return app.request(
    options.url ?? destination,
    { method: 'POST', headers, body: JSON.stringify(body) },
    testEnv(options.env),
    executionContext,
  );
}

async function loginAdministrator(email: string, password: string): Promise<Response> {
  return app.request(
    '/v1/admin/auth/login',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    },
    testEnv(),
    executionContext,
  );
}

function sessionCookieFrom(response: Response): string {
  const pair = response.headers.get('set-cookie')?.split(';')[0]?.trim();
  if (pair === undefined || pair.length === 0) throw new Error('Expected an Administrator cookie.');
  return pair;
}

async function seedAdministrator(input: {
  readonly id: string;
  readonly email: string;
  readonly state?: 'active' | 'disabled';
}): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const statements = [
    workerEnv.DB.prepare(
      `INSERT INTO admin_user
       (id, name, email, email_verified, created_at, updated_at, role, banned)
       VALUES (?, ?, ?, 1, ?, ?, 'admin', 0)`,
    ).bind(input.id, input.email, input.email, now, now),
    workerEnv.DB.prepare(
      `INSERT INTO admin_account
       (id, account_id, provider_id, user_id, password, created_at, updated_at)
       VALUES (?, ?, 'credential', ?, 'seeded-hash', ?, ?)`,
    ).bind(`account-${input.id}`, input.id, input.id, now, now),
  ];
  if (input.state !== undefined) {
    statements.push(
      workerEnv.DB.prepare(
        `INSERT INTO administrator_access_state (user_id, state, revision, updated_at)
         VALUES (?, ?, 1, ?)`,
      ).bind(input.id, input.state, Date.now()),
    );
  }
  await workerEnv.DB.batch(statements);
}

async function seedPendingInitialInvitation(token: string): Promise<string> {
  const now = Date.now();
  const invitationId = crypto.randomUUID();
  await workerEnv.DB.batch([
    workerEnv.DB.prepare(
      `INSERT INTO administrator_initial_invitation
       (id, state, invitation_id, claim_token, claim_expires_at, created_at, completed_at)
       VALUES (1, 'pending', ?, 'delivered', NULL, ?, NULL)`,
    ).bind(invitationId, now),
    workerEnv.DB.prepare(
      `INSERT INTO admin_bootstrap_guard
       (id, owner_nonce, expires_at, completed_at, provisional_user_id, winner_user_id, verification_status)
       VALUES (1, 'initial-invitation-closed', ?, NULL, NULL, NULL, 'invitation-pending')`,
    ).bind(now),
    workerEnv.DB.prepare(
      `INSERT INTO administrator_invitation
       (id, email, normalized_email, token_digest, state, revision, expires_at, cooldown_until,
        sealed_payload, claim_token, claim_expires_at, created_by, created_at, updated_at)
       VALUES (?, 'previous-invitation@example.com', 'previous-invitation@example.com', ?,
        'pending', 1, ?, ?, NULL, 'delivered', NULL, 'seeded-operator', ?, ?)`,
    ).bind(invitationId, await digestVerificationToken(token), now + 86_400_000, now, now, now),
  ]);
  return invitationId;
}

describe('service-key first Administrator creation', () => {
  it('creates the first Administrator directly, records the service attestation audit and allows real login', async () => {
    const created = await createFirstAdministrator();
    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toContain('no-store');
    const createdBody = (await created.json()) as {
      id: string;
      email: string;
      emailVerified: boolean;
    };
    expect(createdBody).toMatchObject({
      email: 'first-admin@example.com',
      emailVerified: true,
    });
    expect(JSON.stringify(createdBody)).not.toContain(serviceKey);
    expect(JSON.stringify(createdBody)).not.toContain(validBody.password);

    const stored = await workerEnv.DB.prepare(
      `SELECT name, email_verified, role FROM admin_user WHERE id = ?`,
    )
      .bind(createdBody.id)
      .first<{ name: string; email_verified: number; role: string }>();
    expect(stored).toEqual({ name: 'First Admin', email_verified: 1, role: 'admin' });

    const credential = await workerEnv.DB.prepare(
      `SELECT provider_id, password FROM admin_account WHERE user_id = ? AND provider_id = 'credential'`,
    )
      .bind(createdBody.id)
      .first<{ provider_id: string; password: string | null }>();
    expect(credential?.provider_id).toBe('credential');
    expect(credential?.password).not.toBeNull();
    expect(credential?.password).not.toContain(validBody.password);

    // The operator attestation mints no mailbox-verification token or workflow.
    expect(
      await workerEnv.DB.prepare(
        `SELECT count(*) AS total FROM admin_email_verification_token WHERE target_email = 'first-admin@example.com'`,
      ).first(),
    ).toEqual({ total: 0 });
    expect(mailer.sent.filter((message) => message.to === 'first-admin@example.com')).toEqual([]);

    const audit = await workerEnv.DB.prepare(
      `SELECT actor_realm, actor_id, subject_realm, subject_id, metadata
       FROM identity_event WHERE type = 'administrator-first-created'`,
    ).first<{
      actor_realm: string;
      actor_id: string;
      subject_realm: string;
      subject_id: string;
      metadata: string;
    }>();
    expect(audit?.actor_realm).toBe('operator');
    expect(audit?.actor_id).not.toBe(serviceKey);
    expect(audit?.subject_realm).toBe('administrator');
    expect(audit?.subject_id).toBe(createdBody.id);
    expect(JSON.parse(audit?.metadata ?? '{}')).toMatchObject({
      emailAttestation: 'operator-service-key',
    });
    expect(audit?.metadata).not.toContain(serviceKey);

    expect(
      await workerEnv.DB.prepare(
        'SELECT state FROM administrator_initial_invitation WHERE id = 1',
      ).first(),
    ).toEqual({ state: 'completed' });

    const login = await loginAdministrator('first-admin@example.com', 'Correct-horse-41');
    expect(login.status).toBe(200);

    const second = await createFirstAdministrator({ ...validBody, email: 'second@example.com' });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: 'admin-already-bootstrapped' });
    expect(await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first()).toEqual({
      total: 1,
    });
  });

  it('canonicalizes a mixed-case email so the created Administrator can actually sign in', async () => {
    const created = await createFirstAdministrator({
      ...validBody,
      email: 'First-Admin@Example.COM',
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { id: string; email: string };
    expect(createdBody.email).toBe('first-admin@example.com');

    const stored = await workerEnv.DB.prepare(`SELECT email FROM admin_user WHERE id = ?`)
      .bind(createdBody.id)
      .first<{ email: string }>();
    expect(stored?.email).toBe('first-admin@example.com');

    // Better Auth resolves sign-in with a lowercased exact lookup, so the
    // one-time slot must hold the canonical lowercase address.
    expect((await loginAdministrator('first-admin@example.com', 'Correct-horse-41')).status).toBe(
      200,
    );
    expect((await loginAdministrator('First-Admin@Example.COM', 'Correct-horse-41')).status).toBe(
      200,
    );
  });

  it('rejects missing, wrong, and other-environment keys without creating an account', async () => {
    const missing = await createFirstAdministrator(validBody, { authorization: null });
    expect(missing.status).toBe(403);
    expect(await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first()).toEqual({
      total: 0,
    });

    const wrong = await createFirstAdministrator(validBody, { key: 'not-the-configured-key' });
    expect(wrong.status).toBe(403);
    expect(
      JSON.stringify(
        await wrong
          .clone()
          .json()
          .catch(() => ({})),
      ),
    ).not.toContain('not-the-configured-key');

    // A key valid for another environment Worker is simply wrong here.
    const foreign = await createFirstAdministrator(validBody, {
      key: 'production-service-key-value',
    });
    expect(foreign.status).toBe(403);

    const malformed = await createFirstAdministrator(validBody, {
      authorization: 'Bearer',
    });
    expect(malformed.status).toBe(403);
    expect(await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first()).toEqual({
      total: 0,
    });
  });

  it('fails closed when SERVICE_KEY or the canonical destination is not configured', async () => {
    const noKey = await createFirstAdministrator(validBody, {
      env: { SERVICE_KEY: undefined },
    });
    expect(noKey.status).toBe(503);
    expect(await noKey.json()).toMatchObject({ code: 'service-unavailable' });

    const noDestination = await createFirstAdministrator(validBody, {
      env: { FIRST_ADMINISTRATOR_DESTINATION: undefined },
    });
    expect(noDestination.status).toBe(503);

    const local = await createFirstAdministrator(validBody, {
      env: { ENVIRONMENT: 'local' },
    });
    expect(local.status).toBe(503);
    expect(await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first()).toEqual({
      total: 0,
    });
  });

  it('rejects a correct key presented to a non-canonical or preview destination', async () => {
    const preview = await createFirstAdministrator(validBody, {
      url: 'https://preview-first-admin.sandbox.example.test/v1/operations/first-administrator',
    });
    expect(preview.status).toBe(403);

    const wrongPath = await createFirstAdministrator(validBody, {
      url: 'https://sandbox.example.test/v1/operations/administrator-invitation',
    });
    expect(wrongPath.status).toBe(404);

    expect(await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first()).toEqual({
      total: 0,
    });
  });

  it('enforces the fixed Administrator password policy and confirmation without partial state', async () => {
    const weak = await createFirstAdministrator({
      ...validBody,
      password: 'weak-password-1!',
      passwordConfirmation: 'weak-password-1!',
    });
    expect(weak.status).toBe(400);
    expect(await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first()).toEqual({
      total: 0,
    });

    const mismatch = await createFirstAdministrator({
      ...validBody,
      passwordConfirmation: 'Correct-horse-42',
    });
    expect(mismatch.status).toBe(400);

    const attestationMissing = await createFirstAdministrator({
      email: validBody.email,
      name: validBody.name,
      password: validBody.password,
      passwordConfirmation: validBody.passwordConfirmation,
    });
    expect(attestationMissing.status).toBe(400);

    const keyInBody = await createFirstAdministrator({ ...validBody, serviceKey });
    expect(keyInBody.status).toBe(400);
    expect(await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first()).toEqual({
      total: 0,
    });
  });

  it('admits exactly one creation under concurrency', async () => {
    const responses = await Promise.all([
      createFirstAdministrator(validBody),
      createFirstAdministrator({ ...validBody, email: 'racer@example.com' }),
      createFirstAdministrator({ ...validBody, email: 'third@example.com' }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409, 409]);
    expect(await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first()).toEqual({
      total: 1,
    });
    expect(
      await workerEnv.DB.prepare(
        `SELECT count(*) AS total FROM admin_account WHERE provider_id = 'credential'`,
      ).first(),
    ).toEqual({ total: 1 });
    expect(
      await workerEnv.DB.prepare(
        `SELECT count(*) AS total FROM administrator_initial_invitation WHERE state = 'completed'`,
      ).first(),
    ).toEqual({ total: 1 });
  });

  it('rejects when any Administrator already exists, including a disabled one', async () => {
    await seedAdministrator({
      id: 'disabled-admin',
      email: 'disabled-admin@example.com',
      state: 'disabled',
    });
    const response = await createFirstAdministrator();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'admin-already-bootstrapped' });
    expect(await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first()).toEqual({
      total: 1,
    });
  });

  it('rejects incompatible legacy bootstrap signals without creating an account', async () => {
    await workerEnv.DB.prepare(
      `INSERT INTO admin_bootstrap_guard (id, owner_nonce, expires_at, completed_at)
       VALUES (1, 'legacy-anonymous-bootstrap', 0, NULL)`,
    ).run();
    const conflicted = await createFirstAdministrator();
    expect(conflicted.status).toBe(409);
    expect(await conflicted.json()).toMatchObject({ code: 'admin-bootstrap-state-conflict' });
    expect(await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first()).toEqual({
      total: 0,
    });

    await workerEnv.DB.prepare('DELETE FROM admin_bootstrap_guard').run();
    await workerEnv.DB.prepare(
      `INSERT INTO admin_bootstrap_attempt (user_id, owner_nonce, state, created_at)
       VALUES ('provisional-1', 'legacy-nonce', 'pending', 0)`,
    ).run();
    const attempted = await createFirstAdministrator();
    expect(attempted.status).toBe(409);
    expect(await attempted.json()).toMatchObject({ code: 'admin-bootstrap-state-conflict' });
    expect(await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first()).toEqual({
      total: 0,
    });
  });

  it('atomically supersedes a pending initial invitation from the previous flow', async () => {
    const previousToken = 'synthetic-previous-initial-invitation-token';
    const invitationId = await seedPendingInitialInvitation(previousToken);

    const created = await createFirstAdministrator();
    expect(created.status).toBe(201);

    const invitation = await workerEnv.DB.prepare(
      `SELECT state, sealed_payload, claim_token FROM administrator_invitation WHERE id = ?`,
    )
      .bind(invitationId)
      .first<{ state: string; sealed_payload: string | null; claim_token: string | null }>();
    expect(invitation?.state).toBe('cancelled');
    expect(invitation?.sealed_payload).toBeNull();
    expect(invitation?.claim_token).not.toBe('delivered');

    const accepted = await app.request(
      '/v1/admin/auth/invitations/accept',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: previousToken,
          name: 'Previous Invitee',
          password: 'Correct-horse-41',
          passwordConfirmation: 'Correct-horse-41',
        }),
      },
      testEnv(),
      executionContext,
    );
    expect(accepted.status).toBe(404);
    expect(await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first()).toEqual({
      total: 1,
    });
  });

  it('rolls back account, credential, audit and closure when a write fails', async () => {
    await workerEnv.DB.prepare(
      `CREATE TRIGGER reject_first_administrator_event BEFORE INSERT ON identity_event
       WHEN NEW.type = 'administrator-first-created'
       BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END`,
    ).run();
    try {
      const failed = await createFirstAdministrator();
      expect(failed.status).toBe(500);
      expect(
        await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_user`).first(),
      ).toEqual({ total: 0 });
      expect(
        await workerEnv.DB.prepare(`SELECT count(*) AS total FROM admin_account`).first(),
      ).toEqual({ total: 0 });
      expect(
        await workerEnv.DB.prepare(
          `SELECT count(*) AS total FROM administrator_initial_invitation`,
        ).first(),
      ).toEqual({ total: 0 });
      expect(
        await workerEnv.DB.prepare(
          `SELECT count(*) AS total FROM identity_event WHERE type = 'administrator-first-created'`,
        ).first(),
      ).toEqual({ total: 0 });
    } finally {
      await workerEnv.DB.prepare('DROP TRIGGER IF EXISTS reject_first_administrator_event').run();
    }

    const retried = await createFirstAdministrator();
    expect(retried.status).toBe(201);
  });

  it('does not relax email verification for Readers or ordinary Administrator invitations', async () => {
    const created = await createFirstAdministrator();
    expect(created.status).toBe(201);

    // An unverified Reader in the same deployment still cannot sign in.
    const registered = await app.request(
      '/v1/auth/register',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Unverified Reader',
          email: 'unverified-reader@example.com',
          password: 'Correct-horse-43',
        }),
      },
      testEnv(),
      executionContext,
    );
    expect(registered.status).toBe(201);
    const readerLogin = await app.request(
      '/v1/auth/reader-session/login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'unverified-reader@example.com',
          password: 'Correct-horse-43',
        }),
      },
      testEnv(),
      executionContext,
    );
    expect(readerLogin.status).toBe(403);
    expect(await readerLogin.json()).toMatchObject({ code: 'email-verification-required' });

    // Ordinary panel invitations keep working after direct creation.
    const login = await loginAdministrator('first-admin@example.com', 'Correct-horse-41');
    expect(login.status).toBe(200);
    const cookie = sessionCookieFrom(login);
    const invitation = await app.request(
      '/v1/admin/administrator-invitations',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie,
          'idempotency-key': 'service-key-bootstrap-panel-invitation',
        },
        body: JSON.stringify({ email: 'second-admin@example.com' }),
      },
      testEnv(),
      executionContext,
    );
    expect(invitation.status).toBe(201);
    const token = new URL(mailer.sent.at(-1)?.url ?? 'https://invalid').searchParams.get('token');
    if (token === null) throw new Error('Expected panel invitation token.');
    const deniedBeforeAcceptance = await loginAdministrator(
      'second-admin@example.com',
      'Correct-horse-44',
    );
    expect(deniedBeforeAcceptance.status).toBe(401);

    const accepted = await app.request(
      '/v1/admin/auth/invitations/accept',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token,
          name: 'Second Admin',
          password: 'Correct-horse-44',
          passwordConfirmation: 'Correct-horse-44',
        }),
      },
      testEnv(),
      executionContext,
    );
    expect(accepted.status).toBe(201);
    const secondLogin = await loginAdministrator('second-admin@example.com', 'Correct-horse-44');
    expect(secondLogin.status).toBe(200);
  });

  it('projects the service creation to Administrator audit with an operator actor', async () => {
    const created = await createFirstAdministrator();
    expect(created.status).toBe(201);
    const login = await loginAdministrator('first-admin@example.com', 'Correct-horse-41');
    expect(login.status).toBe(200);
    const audit = await app.request(
      '/v1/admin/audit-events?action=administrator-first-created',
      { headers: { cookie: sessionCookieFrom(login) } },
      testEnv(),
      executionContext,
    );
    expect(audit.status).toBe(200);
    const payload = (await audit.json()) as {
      items: {
        type: string;
        actor: { realm: string; id?: string };
        subject: { realm: string } | null;
        metadata: Record<string, unknown> | null;
      }[];
    };
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0]).toMatchObject({
      type: 'administrator-first-created',
      actor: { realm: 'operator' },
      subject: { realm: 'administrator' },
      metadata: { emailAttestation: 'operator-service-key' },
    });
    expect(payload.items[0]?.actor.id).not.toBe(serviceKey);
    expect(JSON.stringify(payload)).not.toContain(serviceKey);
    expect(JSON.stringify(payload)).not.toContain(validBody.password);
  });
});

beforeAll(async () => {
  await applyD1Migrations(workerEnv.DB, testMigrations);
});

beforeEach(async () => {
  const db = workerEnv.DB;
  await db.batch([
    db.prepare('DELETE FROM administrator_initial_invitation'),
    db.prepare('DELETE FROM administrator_invitation'),
    db.prepare('DELETE FROM password_policy_override'),
    db.prepare('DELETE FROM identity_event'),
    db.prepare('DELETE FROM admin_idempotency_record'),
    db.prepare('DELETE FROM administrator_message_workflow'),
    db.prepare('DELETE FROM administrator_access_state'),
    db.prepare('DELETE FROM admin_session'),
    db.prepare('DELETE FROM admin_account'),
    db.prepare('DELETE FROM admin_verification'),
    db.prepare('DELETE FROM admin_email_verification_token'),
    db.prepare('DELETE FROM admin_user'),
    db.prepare('DELETE FROM admin_bootstrap_attempt'),
    db.prepare('DELETE FROM admin_bootstrap_guard'),
    db.prepare('DELETE FROM reader_access_state'),
    db.prepare('DELETE FROM session'),
    db.prepare('DELETE FROM account'),
    db.prepare('DELETE FROM verification'),
    db.prepare('DELETE FROM email_verification_token'),
    db.prepare('DELETE FROM user'),
  ]);
  mailer.clear();
});
