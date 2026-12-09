import { describe, expect, it } from 'vitest';
import {
  parseArguments,
  requestFirstAdministratorInvitation,
  resolveInitialInvitationTarget,
} from '../../scripts/invite-first-admin.js';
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
    expect(() =>
      parseArguments([
        '--env',
        'sandbox',
        '--email',
        'admin@example.com',
        '--persist-to',
        '/tmp/admin-invitation-fixture',
      ]),
    ).toThrow(/only supported with --env local/);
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

  it('does not operate until an approved Access destination, issuer, and audience are configured', () => {
    expect(() =>
      resolveInitialInvitationTarget({
        environment: 'sandbox',
        email: 'admin@example.com',
      }),
    ).toThrow(/disabled until Access is approved and configured/);
  });

  it('sends only the recipient and an Access token to the exact configured endpoint', async () => {
    let captured: Request | undefined;
    const result = await requestFirstAdministratorInvitation({
      destination: 'https://sandbox.example.test/v1/operations/administrator-invitation',
      email: 'admin@example.com',
      token: 'fixture-access-token',
      fetcher: (input, init) => {
        captured = new Request(input, init);
        return Promise.resolve(Response.json({ requested: true }, { status: 201 }));
      },
    });
    expect(result).toEqual({ status: 201, code: 'requested' });
    expect(captured?.url).toBe(
      'https://sandbox.example.test/v1/operations/administrator-invitation',
    );
    expect(captured?.headers.get('cf-access-token')).toBe('fixture-access-token');
    expect(await captured?.json()).toEqual({ email: 'admin@example.com' });
  });

  it('never includes an Access token in the returned outcome', async () => {
    const secret = 'token-must-not-appear-in-output';
    const result = await requestFirstAdministratorInvitation({
      destination: 'https://sandbox.example.test/v1/operations/administrator-invitation',
      email: 'admin@example.com',
      token: secret,
      fetcher: () => Promise.resolve(Response.json({ code: 'forbidden' }, { status: 403 })),
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result).toEqual({ status: 403, code: 'forbidden' });
  });
});
