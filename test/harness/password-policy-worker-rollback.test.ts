import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { D1Database } from '@cloudflare/workers-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';
import { AdminPasswordPolicyHistorySchema } from '../../src/features/identity/contract.js';

const execFileAsync = promisify(execFile);
const PRE_364_WORKER_SHA = '69587f35fda61a2a743aa33cfd81c5c9ea942979';
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workerVars = {
  AUTH_EMAIL_PASSWORD_ENABLED: 'true',
  AUTH_REGISTRATION_ENABLED: 'true',
  AUTH_REQUIRE_EMAIL_VERIFICATION: 'false',
  AUTH_PASSWORD_MIN_LENGTH: '8',
  AUTH_PASSWORD_MAX_LENGTH: '128',
  AUTH_PASSWORD_MIN_UPPERCASE: '1',
  AUTH_PASSWORD_MIN_LOWERCASE: '1',
  AUTH_PASSWORD_MIN_DIGITS: '1',
  AUTH_PASSWORD_MIN_SYMBOLS: '0',
};
const workerSecrets = { BETTER_AUTH_SECRET: 'isolated-password-policy-rollback-test-secret' };
const firstPolicy = {
  minLength: 9,
  maxLength: 64,
  minUppercase: 2,
  minLowercase: 1,
  minDigits: 1,
  minSymbols: 1,
};
const secondPolicy = { ...firstPolicy, minLength: 10 };
const thirdPolicy = { ...firstPolicy, minLength: 11 };
const fourthPolicy = { ...firstPolicy, minLength: 12 };

interface HarnessFixture {
  temporaryRoot: string;
  previousRoot: string;
  currentRoot: string;
  readonly servers: TestHarness[];
}

const fixture: HarnessFixture = {
  temporaryRoot: '',
  previousRoot: '',
  currentRoot: '',
  servers: [],
};

function workerOptions(root: string) {
  return {
    root,
    workers: [
      {
        configPath: './wrangler.jsonc',
        vars: workerVars,
        secrets: workerSecrets,
      },
    ],
  };
}

async function createServer(root: string): Promise<TestHarness> {
  const server = createTestHarness(workerOptions(root));
  fixture.servers.push(server);
  await server.listen();
  return server;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected a JSON object from the Worker.');
  }
  return value as Record<string, unknown>;
}

async function readBody(response: Response): Promise<Record<string, unknown>> {
  return asRecord(await response.json());
}

async function createAdministrator(server: TestHarness): Promise<string> {
  const bootstrap = await server.fetch('/v1/admin/auth/bootstrap', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Policy Compatibility Admin',
      email: 'policy-compatibility@example.test',
      password: 'Correct-horse-41',
    }),
  });
  expect(bootstrap.status).toBe(201);

  const login = await server.fetch('/v1/admin/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'policy-compatibility@example.test',
      password: 'Correct-horse-41',
    }),
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.get('set-cookie')?.split(';')[0]?.trim();
  if (cookie === undefined || cookie.length === 0) {
    throw new Error('Administrator login did not issue a session cookie.');
  }
  return cookie;
}

async function readPolicy(server: TestHarness, cookie: string) {
  const response = await server.fetch('/v1/admin/settings/password-policy', {
    headers: { cookie },
  });
  expect(response.status).toBe(200);
  return { response, body: await readBody(response) };
}

async function savePolicy(
  server: TestHarness,
  cookie: string,
  policy: typeof firstPolicy,
  revision: number,
): Promise<void> {
  const response = await submitPolicy(server, cookie, policy, revision);
  expect(response.status).toBe(200);
  expect(await readBody(response)).toMatchObject({ policy, revision: revision + 1, changed: true });
}

async function submitPolicy(
  server: TestHarness,
  cookie: string,
  policy: typeof firstPolicy,
  revision: number,
): Promise<Response> {
  const { url } = await server.listen();
  return server.fetch('/v1/admin/settings/password-policy', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      cookie,
      origin: url.origin,
      'if-match': `"${String(revision)}"`,
    },
    body: JSON.stringify(policy),
  });
}

async function resetPolicy(server: TestHarness, cookie: string, revision: number): Promise<void> {
  const preview = await server.fetch('/v1/admin/settings/password-policy/reset-preview', {
    headers: { cookie },
  });
  expect(preview.status).toBe(200);
  const etag = preview.headers.get('etag');
  expect(etag).toBeTruthy();
  const { url } = await server.listen();
  const reset = await server.fetch('/v1/admin/settings/password-policy/override', {
    method: 'DELETE',
    headers: { cookie, origin: url.origin, 'if-match': etag ?? '' },
  });
  expect(reset.status).toBe(200);
  expect(await readBody(reset)).toMatchObject({ source: 'deployment', revision: revision + 1 });
}

async function updateWorker(server: TestHarness, root: string): Promise<D1Database> {
  await server.update(workerOptions(root));
  return server
    .getWorker<{ DB: D1Database }>()
    .getEnv()
    .then(({ DB }) => DB);
}

describe('Reader password policy compatibility across Worker rollback', () => {
  beforeAll(async () => {
    fixture.temporaryRoot = await mkdtemp(join(tmpdir(), 'password-policy-rollback-'));
    fixture.previousRoot = join(fixture.temporaryRoot, 'worker-69587f3');
    fixture.currentRoot = join(fixture.temporaryRoot, 'worker-current');

    const { stdout: currentSha } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
    });

    await execFileAsync(
      'git',
      ['worktree', 'add', '--detach', fixture.previousRoot, PRE_364_WORKER_SHA],
      { cwd: repoRoot, timeout: 30_000 },
    );
    const { stdout: previousSha } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: fixture.previousRoot,
    });
    expect(previousSha.trim()).toBe(PRE_364_WORKER_SHA);
    await execFileAsync(
      'git',
      ['worktree', 'add', '--detach', fixture.currentRoot, currentSha.trim()],
      { cwd: repoRoot, timeout: 30_000 },
    );
    for (const path of [
      'src/features/identity/password-policy.ts',
      'src/features/identity/schema.ts',
      'drizzle/0033_reader_password_policy_state.sql',
      'drizzle/meta/_journal.json',
    ]) {
      await copyFile(join(repoRoot, path), join(fixture.currentRoot, path));
    }
    for (const root of [fixture.previousRoot, fixture.currentRoot]) {
      await symlink(join(repoRoot, 'node_modules'), join(root, 'node_modules'));
      await symlink(join(repoRoot, 'admin', 'dist'), join(root, 'admin', 'dist'));
    }
  }, 120_000);

  afterAll(async () => {
    for (const server of fixture.servers) await server.close();
    for (const root of [fixture.previousRoot, fixture.currentRoot]) {
      if (root.length > 0) {
        await execFileAsync('git', ['worktree', 'remove', '--force', root], {
          cwd: repoRoot,
          timeout: 30_000,
        });
      }
    }
    if (fixture.temporaryRoot.length > 0) {
      await rm(fixture.temporaryRoot, { recursive: true, force: true });
    }
  });

  it('migrates an empty isolated D1 through 0033 and observes the deployment default by HTTP', async () => {
    const server = await createServer(fixture.currentRoot);
    const currentWorker = server.getWorker<{ DB: D1Database }>();
    await currentWorker.applyD1Migrations('DB');
    const cookie = await createAdministrator(server);

    const { body, response } = await readPolicy(server, cookie);
    expect(response.headers.get('etag')).toBe('"0"');
    expect(body).toMatchObject({ source: 'deployment', revision: 0 });
  }, 120_000);

  it('upgrades active override state and survives new Worker, rollback, old write, and re-read', async () => {
    const server = await createServer(fixture.previousRoot);
    const previousWorker = server.getWorker<{ DB: D1Database }>();
    await previousWorker.applyD1Migrations('DB');
    const cookie = await createAdministrator(server);

    const initial = await readPolicy(server, cookie);
    expect(initial.body).toMatchObject({ source: 'deployment', revision: 0 });
    await savePolicy(server, cookie, firstPolicy, 0);

    await updateWorker(server, fixture.currentRoot);
    await server.getWorker<{ DB: D1Database }>().applyD1Migrations('DB');
    const afterUpgrade = await readPolicy(server, cookie);
    expect(afterUpgrade.body).toMatchObject({
      source: 'database',
      revision: 1,
      policy: firstPolicy,
    });
    await savePolicy(server, cookie, secondPolicy, 1);

    await updateWorker(server, fixture.previousRoot);
    const afterRollback = await readPolicy(server, cookie);
    expect(afterRollback.body).toMatchObject({
      source: 'database',
      revision: 2,
      policy: secondPolicy,
    });

    // The previous Worker must retain its success result after the read-only
    // projection is installed; a persisted write with a stale response is not
    // compatible.
    const previousWorkerWrite = await submitPolicy(server, cookie, thirdPolicy, 2);
    expect(previousWorkerWrite.status).toBe(200);
    expect(await readBody(previousWorkerWrite)).toMatchObject({
      policy: thirdPolicy,
      revision: 3,
      changed: true,
    });
    const afterPreviousWorkerWrite = await readPolicy(server, cookie);
    expect(afterPreviousWorkerWrite.body).toMatchObject({
      source: 'database',
      revision: 3,
      policy: thirdPolicy,
    });

    await updateWorker(server, fixture.currentRoot);
    const afterReupgrade = await readPolicy(server, cookie);
    expect(afterReupgrade.body).toMatchObject({
      source: 'database',
      revision: 3,
      policy: thirdPolicy,
    });
    await savePolicy(server, cookie, fourthPolicy, 3);

    const history = await server.fetch('/v1/admin/settings/password-policy/history', {
      headers: { cookie },
    });
    expect(history.status).toBe(200);
    const historyItems = AdminPasswordPolicyHistorySchema.parse(await history.json()).items;
    const revisions = historyItems
      .map((entry) => entry.revision)
      .sort((left, right) => left - right);
    expect(revisions).toEqual([1, 2, 3, 4]);
    expect(new Set(revisions).size).toBe(revisions.length);
    expect(JSON.stringify(historyItems)).not.toContain('Correct-horse-41');
  }, 120_000);

  it('projects a restored override as deployment policy at its existing monotonic revision', async () => {
    const server = await createServer(fixture.previousRoot);
    await server.getWorker<{ DB: D1Database }>().applyD1Migrations('DB');
    const cookie = await createAdministrator(server);
    await savePolicy(server, cookie, firstPolicy, 0);
    await resetPolicy(server, cookie, 1);

    const restored = await readPolicy(server, cookie);
    expect(restored.body).toMatchObject({ source: 'deployment', revision: 2 });

    await updateWorker(server, fixture.currentRoot);
    await server.getWorker<{ DB: D1Database }>().applyD1Migrations('DB');
    const afterUpgrade = await readPolicy(server, cookie);
    expect(afterUpgrade.body).toMatchObject({ source: 'deployment', revision: 2 });
    const history = await server.fetch('/v1/admin/settings/password-policy/history', {
      headers: { cookie },
    });
    expect(history.status).toBe(200);
    expect(
      AdminPasswordPolicyHistorySchema.parse(await history.json())
        .items.map((item) => item.revision)
        .sort((left, right) => left - right),
    ).toEqual([1, 2]);
  }, 120_000);
});
