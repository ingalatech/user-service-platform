import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runLocalAdminSetup, settleWranglerExit } from '../../scripts/admin-setup-local.js';

const temporaryDirectories: string[] = [];
const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function setupRoot(): Promise<string> {
  const root = await mkdtemp(resolve(tmpdir(), 'user-service-admin-setup-'));
  temporaryDirectories.push(root);
  return root;
}

const validEnv = {
  BETTER_AUTH_SECRET: 'synthetic-secret-that-is-long-enough',
  SMTP_HOST: 'smtp.example.test',
  SMTP_PORT: '587',
  SMTP_USER: 'synthetic-user',
  SMTP_PASSWORD: 'synthetic-password',
  AUTH_MAIL_FROM: 'User Service <noreply@example.test>',
  AUTH_MAIL_ALLOWLIST: 'admin@example.test',
};

describe('local Admin setup orchestration', () => {
  it('accepts Wrangler foreground exit only when it exits with code zero', () => {
    expect(() => {
      settleWranglerExit(0, null);
    }).not.toThrow();
    expect(() => {
      settleWranglerExit(null, 'SIGTERM');
    }).toThrow('Wrangler dev was terminated by signal SIGTERM.');
  });

  it('prepares an isolated state and only starts dev after successful invitation', async () => {
    const root = await setupRoot();
    const events: string[] = [];
    const runCommand = vi.fn((step: string) => {
      events.push(step);
      return Promise.resolve(0);
    });
    const startDev = vi.fn(() => {
      events.push('dev');
      return Promise.resolve();
    });

    const result = await runLocalAdminSetup({
      root,
      email: 'admin@example.test',
      env: validEnv,
      runCommand,
      startDev,
    });

    expect(events).toEqual(['build', 'migrate', 'invite', 'dev']);
    expect(new URL(result.origin).origin).toBe('http://127.0.0.1:8787');
    expect(result.stateDirectory).toContain(resolve(root, '.local', 'admin-setup'));
    const state = JSON.parse(await readFile(result.statusFile, 'utf8')) as { phase: string };
    expect(state.phase).toBe('invitation-sent');
    expect(result.statusFile).toContain('status.json');
  });

  it('stops before invitation and dev if a prerequisite fails', async () => {
    const root = await setupRoot();
    const events: string[] = [];
    const startDev = vi.fn(() => {
      events.push('dev');
      return Promise.resolve();
    });

    await expect(
      runLocalAdminSetup({
        root,
        email: 'admin@example.test',
        env: validEnv,
        runCommand: (step) => {
          events.push(step);
          if (step === 'migrate') return Promise.reject(new Error('synthetic migration failure'));
          return Promise.resolve(0);
        },
        startDev,
      }),
    ).rejects.toThrow('synthetic migration failure');

    expect(events).toEqual(['build', 'migrate']);
    expect(startDev).not.toHaveBeenCalled();
  });

  it('applies the versioned schema to a fresh temporary local D1 before the synthetic invite', async () => {
    const events: string[] = [];
    const result = await runLocalAdminSetup({
      root: repositoryRoot,
      email: 'admin@example.test',
      env: validEnv,
      runCommand: (step, args) => {
        events.push(step);
        if (step !== 'migrate') return Promise.resolve(0);
        const migrated = spawnSync(
          process.execPath,
          [resolve(repositoryRoot, 'node_modules/wrangler/bin/wrangler.js'), ...args],
          { cwd: repositoryRoot, encoding: 'utf8', env: { ...process.env, ...validEnv } },
        );
        if (migrated.status !== 0) return Promise.reject(new Error(migrated.stderr));
        return Promise.resolve(0);
      },
      startDev: () => Promise.resolve(),
    });
    temporaryDirectories.push(result.stateDirectory);
    expect(events).toEqual(['build', 'migrate', 'invite']);
    const persistedFiles = await readdir(resolve(result.stateDirectory, 'd1'), {
      recursive: true,
    });
    expect(persistedFiles.some((path) => path.endsWith('.sqlite'))).toBe(true);
    expect(JSON.parse(await readFile(result.statusFile, 'utf8'))).toEqual({
      phase: 'invitation-sent',
      port: 8787,
    });
  }, 120_000);

  it('resumes an invited setup without repeating delivery', async () => {
    const root = await setupRoot();
    const runCommand = vi.fn(() => Promise.resolve(0));
    const startDev = vi.fn(() => Promise.resolve());
    const initial = await runLocalAdminSetup({
      root,
      email: 'admin@example.test',
      env: validEnv,
      runCommand,
      startDev: () => Promise.resolve(),
    });

    await runLocalAdminSetup({
      root,
      resumeDirectory: initial.stateDirectory,
      env: validEnv,
      runCommand,
      startDev,
    });

    expect(runCommand).toHaveBeenCalledTimes(3);
    expect(startDev).toHaveBeenCalledTimes(1);
  });

  it('does not resume an ambiguous invitation or start Wrangler', async () => {
    const root = await setupRoot();
    const runCommand = vi.fn((step: string) =>
      step === 'invite'
        ? Promise.reject(new Error('delivery outcome ambiguous'))
        : Promise.resolve(0),
    );
    const startDev = vi.fn(() => Promise.resolve());

    await expect(
      runLocalAdminSetup({
        root,
        email: 'admin@example.test',
        env: validEnv,
        runCommand,
        startDev,
      }),
    ).rejects.toThrow('delivery outcome ambiguous');

    const [stateDirectory] = await readdir(resolve(root, '.local/admin-setup'));
    if (stateDirectory === undefined) throw new Error('Expected retained setup state.');
    await expect(
      runLocalAdminSetup({
        root,
        resumeDirectory: resolve(root, '.local/admin-setup', stateDirectory),
        env: validEnv,
        runCommand,
        startDev,
      }),
    ).rejects.toThrow('no confirmed invitation');
    expect(runCommand.mock.calls.map(([step]) => step)).toEqual(['build', 'migrate', 'invite']);
    expect(startDev).not.toHaveBeenCalled();
  });
});
