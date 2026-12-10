// Service-key authorization for the one-time direct creation of the first
// Administrator (ticket #365). SERVICE_KEY is a reusable administrative
// service credential configured only as a per-environment Worker secret; in
// this delivery it authorizes solely that bootstrap. The comparison hashes
// both values and compares digests without early exit so neither length nor
// content leaks through timing, and no key material is ever logged.
export type ServiceKeyAuthorization = 'allowed' | 'disabled' | 'forbidden';

export interface ServiceKeyConfig {
  readonly environment: string;
  readonly destination: string;
  readonly serviceKey: string;
}

const ENABLED_ENVIRONMENTS: ReadonlySet<string> = new Set(['sandbox', 'production', 'test']);
const BEARER_PATTERN = /^Bearer[ \t]+([^\s]+)$/i;
const MAX_SERVICE_KEY_LENGTH = 1024;

function canonicalDestination(value: string): string | null {
  if (value.trim() === '' || value.length > 512) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

async function digestsEqual(left: string, right: string): Promise<boolean> {
  const [leftDigest, rightDigest] = await Promise.all([
    crypto.subtle.digest('SHA-256', new TextEncoder().encode(left)),
    crypto.subtle.digest('SHA-256', new TextEncoder().encode(right)),
  ]);
  const leftBytes = new Uint8Array(leftDigest);
  const rightBytes = new Uint8Array(rightDigest);
  let difference = leftBytes.length === rightBytes.length ? 0 : 1;
  for (let index = 0; index < leftBytes.length; index += 1) {
    difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return difference === 0;
}

export async function authorizeFirstAdministratorWithServiceKey(input: {
  readonly request: Request;
  readonly config: ServiceKeyConfig;
}): Promise<ServiceKeyAuthorization> {
  const destination = canonicalDestination(input.config.destination);
  if (
    !ENABLED_ENVIRONMENTS.has(input.config.environment) ||
    destination === null ||
    input.config.serviceKey.trim() === '' ||
    input.config.serviceKey.length > MAX_SERVICE_KEY_LENGTH
  ) {
    return 'disabled';
  }
  if (input.request.method !== 'POST') return 'forbidden';
  // Only the exact canonical destination of this deployment is admitted;
  // preview or arbitrary hosts never match it.
  let requestHref: string;
  try {
    requestHref = new URL(input.request.url).href;
  } catch {
    return 'forbidden';
  }
  if (requestHref !== destination) return 'forbidden';

  const authorization = input.request.headers.get('authorization');
  const presented = authorization === null ? null : BEARER_PATTERN.exec(authorization.trim())?.[1];
  if (presented === undefined || presented === null || presented.length > MAX_SERVICE_KEY_LENGTH) {
    return 'forbidden';
  }
  return (await digestsEqual(presented, input.config.serviceKey)) ? 'allowed' : 'forbidden';
}
