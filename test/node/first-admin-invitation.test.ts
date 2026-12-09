import { describe, expect, it } from 'vitest';
import {
  requestFirstAdministratorInvitation,
  resolveInitialInvitationTarget,
} from '../../scripts/invite-first-admin.js';

describe('first Administrator invitation command', () => {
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
