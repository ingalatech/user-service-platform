import { describe, expect, it } from 'vitest';
import { parseArguments } from '../../scripts/invite-first-admin.js';
import { inviteFirstAdministratorLocally } from '../../scripts/local-first-admin.js';

describe('first Administrator invitation command', () => {
  it('requires an explicit isolated persistence directory only for local mode', () => {
    expect(() => parseArguments(['--env', 'local', '--email', 'admin@example.com'])).toThrow(
      /requires an explicit isolated --persist-to/,
    );
    expect(
      parseArguments([
        '--env',
        'local',
        '--email',
        'admin@example.com',
        '--persist-to',
        '/tmp/admin-invitation-fixture',
      ]),
    ).toMatchObject({ environment: 'local', persistTo: '/tmp/admin-invitation-fixture' });
  });

  it('refuses remote environments and directs operators to the SERVICE_KEY command', () => {
    expect(() =>
      parseArguments([
        '--env',
        'sandbox',
        '--email',
        'admin@example.com',
        '--persist-to',
        '/tmp/admin-invitation-fixture',
      ]),
    ).toThrow(/admin:create-first/);
    expect(() => parseArguments(['--env', 'production', '--email', 'admin@example.com'])).toThrow(
      /admin:create-first/,
    );
    expect(() =>
      parseArguments([
        '--env',
        'local',
        '--email',
        'admin@example.com',
        '--persist-to',
        '/tmp/admin-invitation-fixture',
        '--confirm-destination',
        'https://example.test/v1/operations/first-administrator',
      ]),
    ).toThrow(/Unknown command option/);
  });

  it('refuses the usual Wrangler state before opening a local D1 proxy', async () => {
    await expect(
      inviteFirstAdministratorLocally({
        email: 'admin@example.com',
        persistTo: `${process.cwd()}/.wrangler`,
        env: {},
      }),
    ).rejects.toThrow(/isolated --persist-to directory/);
  });
});
