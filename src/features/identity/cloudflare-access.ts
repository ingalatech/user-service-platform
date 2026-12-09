import { createRemoteJWKSet, jwtVerify } from 'jose';

export interface AccessApplicationConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly destination: string;
  readonly environment: string;
}

export interface AccessPrincipal {
  readonly subject: string;
}

export type AccessKeyResolver = Parameters<typeof jwtVerify>[1];

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function validConfig(config: AccessApplicationConfig): URL | null {
  if (!['sandbox', 'production', 'test'].includes(config.environment)) return null;
  try {
    const issuer = new URL(config.issuer);
    const destination = new URL(config.destination);
    if (
      issuer.protocol !== 'https:' ||
      issuer.pathname !== '/' ||
      issuer.search !== '' ||
      issuer.hash !== '' ||
      destination.protocol !== 'https:' ||
      destination.username !== '' ||
      destination.password !== '' ||
      destination.search !== '' ||
      destination.hash !== '' ||
      config.audience.trim() === ''
    )
      return null;
    return destination;
  } catch {
    return null;
  }
}

export async function authorizeInitialAdministratorInvitation(input: {
  readonly request: Request;
  readonly config: AccessApplicationConfig;
  readonly keyResolver?: AccessKeyResolver;
}): Promise<AccessPrincipal | null> {
  const destination = validConfig(input.config);
  if (destination === null || input.request.method !== 'POST') return null;
  const requestUrl = new URL(input.request.url);
  if (requestUrl.href !== destination.href) return null;

  const assertion = input.request.headers.get('cf-access-jwt-assertion');
  if (assertion === null || assertion.length > 16_384) return null;
  try {
    const keys =
      input.keyResolver ??
      keySets.get(input.config.issuer) ??
      (() => {
        const remote = createRemoteJWKSet(new URL('/cdn-cgi/access/certs', input.config.issuer));
        keySets.set(input.config.issuer, remote);
        return remote;
      })();
    const { payload } = await jwtVerify(assertion, keys, {
      issuer: input.config.issuer,
      audience: input.config.audience,
      algorithms: ['RS256'],
    });
    if (typeof payload.sub !== 'string' || payload.sub.length === 0) return null;
    return { subject: payload.sub };
  } catch {
    return null;
  }
}
