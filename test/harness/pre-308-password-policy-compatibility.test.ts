import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { D1Database } from '@cloudflare/workers-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';
import { evaluatePasswordRules } from '../../src/features/identity/password-policy-rules.js';

const execFileAsync = promisify(execFile);
const PRE_308_WORKER_SHA = '9b524c77ed1bbee3b9f2da4b314eaf6e9fe2af8f';
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const deploymentPolicy = {
  minLength: 12,
  maxLength: 64,
  minUppercase: 2,
  minLowercase: 2,
  minDigits: 2,
  minSymbols: 1,
};
const passwordPolicyOverride = {
  minLength: 8,
  maxLength: 48,
  minUppercase: 1,
  minLowercase: 1,
  minDigits: 1,
  minSymbols: 2,
};
const harnessState: {
  temporaryRoot?: string;
  previousWorkerRoot?: string;
  previousWorktreeCreated: boolean;
  server?: TestHarness;
} = { previousWorktreeCreated: false };

function requireHarness(): TestHarness {
  if (harnessState.server === undefined) throw new Error('Previous Worker harness is not running.');
  return harnessState.server;
}

describe('pre-#308 Worker password-policy compatibility', () => {
  beforeAll(async () => {
    harnessState.temporaryRoot = await mkdtemp(join(tmpdir(), 'user-service-worker-pre-308-'));
    harnessState.previousWorkerRoot = join(harnessState.temporaryRoot, 'worker');
    try {
      await execFileAsync(
        'git',
        ['worktree', 'add', '--detach', harnessState.previousWorkerRoot, PRE_308_WORKER_SHA],
        { cwd: repoRoot, timeout: 30_000 },
      );
      harnessState.previousWorktreeCreated = true;
    } catch (error) {
      throw new Error(`Cannot prepare pre-#308 Worker at ${PRE_308_WORKER_SHA}.`, { cause: error });
    }

    await symlink(
      join(repoRoot, 'node_modules'),
      join(harnessState.previousWorkerRoot, 'node_modules'),
    );
    await symlink(
      join(repoRoot, 'admin', 'dist'),
      join(harnessState.previousWorkerRoot, 'admin', 'dist'),
    );
    await copyFile(
      join(repoRoot, 'drizzle', '0025_fluffy_micromax.sql'),
      join(harnessState.previousWorkerRoot, 'drizzle', '0025_fluffy_micromax.sql'),
    );
    await copyFile(
      join(repoRoot, 'drizzle', 'meta', '_journal.json'),
      join(harnessState.previousWorkerRoot, 'drizzle', 'meta', '_journal.json'),
    );

    harnessState.server = createTestHarness({
      root: harnessState.previousWorkerRoot,
      workers: [
        {
          configPath: './wrangler.jsonc',
          vars: {
            AUTH_EMAIL_PASSWORD_ENABLED: 'true',
            AUTH_REGISTRATION_ENABLED: 'true',
            AUTH_REQUIRE_EMAIL_VERIFICATION: 'false',
            AUTH_PASSWORD_MIN_LENGTH: String(deploymentPolicy.minLength),
            AUTH_PASSWORD_MAX_LENGTH: String(deploymentPolicy.maxLength),
            AUTH_PASSWORD_MIN_UPPERCASE: String(deploymentPolicy.minUppercase),
            AUTH_PASSWORD_MIN_LOWERCASE: String(deploymentPolicy.minLowercase),
            AUTH_PASSWORD_MIN_DIGITS: String(deploymentPolicy.minDigits),
            AUTH_PASSWORD_MIN_SYMBOLS: String(deploymentPolicy.minSymbols),
          },
          secrets: { BETTER_AUTH_SECRET: 'isolated-pre-308-compatibility-test-secret' },
        },
      ],
    });
    await harnessState.server.listen();
    const worker = harnessState.server.getWorker<{ DB: D1Database }>();
    await worker.applyD1Migrations('DB');
    const { DB } = await worker.getEnv();
    await DB.prepare('INSERT INTO password_policy_override (id, policy_json) VALUES (1, ?)')
      .bind(JSON.stringify(passwordPolicyOverride))
      .run();
  }, 120_000);

  afterAll(async () => {
    if (harnessState.server !== undefined) await harnessState.server.close();
    if (harnessState.previousWorktreeCreated && harnessState.previousWorkerRoot !== undefined) {
      await execFileAsync(
        'git',
        ['worktree', 'remove', '--force', harnessState.previousWorkerRoot],
        {
          cwd: repoRoot,
          timeout: 30_000,
        },
      );
    }
    if (harnessState.temporaryRoot !== undefined) {
      await rm(harnessState.temporaryRoot, { recursive: true, force: true });
    }
  });

  it('uses deployment policy publicly while preserving legacy auth and the D1 override', async () => {
    const password = 'Valid-Deploy42';
    expect(
      new Set(
        Object.keys(deploymentPolicy).filter(
          (key) =>
            deploymentPolicy[key as keyof typeof deploymentPolicy] !==
            passwordPolicyOverride[key as keyof typeof passwordPolicyOverride],
        ),
      ).size,
    ).toBe(6);
    expect(evaluatePasswordRules(password, deploymentPolicy)).toMatchObject({ valid: true });
    expect(evaluatePasswordRules(password, passwordPolicyOverride)).toMatchObject({
      valid: false,
    });

    const server = requireHarness();
    const config = await server.fetch('/v1/auth/config');
    expect(config.status).toBe(200);
    expect(await config.json()).toMatchObject({ passwordPolicy: deploymentPolicy });

    const email = 'pre-308-compatibility@example.test';
    const registration = await server.fetch('/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    expect(registration.status).toBe(201);
    const login = await server.fetch('/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    expect(cookie).toBeTruthy();
    const legacyMe = await server.fetch('/v1/me', { headers: { cookie: cookie ?? '' } });
    expect(legacyMe.status).toBe(200);
    expect(await legacyMe.json()).toMatchObject({ email, emailVerified: false });

    const { DB } = await server.getWorker<{ DB: D1Database }>().getEnv();
    const row = await DB.prepare(
      'SELECT policy_json FROM password_policy_override WHERE id = 1',
    ).first<{ policy_json: string }>();
    expect(row).not.toBeNull();
    expect(JSON.parse(row?.policy_json ?? 'null')).toEqual(passwordPolicyOverride);
  });
});
