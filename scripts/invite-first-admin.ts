import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdminAdministratorInvitationCreateSchema } from '../src/features/identity/contract.js';
import { inviteFirstAdministratorLocally } from './local-first-admin.js';

// Local-only first-Administrator invitation command. Remote creation of the
// first Administrator moved to the SERVICE_KEY operator CLI
// (`npm run admin:create-first`, ticket #365); this command keeps issuing
// the ordinary one-time invitation against an isolated local D1 through
// `admin:setup-local` / `--persist-to`, without Cloudflare Access or any
// remote destination.
interface InviteArguments {
  readonly environment: 'local';
  readonly email: string;
  readonly persistTo: string;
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
      throw new Error('Expected --env local, --email, and --persist-to.');
    }
    if (values.has(key)) throw new Error('Duplicate command option.');
    values.set(key, value);
  }
  for (const key of values.keys()) {
    if (!['--env', '--email', '--persist-to'].includes(key)) {
      throw new Error('Unknown command option.');
    }
  }
  const environment = values.get('--env');
  const email = values.get('--email');
  if (environment === 'sandbox' || environment === 'production') {
    throw new Error(
      'Remote first Administrator creation uses admin:create-first with the deployment SERVICE_KEY. admin:invite-first is local-only.',
    );
  }
  if (environment !== 'local') {
    throw new Error('Set --env local explicitly for the local invitation command.');
  }
  if (
    typeof email !== 'string' ||
    !AdminAdministratorInvitationCreateSchema.safeParse({ email }).success
  ) {
    throw new Error('Set --email to a valid invitation recipient.');
  }
  const persistTo = values.get('--persist-to');
  if (!persistTo) {
    throw new Error('--env local requires an explicit isolated --persist-to directory.');
  }
  return { environment, email, persistTo };
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2));
  const result = await inviteFirstAdministratorLocally({
    email: args.email,
    persistTo: args.persistTo,
  });
  console.log(JSON.stringify({ step: 'initial-administrator-invitation', ...result }));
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
