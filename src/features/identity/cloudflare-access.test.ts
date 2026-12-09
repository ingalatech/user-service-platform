import { describe, expect, it } from 'vitest';
import { generateKeyPair, SignJWT } from 'jose';
import { authorizeInitialAdministratorInvitation } from './cloudflare-access.js';

const issuer = 'https://team.cloudflareaccess.com';
const audience = 'environment-specific-access-app';
const destination = 'https://sandbox.example.test/v1/operations/administrator-invitation';

describe('Cloudflare Access authorization for initial Administrator invitation', () => {
  it('accepts only a signed token with the configured issuer, audience, and exact destination', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const token = await new SignJWT({ email: 'untrusted-header@example.com' })
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject('fixture-access-subject')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    const resolver = () => Promise.resolve(publicKey);
    const request = new Request(destination, {
      method: 'POST',
      headers: {
        'cf-access-jwt-assertion': token,
        'cf-access-authenticated-user-email': 'spoofed@example.com',
      },
    });

    await expect(
      authorizeInitialAdministratorInvitation({
        request,
        config: { environment: 'sandbox', issuer, audience, destination },
        keyResolver: resolver,
      }),
    ).resolves.toEqual({ subject: 'fixture-access-subject' });
  });

  it('rejects a bad signature, wrong issuer, wrong audience, preview destination, and missing assertion', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const { privateKey: otherPrivateKey } = await generateKeyPair('RS256');
    const makeToken = (options: { iss?: string; aud?: string; key?: typeof privateKey } = {}) =>
      new SignJWT({})
        .setProtectedHeader({ alg: 'RS256', kid: 'fixture-key' })
        .setIssuer(options.iss ?? issuer)
        .setAudience(options.aud ?? audience)
        .setSubject('fixture-subject')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(options.key ?? privateKey);
    const resolver = () => Promise.resolve(publicKey);
    const config = { environment: 'sandbox', issuer, audience, destination };
    const assertDenied = async (token: string, url = destination) => {
      expect(
        await authorizeInitialAdministratorInvitation({
          request: new Request(url, {
            method: 'POST',
            headers: { 'cf-access-jwt-assertion': token },
          }),
          config,
          keyResolver: resolver,
        }),
      ).toBeNull();
    };

    await assertDenied(await makeToken({ key: otherPrivateKey }));
    await assertDenied(await makeToken({ iss: 'https://other.cloudflareaccess.com' }));
    await assertDenied(await makeToken({ aud: 'another-environment' }));
    await assertDenied(
      await makeToken(),
      'https://preview.example.test/v1/operations/administrator-invitation',
    );
    await expect(
      authorizeInitialAdministratorInvitation({
        request: new Request(destination, { method: 'POST' }),
        config,
        keyResolver: resolver,
      }),
    ).resolves.toBeNull();
  });

  it('fails closed when Access configuration is absent, local, malformed, or attached to another method', async () => {
    const request = new Request(destination, { method: 'GET' });
    await expect(
      authorizeInitialAdministratorInvitation({
        request,
        config: { environment: 'preview', issuer, audience, destination },
      }),
    ).resolves.toBeNull();
    await expect(
      authorizeInitialAdministratorInvitation({
        request,
        config: { environment: 'production', issuer, audience: '', destination },
      }),
    ).resolves.toBeNull();
  });
});
