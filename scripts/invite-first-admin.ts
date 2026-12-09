import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdminAdministratorInvitationCreateSchema } from '../src/features/identity/contract.js';
import { loadEnvironmentFile, resolveEnvironmentTarget } from './deploy/environment-config.js';
import { inviteFirstAdministratorLocally } from './local-first-admin.js';

interface InviteArguments {
  readonly environment: 'local' | 'sandbox' | 'production';
  readonly email: string;
  readonly persistTo?: string;
  readonly confirmedDestination?: string;
  readonly confirmedEmail?: string;
}

export function parseArguments(argv: readonly string[]): InviteArguments {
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
        'Expected --env, --email, and optional --persist-to / production confirmations.',
      );
    }
    if (values.has(key)) throw new Error('Duplicate command option.');
    values.set(key, value);
  }
  const environment = values.get('--env');
  const email = values.get('--email');
  if (environment !== 'local' && environment !== 'sandbox' && environment !== 'production') {
    throw new Error('Set --env to local, sandbox, or production explicitly.');
  }
  if (
    typeof email !== 'string' ||
    !AdminAdministratorInvitationCreateSchema.safeParse({ email }).success
  ) {
    throw new Error('Set --email to a valid invitation recipient.');
  }
  for (const key of values.keys()) {
    if (
      !['--env', '--email', '--persist-to', '--confirm-destination', '--confirm-email'].includes(
        key,
      )
    ) {
      throw new Error('Unknown command option.');
    }
  }
  if (environment === 'local' && !values.get('--persist-to')) {
    throw new Error('--env local requires an explicit isolated --persist-to directory.');
  }
  if (environment !== 'local' && values.has('--persist-to')) {
    throw new Error('--persist-to is only supported with --env local.');
  }
  return {
    environment,
    email,
    ...(values.has('--persist-to') ? { persistTo: values.get('--persist-to') } : {}),
    ...(values.has('--confirm-destination')
      ? { confirmedDestination: values.get('--confirm-destination') }
      : {}),
    ...(values.has('--confirm-email') ? { confirmedEmail: values.get('--confirm-email') } : {}),
  };
}

export function resolveInitialInvitationTarget(
  args: InviteArguments,
  root = process.cwd(),
): { readonly destination: string; readonly email: string; readonly environment: string } {
  const file = loadEnvironmentFile(
    resolve(root, 'config', 'environments', `.env.${args.environment}`),
  );
  const target = resolveEnvironmentTarget(file);
  if (target.environment !== args.environment)
    throw new Error('Selected environment does not match its profile.');
  const destination = file.ADMIN_INVITATION_ACCESS_DESTINATION;
  if (
    !destination ||
    !file.ADMIN_INVITATION_ACCESS_ISSUER ||
    !file.ADMIN_INVITATION_ACCESS_AUDIENCE
  ) {
    throw new Error(
      'Initial Administrator invitation is disabled until Access is approved and configured.',
    );
  }
  const expected = new URL('/v1/operations/administrator-invitation', target.workerUrl).href;
  if (destination !== expected)
    throw new Error('Configured Access destination does not match the selected Worker.');
  if (
    args.environment === 'production' &&
    (args.confirmedDestination !== destination || args.confirmedEmail !== args.email)
  ) {
    throw new Error(
      'Production requires --confirm-destination <exact destination> and --confirm-email <exact recipient>.',
    );
  }
  return { destination, email: args.email, environment: target.environment };
}

export async function requestFirstAdministratorInvitation(input: {
  readonly destination: string;
  readonly email: string;
  readonly token: string;
  readonly fetcher?: typeof fetch;
}): Promise<{ readonly status: number; readonly code: string }> {
  const response = await (input.fetcher ?? fetch)(input.destination, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'cf-access-token': input.token,
    },
    body: JSON.stringify({ email: input.email }),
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
        ? 'requested'
        : 'unexpected-response';
  return { status: response.status, code };
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  if (args.environment === 'local') {
    if (!args.persistTo)
      throw new Error('--env local requires an isolated --persist-to directory.');
    const result = await inviteFirstAdministratorLocally({
      email: args.email,
      persistTo: args.persistTo,
    });
    console.log(JSON.stringify({ step: 'initial-administrator-invitation', ...result }));
    if (result.status !== 201) process.exitCode = 1;
    return;
  }
  const target = resolveInitialInvitationTarget(args);
  if (args.environment === 'production') {
    console.log(`Production destination: ${target.destination}`);
    console.log(`Production recipient: ${target.email}`);
  }
  let token: string;
  try {
    token = execFileSync('cloudflared', ['access', 'token', `-app=${target.destination}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw new Error(
      'Could not obtain a Cloudflare Access token. Authenticate with cloudflared access login.',
    );
  }
  if (!token) throw new Error('cloudflared returned no Access token.');
  const result = await requestFirstAdministratorInvitation({
    destination: target.destination,
    email: target.email,
    token,
  });
  console.log(
    JSON.stringify({
      step: 'initial-administrator-invitation',
      status: result.status,
      code: result.code,
    }),
  );
  if (result.status !== 201) process.exitCode = 1;
}

const invokedDirectly =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (invokedDirectly) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Initial invitation command failed.';
    console.error(message);
    process.exitCode = 1;
  });
}
