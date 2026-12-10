import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdminAdministratorInvitationCreateSchema } from '../src/features/identity/contract.js';

type SetupStep = 'build' | 'migrate' | 'invite';
interface SetupStatus {
  readonly phase: 'invitation-started' | 'invitation-sent';
  readonly port: number;
}

export interface LocalAdminSetupResult {
  readonly stateDirectory: string;
  readonly statusFile: string;
  readonly port: number;
  readonly origin: string;
}

export interface LocalAdminSetupInput {
  readonly root?: string;
  readonly email?: string;
  readonly resumeDirectory?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly runCommand?: (
    step: SetupStep,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => Promise<number>;
  readonly startDev?: (args: readonly string[], env: NodeJS.ProcessEnv) => Promise<void>;
}

const port = 8787;
const origin = `http://127.0.0.1:${String(port)}`;
const requiredEnvironment = [
  'BETTER_AUTH_SECRET',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASSWORD',
  'AUTH_MAIL_FROM',
  'AUTH_MAIL_ALLOWLIST',
] as const;

function validateEnvironment(env: NodeJS.ProcessEnv): void {
  const missing = requiredEnvironment.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `Local Admin setup requires these process environment settings: ${missing.join(', ')}.`,
    );
  }
  const allowlist = (env.AUTH_MAIL_ALLOWLIST ?? '')
    .split(',')
    .map((value) => value.trim().toLowerCase());
  if (!allowlist.some(Boolean)) {
    throw new Error('AUTH_MAIL_ALLOWLIST must contain an allowed recipient or domain.');
  }
  const smtpPort = Number(env.SMTP_PORT);
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
    throw new Error('SMTP_PORT must be an integer between 1 and 65535.');
  }
  if (env.SMTP_SECURE !== undefined && !['true', 'false'].includes(env.SMTP_SECURE)) {
    throw new Error('SMTP_SECURE must be true or false.');
  }
}

function recipientAllowed(email: string, allowlistValue: string): boolean {
  const recipient = email.trim().toLowerCase();
  return allowlistValue.split(',').some((entry) => {
    const allowed = entry.trim().toLowerCase();
    return (
      allowed === '*' ||
      (allowed.startsWith('@') && recipient.endsWith(allowed)) ||
      allowed === recipient
    );
  });
}

function runProcess(
  root: string,
  step: SetupStep,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const command = step === 'build' ? 'npm' : step === 'migrate' ? process.execPath : 'npm';
  const commandArgs =
    step === 'build'
      ? ['run', 'build:admin']
      : step === 'migrate'
        ? [resolve(root, 'node_modules/wrangler/bin/wrangler.js'), ...args]
        : ['run', 'admin:invite-first', '--', ...args];
  const result = spawnSync(command, commandArgs, { cwd: root, env, stdio: 'inherit' });
  if (result.error) throw new Error(`Local Admin ${step} step could not start.`);
  return Promise.resolve(result.status ?? 1);
}

export function settleWranglerExit(code: number | null, signal: NodeJS.Signals | null): void {
  if (code === 0) return;
  if (signal !== null) {
    throw new Error(`Wrangler dev was terminated by signal ${signal}.`);
  }
  throw new Error(`Wrangler dev exited with status ${String(code)}.`);
}

function startWorker(root: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      [resolve(root, 'node_modules/wrangler/bin/wrangler.js'), ...args],
      {
        cwd: root,
        env,
        stdio: 'inherit',
      },
    );
    child.once('error', () => {
      reject(new Error('Wrangler dev could not start.'));
    });
    child.once('exit', (code, signal) => {
      try {
        settleWranglerExit(code, signal);
        resolvePromise();
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Wrangler dev failed.'));
      }
    });
  });
}

async function writeStatus(path: string, status: SetupStatus): Promise<void> {
  await writeFile(path, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
}

function devArguments(root: string, stateDirectory: string): string[] {
  return [
    'dev',
    '--config',
    resolve(root, 'config/local-first-admin.wrangler.jsonc'),
    '--local',
    '--ip',
    '127.0.0.1',
    '--port',
    String(port),
    '--persist-to',
    resolve(stateDirectory, 'd1'),
    '--env-file',
    '.env',
  ];
}

export async function runLocalAdminSetup(
  input: LocalAdminSetupInput,
): Promise<LocalAdminSetupResult> {
  const root = resolve(input.root ?? process.cwd());
  const env: NodeJS.ProcessEnv = { ...(input.env ?? process.env), LOCAL_ADMIN_BASE_URL: origin };
  const runCommand =
    input.runCommand ?? ((step, args, commandEnv) => runProcess(root, step, args, commandEnv));
  const startDev = input.startDev ?? ((args, commandEnv) => startWorker(root, args, commandEnv));
  const statusFile = (directory: string) => resolve(directory, 'status.json');
  let stateDirectory: string;

  if (input.resumeDirectory) {
    stateDirectory = resolve(input.resumeDirectory);
    const status = JSON.parse(
      await readFile(statusFile(stateDirectory), 'utf8'),
    ) as Partial<SetupStatus>;
    if (status.phase !== 'invitation-sent' || status.port !== port) {
      throw new Error(
        'This setup has no confirmed invitation to resume; it will not send another invitation.',
      );
    }
  } else {
    if (
      !input.email ||
      !AdminAdministratorInvitationCreateSchema.safeParse({ email: input.email }).success
    ) {
      throw new Error('Provide a valid recipient explicitly with --email.');
    }
    validateEnvironment(env);
    if (!recipientAllowed(input.email, env.AUTH_MAIL_ALLOWLIST ?? '')) {
      throw new Error('The explicit recipient is not covered by AUTH_MAIL_ALLOWLIST.');
    }
    const setupRoot = resolve(root, '.local/admin-setup');
    await mkdir(setupRoot, { recursive: true, mode: 0o700 });
    stateDirectory = resolve(setupRoot, randomUUID());
    await mkdir(resolve(stateDirectory, 'd1'), { recursive: true, mode: 0o700 });
    console.log(`Local Admin setup state: ${statusFile(stateDirectory)}`);
    const config = resolve(root, 'config/local-first-admin.wrangler.jsonc');
    const persist = resolve(stateDirectory, 'd1');
    const envFileArgs = ['--env-file', '/dev/null'];
    const steps: readonly [SetupStep, readonly string[]][] = [
      ['build', []],
      [
        'migrate',
        [
          'd1',
          'migrations',
          'apply',
          'DB',
          '--local',
          '--config',
          config,
          '--persist-to',
          persist,
          ...envFileArgs,
        ],
      ],
    ];
    for (const [step, args] of steps) {
      if ((await runCommand(step, args, env)) !== 0)
        throw new Error(`Local Admin ${step} step failed.`);
    }
    await writeStatus(statusFile(stateDirectory), { phase: 'invitation-started', port });
    const inviteArgs = ['--env', 'local', '--email', input.email, '--persist-to', persist];
    if ((await runCommand('invite', inviteArgs, env)) !== 0) {
      throw new Error(
        `Invitation step failed. State is retained at ${statusFile(stateDirectory)}; inspect delivery before retrying.`,
      );
    }
    await writeStatus(statusFile(stateDirectory), { phase: 'invitation-sent', port });
  }

  const result = { stateDirectory, statusFile: statusFile(stateDirectory), port, origin };
  console.log(`Local Admin invitation sent; state: ${result.statusFile}; origin: ${origin}`);
  await startDev(devArguments(root, stateDirectory), env);
  return result;
}

function parseArguments(argv: readonly string[]): { email?: string; resumeDirectory?: string } {
  const options = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (
      (key !== '--email' && key !== '--resume') ||
      !value ||
      value.startsWith('--') ||
      options.has(key)
    ) {
      throw new Error(
        'Use --email <recipient> for a new setup or --resume <state-directory> to resume.',
      );
    }
    options.set(key, value);
  }
  if (options.has('--email') === options.has('--resume')) {
    throw new Error('Choose exactly one of --email <recipient> or --resume <state-directory>.');
  }
  return {
    ...(options.has('--email') ? { email: options.get('--email') } : {}),
    ...(options.has('--resume') ? { resumeDirectory: options.get('--resume') } : {}),
  };
}

const invokedDirectly =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (invokedDirectly) {
  const root = process.cwd();
  const main = async () => runLocalAdminSetup({ ...parseArguments(process.argv.slice(2)), root });
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Local Admin setup failed.');
    process.exitCode = 1;
  });
}
