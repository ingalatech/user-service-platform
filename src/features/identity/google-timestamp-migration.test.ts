import { applyD1Migrations, env } from 'cloudflare:test';
import type { D1Migration } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import type { Env } from '../../env.js';
import { AdminReaderDetailSchema } from './contract.js';
import { InMemoryAuthMailer } from './mailer.js';
import { seedAndLoginFixtureAdministrator } from '../../../test/fixtures/administrator.js';

const db = env.DB;
const migrations = env.TEST_MIGRATIONS as D1Migration[];

const googleSignupUserId = 'timestamp-repair-google-signup';
const autoLinkedUserId = 'timestamp-repair-auto-link';
const unrelatedUserId = 'timestamp-repair-unrelated';
const previousWorkerSignupId = 'timestamp-previous-worker-signup';
const previousWorkerAutoLinkId = 'timestamp-previous-worker-auto-link';
const seconds = Math.floor(Date.now() / 1_000);
const milliseconds = seconds * 1_000;
const consumerOrigin = 'https://consumer.timestamp-fixture.test';
const mailer = new InMemoryAuthMailer();
const app = createApp({ authMailer: mailer });

function testEnv(): Env {
  return {
    DB: db,
    ENVIRONMENT: 'test',
    AUTH_REGISTRATION_ENABLED: 'true',
    AUTH_EMAIL_PASSWORD_ENABLED: 'true',
    AUTH_REQUIRE_EMAIL_VERIFICATION: 'true',
    AUTH_CONSUMER_ORIGINS: consumerOrigin,
  };
}

beforeAll(async () => {
  await applyD1Migrations(db, migrations);
});

beforeEach(async () => {
  await db.batch([
    db.prepare('DELETE FROM "admin_session"'),
    db.prepare('DELETE FROM "admin_account"'),
    db.prepare('DELETE FROM "admin_verification"'),
    db.prepare('DELETE FROM "admin_email_verification_token"'),
    db.prepare('DELETE FROM "admin_user"'),
    db.prepare('DELETE FROM "admin_bootstrap_attempt"'),
    db.prepare('DELETE FROM "admin_bootstrap_guard"'),
    db.prepare('DELETE FROM reader_google_login_attempt'),
    db.prepare('DELETE FROM identity_reservation'),
    db.prepare('DELETE FROM session'),
    db.prepare('DELETE FROM account'),
    db.prepare('DELETE FROM "user"'),
  ]);
});

async function seedHistoricalRows(): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role)
       VALUES (?, 'Google Signup', 'timestamp-signup@fixture.test', 1, ?, ?, NULL),
              (?, 'Google Auto Link', 'timestamp-auto-link@fixture.test', 1, ?, ?, NULL),
              (?, 'Unrelated Provider', 'timestamp-other@fixture.test', 1, ?, ?, NULL)`,
      )
      .bind(
        googleSignupUserId,
        milliseconds,
        milliseconds,
        autoLinkedUserId,
        seconds,
        seconds,
        unrelatedUserId,
        milliseconds,
        milliseconds,
      ),
    db
      .prepare(
        `INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
       VALUES ('a1e76524-5b3d-4e13-93b9-347bb9ade091', 'signup-sub', 'google', ?, ?, ?),
              ('a2e76524-5b3d-4e13-93b9-347bb9ade092', 'auto-link-sub', 'google', ?, ?, ?),
              ('a3e76524-5b3d-4e13-93b9-347bb9ade093', 'healthy-sub', 'google', ?, ?, ?),
              ('a4e76524-5b3d-4e13-93b9-347bb9ade094', 'other-sub', 'facebook', ?, ?, ?)`,
      )
      .bind(
        googleSignupUserId,
        milliseconds,
        milliseconds,
        autoLinkedUserId,
        milliseconds,
        milliseconds,
        autoLinkedUserId,
        seconds,
        seconds,
        unrelatedUserId,
        milliseconds,
        milliseconds,
      ),
    db
      .prepare(
        `INSERT INTO identity_reservation
       (id, kind, realm, normalized_value, subject_id, workflow_id, created_at, expires_at)
       VALUES ('timestamp-reservation', 'google-sub', 'reader', 'reserved-sub', ?,
         'active-workflow', ?, ?)`,
      )
      .bind(autoLinkedUserId, milliseconds, milliseconds + 60_000),
    db
      .prepare(
        `INSERT INTO reader_google_login_attempt
       (nonce_digest, browser_digest, expires_at, consumed_at)
       VALUES ('timestamp-login-attempt', 'timestamp-browser-digest', ?, NULL)`,
      )
      .bind(milliseconds + 300_000),
  ]);
}

async function writeWithPreviousWorkerUnits(): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role)
         VALUES (?, 'Previous Worker Signup', 'timestamp-old-signup@fixture.test', 1, ?, ?, NULL),
                (?, 'Previous Worker Auto Link', 'timestamp-old-link@fixture.test', 1, ?, ?, NULL)`,
      )
      .bind(
        previousWorkerSignupId,
        milliseconds,
        milliseconds,
        previousWorkerAutoLinkId,
        seconds,
        seconds,
      ),
    db
      .prepare(
        `INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at)
         VALUES ('a5e76524-5b3d-4e13-93b9-347bb9ade095', 'previous-worker-signup-sub',
           'google', ?, ?, ?),
                ('a6e76524-5b3d-4e13-93b9-347bb9ade096', 'previous-worker-auto-link-sub',
           'google', ?, ?, ?)`,
      )
      .bind(
        previousWorkerSignupId,
        milliseconds,
        milliseconds,
        previousWorkerAutoLinkId,
        milliseconds,
        milliseconds,
      ),
  ]);
}

async function readAccountTimes(
  id: string,
): Promise<{ created_at: number; updated_at: number } | null> {
  return db
    .prepare('SELECT created_at, updated_at FROM account WHERE id = ?')
    .bind(id)
    .first<{ created_at: number; updated_at: number }>();
}

async function bootstrapAdministratorCookie(): Promise<string> {
  const email = 'timestamp-repair-admin@example.test';
  const administrator = await seedAndLoginFixtureAdministrator({
    db,
    name: 'Migration Admin',
    email,
    password: 'Correct-horse-41',
    login: async () =>
      app.request(
        '/v1/admin/auth/login',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password: 'Correct-horse-41' }),
        },
        testEnv(),
      ),
  });
  return administrator.cookie;
}

async function expectPriorWorkerAdminProjection(
  readerId: string,
  cookie: string,
  associationCount = 1,
): Promise<void> {
  const response = await app.request(
    `/v1/admin/users/${readerId}`,
    { headers: { cookie } },
    testEnv(),
  );
  expect(response.status).toBe(200);
  const detail = AdminReaderDetailSchema.parse(await response.json());
  expect(detail.socialIdentities).toHaveLength(associationCount);
  expect(detail.socialIdentities.map(({ linkedAt }) => linkedAt)).toEqual(
    Array.from({ length: associationCount }, () => new Date(seconds * 1_000).toISOString()),
  );
}

describe('Google Reader timestamp repair migration', () => {
  it('repairs only millisecond timestamps with Google-account provenance and remains safe to reapply', async () => {
    const migration = migrations.find(({ name }) => name.includes('0030_'));
    if (migration === undefined)
      throw new Error('Expected the versioned Google timestamp repair migration.');
    await seedHistoricalRows();

    await applyD1Migrations(db, [migration], 'google_timestamp_repair_migrations');
    await applyD1Migrations(db, [migration], 'google_timestamp_repair_retry_migrations');

    expect(
      await db
        .prepare('SELECT created_at, updated_at FROM "user" WHERE id = ?')
        .bind(googleSignupUserId)
        .first(),
    ).toEqual({ created_at: seconds, updated_at: seconds });
    expect(
      await db
        .prepare('SELECT created_at, updated_at FROM "user" WHERE id = ?')
        .bind(unrelatedUserId)
        .first(),
    ).toEqual({ created_at: milliseconds, updated_at: milliseconds });
    expect(
      await db
        .prepare('SELECT created_at, updated_at FROM "user" WHERE id = ?')
        .bind(autoLinkedUserId)
        .first(),
    ).toEqual({ created_at: seconds, updated_at: seconds });
    expect(await readAccountTimes('a1e76524-5b3d-4e13-93b9-347bb9ade091')).toEqual({
      created_at: seconds,
      updated_at: seconds,
    });
    expect(await readAccountTimes('a2e76524-5b3d-4e13-93b9-347bb9ade092')).toEqual({
      created_at: seconds,
      updated_at: seconds,
    });
    expect(await readAccountTimes('a3e76524-5b3d-4e13-93b9-347bb9ade093')).toEqual({
      created_at: seconds,
      updated_at: seconds,
    });
    expect(await readAccountTimes('a4e76524-5b3d-4e13-93b9-347bb9ade094')).toEqual({
      created_at: milliseconds,
      updated_at: milliseconds,
    });
    expect(
      await db
        .prepare('SELECT created_at, expires_at FROM identity_reservation WHERE id = ?')
        .bind('timestamp-reservation')
        .first(),
    ).toEqual({ created_at: milliseconds, expires_at: milliseconds + 60_000 });
    expect(
      await db
        .prepare('SELECT expires_at FROM reader_google_login_attempt WHERE nonce_digest = ?')
        .bind('timestamp-login-attempt')
        .first(),
    ).toEqual({ expires_at: milliseconds + 300_000 });
    await writeWithPreviousWorkerUnits();
    expect(
      await db
        .prepare('SELECT created_at, updated_at FROM "user" WHERE id = ?')
        .bind(previousWorkerSignupId)
        .first(),
    ).toEqual({ created_at: seconds, updated_at: seconds });
    expect(
      await db
        .prepare('SELECT created_at, updated_at FROM "user" WHERE id = ?')
        .bind(previousWorkerAutoLinkId)
        .first(),
    ).toEqual({ created_at: seconds, updated_at: seconds });
    expect(await readAccountTimes('a5e76524-5b3d-4e13-93b9-347bb9ade095')).toEqual({
      created_at: seconds,
      updated_at: seconds,
    });
    expect(await readAccountTimes('a6e76524-5b3d-4e13-93b9-347bb9ade096')).toEqual({
      created_at: seconds,
      updated_at: seconds,
    });
    mailer.clear();
    const administratorCookie = await bootstrapAdministratorCookie();
    await expectPriorWorkerAdminProjection(googleSignupUserId, administratorCookie);
    await expectPriorWorkerAdminProjection(autoLinkedUserId, administratorCookie, 2);
    await expectPriorWorkerAdminProjection(previousWorkerSignupId, administratorCookie);
    await expectPriorWorkerAdminProjection(previousWorkerAutoLinkId, administratorCookie);
  });
});
