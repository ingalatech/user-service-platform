import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { exportJWK, generateKeyPair } from 'jose';
import { chromium, type Browser, type Page } from 'playwright-core';

// Real Chromium -> real local Worker/D1 OAuth navigation test. The browser
// blocks third-party cookies; a local HTTPS fixture simulates Google's
// authorization endpoint and the Worker simulates Google's token endpoint.
// No browser cookies are injected and no repository .env or persisted D1 is
// read or used.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const exec = promisify(execFile);
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Google redirect browser assertion: ${message}`);
}

async function command(label: string, args: string[], cwd: string): Promise<void> {
  try {
    await exec(process.execPath, args, { cwd, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  } catch (cause) {
    throw new Error(`Google redirect browser setup failed: ${label}`, { cause });
  }
}

async function availablePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  const address = server.address();
  assert(address !== null && typeof address !== 'string', 'TCP port allocated');
  const port = address.port;
  await new Promise<void>((done, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else done();
    });
  });
  return port;
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((done, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else done();
    });
  });
}

function startHttpsProxy(input: {
  readonly tls: { readonly key: Buffer; readonly cert: Buffer };
  readonly workerOrigin: string;
  readonly recordNavigationFetchSite: (isCrossSite: boolean) => void;
}): Promise<Server> {
  const server = createHttpsServer(input.tls, (incoming, outgoing) => {
    void (async () => {
      const requestUrl = new URL(incoming.url ?? '/', 'https://fixture.invalid');
      if (requestUrl.pathname === '/v1/auth/google/redirect/navigation') {
        input.recordNavigationFetchSite(incoming.headers['sec-fetch-site'] === 'cross-site');
      }
      if (
        incoming.headers.host?.startsWith('accounts.fixture.test:') &&
        requestUrl.pathname === '/__mock-google'
      ) {
        const authorization = new URL(requestUrl.searchParams.get('authorization') ?? '');
        const state = authorization.searchParams.get('state');
        const nonce = authorization.searchParams.get('nonce');
        if (
          authorization.origin !== 'https://accounts.google.com' ||
          authorization.pathname !== '/o/oauth2/v2/auth' ||
          state === null ||
          nonce === null ||
          authorization.searchParams.get('code_challenge_method') !== 'S256' ||
          authorization.searchParams.has('code_verifier')
        ) {
          outgoing.writeHead(400);
          outgoing.end();
          return;
        }
        const configured = await fetch(`${input.workerOrigin}/__fixture/oauth-nonce`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ nonce }),
        });
        if (!configured.ok) {
          outgoing.writeHead(500);
          outgoing.end();
          return;
        }
        const callbackHost = incoming.headers.host.replace(
          'accounts.fixture.test',
          'identity.fixture.test',
        );
        const callback = new URL('/v1/auth/google/callback', `https://${callbackHost}`);
        callback.searchParams.set('state', state);
        callback.searchParams.set('code', 'fixture-google-code');
        outgoing.writeHead(302, { location: callback.toString() });
        outgoing.end();
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value !== undefined && name !== 'host' && name !== 'connection') {
          headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        }
      }
      const body =
        incoming.method === 'GET' || incoming.method === 'HEAD'
          ? undefined
          : await new Promise<Buffer>((resolveBody, rejectBody) => {
              const chunks: Buffer[] = [];
              incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
              incoming.on('end', () => {
                resolveBody(Buffer.concat(chunks));
              });
              incoming.on('error', rejectBody);
            });
      const upstream = await fetch(new URL(incoming.url ?? '/', input.workerOrigin), {
        method: incoming.method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: 'manual',
      });
      const responseHeaders: Record<string, string | string[]> = {};
      upstream.headers.forEach((value, name) => {
        if (name !== 'content-encoding' && name !== 'content-length') {
          responseHeaders[name] = value;
        }
      });
      const cookies = upstream.headers.getSetCookie();
      if (cookies.length > 0) {
        responseHeaders['set-cookie'] = cookies.map((cookie) =>
          /;\s*secure(?:;|$)/i.test(cookie) ? cookie : `${cookie}; Secure`,
        );
      }
      outgoing.writeHead(upstream.status, responseHeaders);
      outgoing.end(Buffer.from(await upstream.arrayBuffer()));
    })().catch((cause: unknown) => {
      outgoing.writeHead(502, { 'content-type': 'text/plain' });
      outgoing.end(cause instanceof Error ? cause.message : 'Worker proxy failed');
    });
  });
  return new Promise<Server>((done, reject) => {
    let listening = false;
    server.on('error', (error) => {
      if (!listening) reject(error);
    });
    server.listen(0, '0.0.0.0', () => {
      listening = true;
      done(server);
    });
  });
}

async function stopWorker(child: ChildProcess): Promise<void> {
  const running = () => {
    if (process.platform === 'win32') return child.exitCode === null && child.signalCode === null;
    if (child.pid === undefined) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  if (!running()) return;
  const kill = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    try {
      if (process.platform === 'win32') child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch {
      /* Already exited. */
    }
  };
  kill('SIGTERM');
  for (let index = 0; index < 20 && running(); index++) await pause(100);
  if (running()) kill('SIGKILL');
}

function htmlResponse(body: string): { readonly statusCode: number; readonly body: string } {
  return {
    statusCode: 200,
    body: `<!doctype html><html><head><meta charset="utf-8"><title>OAuth fixture</title></head><body>${body}</body></html>`,
  };
}

function startFrontend(input: { readonly serviceOrigin: string }): Promise<Server> {
  const server = createServer((request, response) => {
    const consumerOrigin = `http://${request.headers.host ?? '127.0.0.1'}`;
    const requestUrl = new URL(request.url ?? '/', consumerOrigin);
    const pathname = requestUrl.pathname;
    if (pathname === '/oauth/start') {
      const page = htmlResponse(`<script>
        const bytes = crypto.getRandomValues(new Uint8Array(32));
        const verifier = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
        sessionStorage.setItem('oauth-navigation-verifier', verifier);
        const form = document.createElement('form');
        form.method = 'POST';
        form.action = ${JSON.stringify(`${input.serviceOrigin}/v1/auth/google/redirect/navigation`)};
        const field = document.createElement('input');
        field.type = 'hidden';
        field.name = 'verifier';
        field.value = verifier;
        form.append(field);
        document.body.append(form);
        form.submit();
      </script>`);
      response.writeHead(page.statusCode, { 'content-type': 'text/html; charset=utf-8' });
      response.end(page.body);
      return;
    }
    if (pathname === '/auth/complete') {
      const page = htmlResponse(`<script>
        (async () => {
          const params = new URLSearchParams(location.search);
          const code = params.get('code');
          const verifier = sessionStorage.getItem('oauth-navigation-verifier');
          const response = await fetch(${JSON.stringify(`${input.serviceOrigin}/v1/auth/google/redirect/exchange`)}, {
            method: 'POST',
            credentials: 'omit',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ code, verifier })
          });
          const credentials = response.ok ? await response.json() : null;
          sessionStorage.removeItem('oauth-navigation-verifier');
          const me = credentials && typeof credentials.accessToken === 'string'
            ? await fetch(${JSON.stringify(`${input.serviceOrigin}/v1/me`)}, {
                credentials: 'omit',
                headers: { authorization: 'Bearer ' + credentials.accessToken }
              })
            : null;
          const identity = me && me.ok ? await me.json() : null;
          document.body.dataset.oauthResult = JSON.stringify({
            exchangeStatus: response.status,
            meStatus: me?.status ?? null,
            email: identity?.email ?? null,
            serviceCodeInReturn: /^[a-f0-9]{64}$/.test(code ?? ''),
            googleCodeInReturn: code === 'fixture-google-code',
            jwtInReturn: params.has('accessToken') || params.has('refreshToken')
          });
        })().catch(() => {
          document.body.dataset.oauthError = 'OAuth navigation fixture failed';
        });
      </script>`);
      response.writeHead(page.statusCode, { 'content-type': 'text/html; charset=utf-8' });
      response.end(page.body);
      return;
    }
    const page = htmlResponse('<h1>Loopback Consumer</h1>');
    response.writeHead(page.statusCode, { 'content-type': 'text/html; charset=utf-8' });
    response.end(page.body);
  });
  return new Promise<Server>((done, reject) => {
    let listening = false;
    server.on('error', (error) => {
      if (!listening) reject(error);
    });
    server.listen(0, '0.0.0.0', () => {
      listening = true;
      done(server);
    });
  });
}

export async function runGoogleRedirectNavigationBrowserTest(): Promise<void> {
  const state = await mkdtemp(join(tmpdir(), 'user-service-google-navigation-'));
  let worker: ChildProcess | undefined;
  let browser: Browser | undefined;
  let frontend: Server | undefined;
  let serviceProxy: Server | undefined;
  let diagnosticPage: Page | undefined;
  let workerOutput = '';
  let phase = 'fixture setup';
  const blockedCookieReasons: string[] = [];
  const evidence = {
    navigationSetCookiePresent: false,
    temporaryCookieWasLax: false,
    temporaryCookieWasSecure: false,
    temporaryCookieStored: false,
    cookieStoredAtProvider: false,
    callbackCookiePresent: false,
    callbackCookieBlockingReasons: [] as string[],
    callbackCookiePolicyEvidence: 'not-observed',
    callbackStatus: 0,
    callbackProblemCode: 'not-observed',
    responsePathStatuses: [] as string[],
    failedRequestReasons: [] as string[],
    pageErrorNames: [] as string[],
    completionResultPresent: false,
    completionErrorPresent: false,
    exchangeStatus: 0,
    meStatus: 0,
    fixtureIdentityMatched: false,
    returnedServiceCodeOnly: false,
    jwtAbsentFromReturn: false,
    formFetchMetadataCrossSite: false,
  };
  try {
    const workerPort = await availablePort();
    const workerOrigin = `http://127.0.0.1:${String(workerPort)}`;
    const tlsKey = join(state, 'consumer-key.pem');
    const tlsCert = join(state, 'consumer-cert.pem');
    await exec(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        tlsKey,
        '-out',
        tlsCert,
        '-days',
        '1',
        '-subj',
        '/CN=identity.fixture.test',
        '-addext',
        'subjectAltName=DNS:identity.fixture.test,DNS:accounts.fixture.test',
      ],
      { timeout: 30_000 },
    );
    const tls = { key: await readFile(tlsKey), cert: await readFile(tlsCert) };
    serviceProxy = await startHttpsProxy({
      tls,
      workerOrigin,
      recordNavigationFetchSite: (isCrossSite) => {
        evidence.formFetchMetadataCrossSite = isCrossSite;
      },
    });
    const serviceAddress = serviceProxy.address();
    assert(serviceAddress !== null && typeof serviceAddress !== 'string', 'HTTPS proxy bound');
    const serviceOrigin = `https://identity.fixture.test:${String(serviceAddress.port)}`;
    const googleMockOrigin = `https://accounts.fixture.test:${String(serviceAddress.port)}`;
    frontend = await startFrontend({ serviceOrigin });
    const frontendAddress = frontend.address();
    assert(frontendAddress !== null && typeof frontendAddress !== 'string', 'frontend bound');
    const consumerPort = frontendAddress.port;
    const consumerOrigin = `http://127.0.0.1:${String(consumerPort)}`;

    const googleKeyPair = await generateKeyPair('RS256', {
      modulusLength: 2048,
      extractable: true,
    });
    const googlePublicJwk = {
      ...(await exportJWK(googleKeyPair.publicKey)),
      kid: 'navigation-fixture',
    };
    const googlePrivateJwk = await exportJWK(googleKeyPair.privateKey);
    const config = join(state, 'wrangler.jsonc');
    const persist = join(state, 'd1');
    const assets = join(state, 'assets');
    const entry = join(state, 'fixture-worker.ts');
    await mkdir(assets, { recursive: true });
    await writeFile(join(assets, 'index.html'), '<!doctype html><title>fixture assets</title>');
    const joseEntry = join(root, 'node_modules/jose/dist/webapi/index.js');
    await writeFile(
      entry,
      `
import { SignJWT, importJWK } from ${JSON.stringify(joseEntry)};
const privateKey = await importJWK(${JSON.stringify(googlePrivateJwk)}, 'RS256');
const publicKey = crypto.subtle.importKey(
  'jwk',
  ${JSON.stringify(googlePublicJwk)},
  { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
  false,
  ['verify'],
);
const nativeFetch = globalThis.fetch.bind(globalThis);
let activeNonce = '';
globalThis.fetch = async (input, init) => {
  const request = input instanceof Request ? input.clone() : new Request(input, init);
  if (request.url !== 'https://oauth2.googleapis.com/token') return nativeFetch(input, init);
  const form = new URLSearchParams(await request.text());
  if (form.get('code') !== 'fixture-google-code' || !form.get('code_verifier')) {
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  }
  const issuedAt = Math.floor(Date.now() / 1000);
  const idToken = await new SignJWT({
    nonce: activeNonce,
    email: 'oauth-navigation-reader@gmail.com',
    email_verified: true,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'navigation-fixture' })
    .setIssuer('https://accounts.google.com')
    .setAudience('1234567890-navigation-fixture.apps.googleusercontent.com')
    .setSubject('oauth-navigation-reader-subject')
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 300)
    .sign(privateKey);
  return Response.json({
    id_token: idToken,
    access_token: 'fixture-provider-access-token-not-persisted',
    token_type: 'Bearer',
    expires_in: 3600,
    scope: 'openid email profile',
  });
};
const { createApp } = await import(${JSON.stringify(join(root, 'src/app.ts'))});
const app = createApp({ googleCredentialKeyResolver: async () => publicKey });
const backendOrigin = ${JSON.stringify(serviceOrigin)};
export default {
  async fetch(request, env, context) {
    const url = new URL(request.url);
    if (url.pathname === '/__fixture/oauth-nonce' && request.method === 'POST') {
      const body = await request.json();
      activeNonce = typeof body.nonce === 'string' ? body.nonce : '';
      return Response.json({ configured: activeNonce.length > 0 }, {
        headers: { 'cache-control': 'no-store' },
      });
    }
    const externalUrl = new URL(url.pathname + url.search, backendOrigin);
    const externalRequest = new Request(externalUrl, request);
    const response = await app.fetch(externalRequest, env, context);
    if (url.pathname === '/v1/auth/google/redirect/navigation' && response.status === 303) {
      const headers = new Headers(response.headers);
      const authorizationUrl = headers.get('location');
      if (authorizationUrl) {
        headers.set(
          'location',
          ${JSON.stringify(googleMockOrigin)} +
            '/__mock-google?authorization=' + encodeURIComponent(authorizationUrl),
        );
      }
      return new Response(null, { status: 303, headers });
    }
    return response;
  }
};
`,
    );

    const original = await readFile(join(root, 'wrangler.jsonc'), 'utf8');
    const vars = {
      ENVIRONMENT: 'local',
      AUTH_CONSUMER_ORIGINS: consumerOrigin,
      AUTH_GOOGLE_REDIRECT_ENABLED: 'true',
      AUTH_GOOGLE_CLIENT_ID: '1234567890-navigation-fixture.apps.googleusercontent.com',
      AUTH_GOOGLE_REDIRECT_URI: `${serviceOrigin}/v1/auth/google/callback`,
      AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
        [consumerOrigin]: `${consumerOrigin}/auth/complete`,
      }),
      AUTH_GOOGLE_CLIENT_SECRET: 'fixture-only-oauth-client-secret',
      BETTER_AUTH_SECRET: 'fixture-only-better-auth-secret-for-navigation-test',
    };
    await writeFile(
      config,
      original
        .replace(
          '"$schema": "./node_modules/wrangler/config-schema.json"',
          `"$schema": ${JSON.stringify(join(root, 'node_modules/wrangler/config-schema.json'))}`,
        )
        .replace('"main": "src/index.ts"', `"main": ${JSON.stringify(entry)}`)
        .replace('"directory": "./admin/dist"', `"directory": ${JSON.stringify(assets)}`)
        .replace(
          '"migrations_dir": "drizzle"',
          `"migrations_dir": ${JSON.stringify(join(root, 'drizzle'))}`,
        )
        .replace(/"vars":\s*\{\s*"ENVIRONMENT": "local",\s*\}/, `"vars": ${JSON.stringify(vars)}`),
    );

    const cli = join(root, 'node_modules/wrangler/bin/wrangler.js');
    const flags = ['--config', config, '--local', '--persist-to', persist];
    await command(
      'isolated local D1 migrations',
      [cli, 'd1', 'migrations', 'apply', 'DB', ...flags],
      state,
    );

    const inspectorPort = await availablePort();
    const processState = { spawnFailed: false };
    worker = spawn(
      process.execPath,
      [
        cli,
        'dev',
        ...flags,
        '--ip',
        '127.0.0.1',
        '--port',
        String(workerPort),
        '--inspector-port',
        String(inspectorPort),
      ],
      { cwd: state, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' },
    );
    worker.stdout?.on('data', (chunk: Buffer) => (workerOutput += chunk.toString()));
    worker.stderr?.on('data', (chunk: Buffer) => (workerOutput += chunk.toString()));
    worker.once('error', () => {
      processState.spawnFailed = true;
    });
    let ready = false;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      assert(
        !processState.spawnFailed && worker.exitCode === null && worker.signalCode === null,
        'Worker remains running',
      );
      try {
        const response = await fetch(`${workerOrigin}/v1/health`, {
          signal: AbortSignal.timeout(5_000),
        });
        await response.arrayBuffer();
        ready = response.ok;
      } catch {
        /* Worker is still starting. */
      }
      if (ready) break;
      await pause(250);
    }
    assert(ready, `real local Worker/D1 ready; ${workerOutput.slice(-2500)}`);

    phase = 'Chromium with third-party cookies disabled';
    const executablePath = [
      process.env.CHROME_PATH,
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
    ].find((path) => path !== undefined && existsSync(path));
    if (executablePath === undefined) {
      await command(
        'pinned Chromium installation',
        [join(root, 'node_modules/playwright-core/cli.js'), 'install', 'chromium', '--only-shell'],
        root,
      );
    }
    browser = await chromium.launch({
      ...(executablePath === undefined ? {} : { executablePath }),
      headless: true,
      timeout: 30_000,
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-third-party-cookies',
        '--ignore-certificate-errors',
        '--host-resolver-rules=MAP identity.fixture.test 127.0.0.1, MAP accounts.fixture.test 127.0.0.1',
      ],
    });
    const context = await browser.newContext({ serviceWorkers: 'block', ignoreHTTPSErrors: true });
    const page = await context.newPage();
    diagnosticPage = page;
    page.setDefaultTimeout(20_000);
    page.on('requestfailed', (request) => {
      const failure = request.failure();
      evidence.failedRequestReasons.push(
        `${new URL(request.url()).pathname}:${failure?.errorText ?? 'unknown'}`,
      );
    });
    page.on('pageerror', (error) => evidence.pageErrorNames.push(error.name));
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    const cdpRequestUrls = new Map<string, string>();
    const pendingCookieAssociations = new Map<
      string,
      { cookie: { name: string }; blockedReasons: string[] }[]
    >();
    const inspectCallbackCookie = (
      requestId: string,
      associatedCookies: {
        cookie: { name: string };
        blockedReasons: string[];
      }[],
    ) => {
      const requestUrl = cdpRequestUrls.get(requestId);
      if (requestUrl === undefined || new URL(requestUrl).pathname !== '/v1/auth/google/callback') {
        return;
      }
      const oauthCookies = associatedCookies.filter((item) =>
        item.cookie.name.includes('oauth_state'),
      );
      evidence.callbackCookiePresent = oauthCookies.some(
        (item) => item.blockedReasons.length === 0,
      );
      evidence.callbackCookiePolicyEvidence =
        oauthCookies.length === 0
          ? 'cookie-not-associated'
          : oauthCookies.flatMap((item) => item.blockedReasons).join(',') || 'associated-unblocked';
    };
    cdp.on('Network.requestWillBeSent', (event) => {
      cdpRequestUrls.set(event.requestId, event.request.url);
      const pending = pendingCookieAssociations.get(event.requestId);
      if (pending !== undefined) inspectCallbackCookie(event.requestId, pending);
    });
    cdp.on('Network.responseReceivedExtraInfo', (event) => {
      for (const blocked of event.blockedCookies) {
        blockedCookieReasons.push(
          `${blocked.cookie?.name ?? 'unknown'}:${blocked.blockedReasons.join(',')}`,
        );
      }
    });
    cdp.on('Network.requestWillBeSentExtraInfo', (event) => {
      pendingCookieAssociations.set(event.requestId, event.associatedCookies);
      inspectCallbackCookie(event.requestId, event.associatedCookies);
      for (const associated of event.associatedCookies) {
        if (
          associated.cookie.name.includes('oauth_state') &&
          associated.blockedReasons.length > 0
        ) {
          blockedCookieReasons.push(
            `${associated.cookie.name}:${associated.blockedReasons.join(',')}`,
          );
          if (
            cdpRequestUrls.get(event.requestId) !== undefined &&
            new URL(cdpRequestUrls.get(event.requestId) ?? '').pathname ===
              '/v1/auth/google/callback'
          ) {
            evidence.callbackCookieBlockingReasons.push(associated.blockedReasons.join(','));
          }
        }
      }
    });

    let authorizationRedirectObserved = false;
    let exchangeSentWithoutCookies = false;
    let navigationGrantExact = false;
    const topLevelCallbacks = new Set<string>();
    const formNavigationRequests = new Set<string>();
    const formsWithExactOrigin = new Set<string>();
    const formsWithBodyOnlyVerifier = new Set<string>();

    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.hostname === 'accounts.fixture.test') {
        void context.cookies(`${serviceOrigin}/v1/auth/google/callback`).then((cookies) => {
          evidence.cookieStoredAtProvider = cookies.some((cookie) =>
            cookie.name.includes('oauth_state'),
          );
        });
      }
      if (url.origin === serviceOrigin && url.pathname === '/v1/auth/google/redirect/navigation') {
        const headers = request.headers();
        if (request.isNavigationRequest() && request.method() === 'POST') {
          formNavigationRequests.add(request.url());
        }
        if (headers.origin === consumerOrigin) formsWithExactOrigin.add(request.url());
        const body = request.postData() ?? '';
        const submitted = new URLSearchParams(body);
        if (
          [...submitted.keys()].join(',') === 'verifier' &&
          /^[a-f0-9]{64}$/.test(submitted.get('verifier') ?? '')
        ) {
          formsWithBodyOnlyVerifier.add(request.url());
        }
      }
      if (url.origin === serviceOrigin && url.pathname === '/v1/auth/google/callback') {
        if (request.isNavigationRequest() && request.method() === 'GET') {
          topLevelCallbacks.add(`${url.origin}${url.pathname}`);
        }
      }
      if (url.origin === serviceOrigin && url.pathname === '/v1/auth/google/redirect/exchange') {
        exchangeSentWithoutCookies = request.headers().cookie === undefined;
      }
    });
    page.on('response', async (response) => {
      const url = new URL(response.url());
      evidence.responsePathStatuses.push(
        `${url.hostname}${url.pathname}:${String(response.status())}`,
      );
      if (url.origin === serviceOrigin && url.pathname === '/v1/auth/google/redirect/navigation') {
        const headers = await response.allHeaders();
        authorizationRedirectObserved = response.status() === 303;
        navigationGrantExact = headers['access-control-allow-origin'] === consumerOrigin;
        const setCookie = headers['set-cookie'] ?? '';
        evidence.navigationSetCookiePresent = setCookie.length > 0;
        evidence.temporaryCookieWasLax = /SameSite=Lax/i.test(setCookie);
        evidence.temporaryCookieWasSecure = /;\s*Secure(?:;|$)/i.test(setCookie);
        const storedCookies = await context.cookies(`${serviceOrigin}/v1/auth/google/callback`);
        evidence.temporaryCookieStored = storedCookies.some((cookie) =>
          cookie.name.includes('oauth_state'),
        );
      }
      if (url.origin === serviceOrigin && url.pathname === '/v1/auth/google/callback') {
        evidence.callbackStatus = response.status();
        if (response.status() >= 400) {
          const problem: unknown = await response.json().catch(() => null);
          if (
            typeof problem === 'object' &&
            problem !== null &&
            'code' in problem &&
            typeof problem.code === 'string'
          ) {
            evidence.callbackProblemCode = problem.code;
          }
        }
      }
    });
    phase = 'top-level form OAuth round trip and code exchange';
    await page.goto(`${consumerOrigin}/oauth/start`);
    await page.waitForFunction(
      `document.body.dataset.oauthResult !== undefined || Boolean(document.body.dataset.oauthError)`,
    );
    const result = await page.locator('body').getAttribute('data-oauth-result');
    evidence.completionResultPresent = result !== null;
    assert(result !== null, 'consumer completion exchanged credentials and resolved /v1/me');
    const parsed = JSON.parse(result) as {
      readonly exchangeStatus: number;
      readonly meStatus: number | null;
      readonly email: string | null;
      readonly serviceCodeInReturn: boolean;
      readonly googleCodeInReturn: boolean;
      readonly jwtInReturn: boolean;
    };
    evidence.exchangeStatus = parsed.exchangeStatus;
    evidence.meStatus = parsed.meStatus ?? 0;
    evidence.fixtureIdentityMatched = parsed.email === 'oauth-navigation-reader@gmail.com';
    evidence.returnedServiceCodeOnly = parsed.serviceCodeInReturn && !parsed.googleCodeInReturn;
    evidence.jwtAbsentFromReturn = !parsed.jwtInReturn;
    const navigationRequestUrl = `${serviceOrigin}/v1/auth/google/redirect/navigation`;
    assert(
      formNavigationRequests.has(navigationRequestUrl),
      'start request was an HTML form POST navigation',
    );
    assert(
      formsWithExactOrigin.has(navigationRequestUrl) &&
        new URL(consumerOrigin).origin !== new URL(serviceOrigin).origin,
      'browser sent the exact HTTP loopback Consumer Origin to the cross-site HTTPS backend',
    );
    assert(
      evidence.formFetchMetadataCrossSite,
      'Chromium marked the form POST as Sec-Fetch-Site cross-site',
    );
    assert(
      formsWithBodyOnlyVerifier.has(navigationRequestUrl),
      'verifier appeared only in the form body, never the URL',
    );
    assert(
      authorizationRedirectObserved,
      'Worker returned a redirect to the Google authorization URL',
    );
    assert(
      navigationGrantExact,
      'navigation response grants only the exact registered CORS Origin',
    );
    assert(evidence.navigationSetCookiePresent, 'real navigation response included Set-Cookie');
    assert(
      evidence.temporaryCookieWasLax,
      'Worker set the temporary OAuth cookie with SameSite=Lax',
    );
    assert(
      evidence.temporaryCookieWasSecure,
      'HTTPS backend set the temporary OAuth cookie Secure',
    );
    const callbackUrl = `${serviceOrigin}/v1/auth/google/callback`;
    assert(
      topLevelCallbacks.has(callbackUrl) && evidence.callbackCookiePresent,
      'browser sent its state cookie on the top-level callback',
    );
    assert(exchangeSentWithoutCookies, 'cross-site code exchange used no cookies');
    assert(
      parsed.exchangeStatus === 200 &&
        parsed.meStatus === 200 &&
        parsed.email === 'oauth-navigation-reader@gmail.com',
      'opaque code exchanged for Reader JWT and authenticated /v1/me without a cookie',
    );
    assert(
      parsed.serviceCodeInReturn && !parsed.googleCodeInReturn,
      'return carried only the service code',
    );
    assert(!parsed.jwtInReturn, 'return URL contained no JWT');
    assert(
      !(await context.cookies(serviceOrigin)).some(
        (cookie) => !cookie.httpOnly && cookie.name.includes('oauth_state'),
      ),
      'OAuth state cookie remains HttpOnly',
    );

    await context.close();
    console.log(
      'Google redirect navigation browser acceptance passed: cross-site top-level form, third-party cookies disabled, browser-managed Lax state cookie, simulated Google callback, opaque-code exchange and Bearer /v1/me.',
    );
  } catch (cause) {
    if (diagnosticPage !== undefined && !diagnosticPage.isClosed()) {
      evidence.completionResultPresent =
        (await diagnosticPage
          .locator('body')
          .getAttribute('data-oauth-result')
          .catch(() => null)) !== null;
      evidence.completionErrorPresent =
        (await diagnosticPage
          .locator('body')
          .getAttribute('data-oauth-error')
          .catch(() => null)) !== null;
      const summary = await Promise.race([
        Promise.resolve(diagnosticPage.url()).then((href) =>
          JSON.stringify({ path: new URL(href).pathname }),
        ),
        pause(2000).then(() => 'Browser diagnostics timed out'),
      ]);
      console.info('Google redirect browser evidence:', {
        location: summary.slice(0, 160),
        navigationSetCookiePresent: evidence.navigationSetCookiePresent,
        temporaryCookieWasLax: evidence.temporaryCookieWasLax,
        temporaryCookieWasSecure: evidence.temporaryCookieWasSecure,
        temporaryCookieStored: evidence.temporaryCookieStored,
        cookieStoredAtProvider: evidence.cookieStoredAtProvider,
        callbackCookiePresent: evidence.callbackCookiePresent,
        callbackCookieBlockingReasons: evidence.callbackCookieBlockingReasons,
        callbackCookiePolicyEvidence: evidence.callbackCookiePolicyEvidence,
        callbackStatus: evidence.callbackStatus,
        callbackProblemCode: evidence.callbackProblemCode,
        responsePathStatuses: evidence.responsePathStatuses,
        failedRequestReasons: evidence.failedRequestReasons,
        pageErrorNames: evidence.pageErrorNames,
        completionResultPresent: evidence.completionResultPresent,
        completionErrorPresent: evidence.completionErrorPresent,
        exchangeStatus: evidence.exchangeStatus,
        meStatus: evidence.meStatus,
        fixtureIdentityMatched: evidence.fixtureIdentityMatched,
        returnedServiceCodeOnly: evidence.returnedServiceCodeOnly,
        jwtAbsentFromReturn: evidence.jwtAbsentFromReturn,
        formFetchMetadataCrossSite: evidence.formFetchMetadataCrossSite,
        chromiumBlockedCookieReasons: blockedCookieReasons,
      });
    }
    throw new Error(`Google redirect navigation browser acceptance failed during ${phase}`, {
      cause,
    });
  } finally {
    try {
      await browser?.close();
    } finally {
      if (frontend !== undefined) await closeServer(frontend).catch(() => undefined);
      if (serviceProxy !== undefined) await closeServer(serviceProxy).catch(() => undefined);
      if (worker !== undefined) await stopWorker(worker);
      await rm(state, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runGoogleRedirectNavigationBrowserTest().catch((cause: unknown) => {
    const failure = cause instanceof Error ? cause.message : 'Unknown fixture failure';
    console.error(`Google redirect navigation browser acceptance failed: ${failure}`);
    process.exitCode = 1;
  });
}
