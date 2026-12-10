import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FirstAdministratorCreateSchema } from '../src/features/identity/contract.js';
import { ADMINISTRATOR_PASSWORD_POLICY } from '../src/features/identity/admin-password-policy-rules.js';
import { evaluatePasswordPolicy } from '../src/features/identity/password-policy.js';
import { loadEnvironmentFile, resolveEnvironmentTarget } from './deploy/environment-config.js';

// Operator CLI for the one-time direct creation of the first Administrator
// (ticket #365). The SERVICE_KEY and the definitive password are read only
// through hidden terminal prompts after explicit confirmation; they are
// never accepted as arguments, written to files, or printed. The operator
// is the account holder: confirming the mailbox here is an administrative
// attestation, not mailbox verification, and it does not relax verification
// for any other account. This command is never run automatically by deploy.
export interface CreateFirstAdministratorArguments {
  readonly environment: 'sandbox' | 'production';
  readonly email: string;
}

export interface FirstAdministratorPrompter {
  promptVisible(label: string): Promise<string>;
  promptHidden(label: string): Promise<string>;
}

export interface CreateFirstAdministratorTarget {
  readonly destination: string;
  readonly email: string;
  readonly environment: string;
}

export const FIRST_ADMINISTRATOR_PATH = '/v1/operations/first-administrator';

export function parseCreateArguments(argv: readonly string[]): CreateFirstAdministratorArguments {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (
      key === undefined ||
      value === undefined ||
      !key.startsWith('--') ||
      value.startsWith('--')
    ) {
      throw new Error(
        'Expected --env <sandbox|production> and --email <recipient>. Secrets are never command arguments.',
      );
    }
    if (values.has(key)) throw new Error('Duplicate command option.');
    values.set(key, value);
  }
  for (const key of values.keys()) {
    if (!['--env', '--email'].includes(key)) {
      throw new Error(
        'Unknown command option. SERVICE_KEY and passwords must never be passed as arguments; they are prompted without echo.',
      );
    }
  }
  const environment = values.get('--env');
  const email = values.get('--email');
  if (environment === 'local') {
    throw new Error(
      'Local first-Administrator setup uses admin:setup-local or admin:invite-first --env local with an isolated D1.',
    );
  }
  if (environment !== 'sandbox' && environment !== 'production') {
    throw new Error('Set --env to sandbox or production explicitly.');
  }
  if (
    typeof email !== 'string' ||
    !FirstAdministratorCreateSchema.shape.email.safeParse(email).success
  ) {
    throw new Error('Set --email to a valid Administrator address.');
  }
  return { environment, email };
}

export function resolveCreateTarget(
  args: CreateFirstAdministratorArguments,
  root = process.cwd(),
): CreateFirstAdministratorTarget {
  const file = loadEnvironmentFile(
    resolve(root, 'config', 'environments', `.env.${args.environment}`),
  );
  const target = resolveEnvironmentTarget(file);
  if (target.environment !== args.environment) {
    throw new Error('Selected environment does not match its profile.');
  }
  let workerUrl: URL;
  try {
    workerUrl = new URL(target.workerUrl);
  } catch {
    throw new Error('Configured Worker URL is invalid.');
  }
  if (workerUrl.hostname.split('.').includes('preview')) {
    throw new Error('Preview destinations are not admitted for first Administrator creation.');
  }
  if (
    workerUrl.protocol !== 'https:' ||
    workerUrl.username !== '' ||
    workerUrl.password !== '' ||
    workerUrl.search !== '' ||
    workerUrl.hash !== '' ||
    workerUrl.pathname !== '/'
  ) {
    throw new Error('Configured Worker URL is not an admitted canonical HTTPS destination.');
  }
  const destination = new URL(FIRST_ADMINISTRATOR_PATH, workerUrl).href;
  if (file.FIRST_ADMINISTRATOR_DESTINATION !== destination) {
    throw new Error(
      'Configured first-Administrator destination does not match the selected Worker.',
    );
  }
  return { destination, email: args.email, environment: target.environment };
}

export async function requestFirstAdministrator(input: {
  readonly destination: string;
  readonly email: string;
  readonly name: string;
  readonly password: string;
  readonly serviceKey: string;
  readonly fetcher?: typeof fetch;
}): Promise<{ readonly status: number; readonly code: string }> {
  const response = await (input.fetcher ?? fetch)(input.destination, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${input.serviceKey}`,
    },
    body: JSON.stringify({
      email: input.email,
      name: input.name,
      password: input.password,
      passwordConfirmation: input.password,
      emailAttestation: true,
    }),
    redirect: 'error',
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  const code =
    typeof payload === 'object' &&
    payload !== null &&
    'code' in payload &&
    typeof (payload as { code?: unknown }).code === 'string'
      ? (payload as { code: string }).code
      : response.ok
        ? 'created'
        : 'unexpected-response';
  return { status: response.status, code };
}

function createLinePrompt(): (label: string) => Promise<string> {
  return (label) =>
    new Promise((resolvePromise, reject) => {
      const readline = createInterface({ input: process.stdin, output: process.stdout });
      readline.question(label, (answer) => {
        readline.close();
        resolvePromise(answer);
      });
      readline.once('error', reject);
      readline.once('close', () => {
        // A closed interface without an answer settles through question/EOF in
        // the readline implementation; cancellation is reported by main.
      });
    });
}

function createHiddenPrompt(): (label: string) => Promise<string> {
  return (label) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      return Promise.reject(
        new Error('Interactive terminal (TTY) is required to enter secrets without echo.'),
      );
    }
    const input = process.stdin;
    const output = process.stdout;
    return new Promise((resolvePromise, reject) => {
      let value = '';
      let settled = false;
      const cleanup = (): void => {
        input.setRawMode(false);
        input.pause();
        input.removeListener('data', onData);
      };
      const finish = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        output.write('\n');
        resolvePromise(value);
      };
      const onData = (chunk: Buffer | string): void => {
        const text = chunk.toString();
        for (const character of text) {
          if (character === '\u0003') {
            if (!settled) {
              settled = true;
              cleanup();
              output.write('\n');
              reject(new Error('Aborted.'));
            }
            return;
          }
          if (character === '\r' || character === '\n') {
            finish();
            return;
          }
          if (character === '\u007f' || character === '\b') {
            value = Array.from(value).slice(0, -1).join('');
            continue;
          }
          if (character < ' ') continue;
          value += character;
        }
      };
      output.write(label);
      input.setRawMode(true);
      input.resume();
      input.on('data', onData);
    });
  };
}

export function createTerminalPrompter(): FirstAdministratorPrompter {
  return {
    promptVisible: createLinePrompt(),
    promptHidden: createHiddenPrompt(),
  };
}

export async function runCreateFirstAdministrator(input: {
  readonly args: CreateFirstAdministratorArguments;
  readonly root?: string;
  readonly prompter: FirstAdministratorPrompter;
  readonly fetcher?: typeof fetch;
  readonly log?: (line: string) => void;
}): Promise<{ readonly status: number; readonly code: string }> {
  const log =
    input.log ??
    ((line: string) => {
      console.log(line);
    });
  const target = resolveCreateTarget(input.args, input.root);
  log(`Environment: ${target.environment}`);
  log(`Destination: ${target.destination}`);
  log(`Administrator email: ${target.email}`);
  log(
    'Confirming the email attests that you control this mailbox as the account holder; this bootstrap does not perform mailbox verification and does not change verification for any other account.',
  );

  const confirmExact = async (label: string, expected: string, what: string): Promise<void> => {
    const answer = (await input.prompter.promptVisible(label)).trim();
    if (answer !== expected) {
      throw new Error(`Confirmation does not match ${what}. Nothing was sent.`);
    }
  };
  await confirmExact(
    `Type the environment name (${target.environment}) to confirm: `,
    target.environment,
    'the environment',
  );
  await confirmExact('Type the exact Administrator email to confirm: ', target.email, 'the email');
  if (target.environment === 'production') {
    await confirmExact(
      'Type the exact destination to confirm: ',
      target.destination,
      'the destination',
    );
  }

  const name = (await input.prompter.promptVisible('Administrator name: ')).trim();
  if (name.length === 0 || name.length > 200) {
    throw new Error('Administrator name must be 1 to 200 characters. Nothing was sent.');
  }
  const serviceKey = await input.prompter.promptHidden('SERVICE_KEY (hidden): ');
  if (serviceKey.length === 0) {
    throw new Error('SERVICE_KEY must not be empty. Nothing was sent.');
  }
  const policy = ADMINISTRATOR_PASSWORD_POLICY;
  const requirements = `Use ${String(policy.minLength)}–${String(policy.maxLength)} characters, with at least ${String(policy.minUppercase)} uppercase letter, ${String(policy.minDigits)} digit, and ${String(policy.minSymbols)} symbol.`;
  log('Press Ctrl+C to cancel before submitting.');
  log(requirements);
  for (;;) {
    const password = await input.prompter.promptHidden('New Administrator password (hidden): ');
    if (!evaluatePasswordPolicy(password, policy).valid) {
      log(`Password does not meet the requirements. ${requirements}`);
      continue;
    }
    const confirmation = await input.prompter.promptHidden('Confirm password (hidden): ');
    if (password !== confirmation) {
      log('Passwords do not match. Try again.');
      continue;
    }

    return requestFirstAdministrator({
      destination: target.destination,
      email: target.email,
      name,
      password,
      serviceKey,
      ...(input.fetcher === undefined ? {} : { fetcher: input.fetcher }),
    });
  }
}

async function main(): Promise<void> {
  const args = parseCreateArguments(process.argv.slice(2));
  const result = await runCreateFirstAdministrator({ args, prompter: createTerminalPrompter() });
  console.log(JSON.stringify({ step: 'create-first-administrator', ...result }));
  if (result.status !== 201) process.exitCode = 1;
}

const invokedDirectly =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (invokedDirectly) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'First Administrator creation failed.';
    console.error(message);
    process.exitCode = 1;
  });
}
