import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium, type Browser, type Page } from 'playwright-core';

// Direct-browser consumer transport acceptance (spec #164, ADR-0013).
//
// A real Chromium document at one origin talks to a real built Worker/D1 at a
// different same-site origin using the exact credentialed-CORS contract. Two
// distinct hostnames (mapped to loopback through Chromium's own resolver, not
// `/etc/hosts`) are required: ports on a single hostname cannot prove the
// Reader Bearer credentials stay in memory and never enter a service cookie.
//
// No API responses are mocked; the fixture database is a disposable mkdtemp
// D1. Registration and email verification both run from the approved browser
// document through the real public HTTP seams. A fixture-only mailbox exposes
// the token captured by the injected AuthMailer; nothing synthesizes a token,
// seeds `email_verified` via SQL or mocks an Identity response.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const exec = promisify(execFile);
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Consumer CORS browser assertion: ${message}`);
}

async function command(label: string, args: string[]): Promise<void> {
  try {
    await exec(process.execPath, args, { cwd: root, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  } catch (cause) {
    throw new Error(`Consumer CORS browser setup failed: ${label}`, { cause });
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
  await new Promise<void>((done, reject) =>
    server.close((error) => {
      if (error) reject(error);
      else done();
    }),
  );
  return port;
}

export function startFrontend(): Promise<HttpServer> {
  const server = createHttpServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><meta charset="utf-8"><title>Editorial</title><h1>Editorial</h1>');
  });
  return new Promise<HttpServer>((done, reject) => {
    let listening = false;
    server.on('error', (error) => {
      // Keep an error listener installed after startup so a later server error
      // cannot become an unhandled EventEmitter error.
      if (!listening) reject(error);
    });
    server.listen(0, '127.0.0.1', () => {
      listening = true;
      done(server);
    });
  });
}

function closeServer(server: HttpServer): Promise<void> {
  return new Promise<void>((done, reject) =>
    server.close((error) => {
      if (error) reject(error);
      else done();
    }),
  );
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
  for (let i = 0; i < 20 && running(); i++) await pause(100);
  if (running()) kill('SIGKILL');
}

interface RegisterResult {
  readonly registerStatus: number;
}

interface VersionedRegisterResult {
  readonly registerStatus: number;
  readonly responseKeys: string[];
  readonly email: string | null;
  readonly emailVerified: boolean | null;
}

interface VerifyResult {
  readonly verifyStatus: number;
  readonly emailVerified: boolean;
}

interface AuthenticateResult {
  readonly loginStatus: number;
  readonly meStatus: number;
  readonly meEmail: string | null;
  readonly tokenStatus: number;
  readonly hasToken: boolean;
  readonly renewStatus: number;
  readonly hasRenewedToken: boolean;
  readonly jwksStatus: number;
  readonly hasScriptReadableSessionCookie: boolean;
  readonly accessToken: string;
  readonly refreshToken: string;
}

interface RevokeResult {
  readonly signOutStatus: number;
  readonly tokenAfterStatus: number;
}

interface HostileResult {
  readonly getMe: string;
  readonly login: string;
  readonly registerV2: string;
}

export interface ConsumerCorsBrowserOptions {
  // Injected by the harness test so the exact reviewed source is exercised.
  readonly headless?: boolean;
}

export async function runConsumerCorsBrowserTest(
  options: ConsumerCorsBrowserOptions = {},
): Promise<void> {
  const state = await mkdtemp(join(tmpdir(), 'user-service-consumer-cors-'));
  let worker: ChildProcess | undefined;
  let browser: Browser | undefined;
  let frontend: HttpServer | undefined;
  let diagnosticPage: Page | undefined;
  let phase = 'setup';
  try {
    phase = 'frontend origin';
    console.info('Consumer CORS browser phase: frontend origin');
    frontend = await startFrontend();
    const address = frontend.address();
    assert(address !== null && typeof address !== 'string', 'frontend TCP address allocated');
    const frontendPort = address.port;
    const frontendBase = `http://www.rc.test:${String(frontendPort)}`;
    const hostileBase = `http://evil.rc.test:${String(frontendPort)}`;

    const config = join(state, 'wrangler.jsonc');
    const persist = join(state, 'd1');
    const envFile = join(state, '.env');
    const assets = join(state, 'assets');
    await mkdir(assets, { recursive: true });
    await writeFile(join(assets, 'index.html'), '<!doctype html><title>assets</title>');
    await writeFile(envFile, '');
    await writeFile(join(state, '.dev.vars'), '');
    const entry = join(state, 'fixture-worker.ts');
    await writeFile(
      entry,
      `
import { createApp } from ${JSON.stringify(join(root, 'src/app.ts'))};
import { InMemoryAuthMailer } from ${JSON.stringify(join(root, 'src/features/identity/index.ts'))};
const mailer = new InMemoryAuthMailer();
const app = createApp({ authMailer: mailer });
export default {
  fetch(request, env, context) {
    if (new URL(request.url).pathname === '/__fixture/verification-mail') {
      const message = mailer.sent.at(-1);
      return Response.json({ token: message?.token ?? null }, { headers: { 'cache-control': 'no-store' } });
    }
    return app.fetch(request, env, context);
  }
};
`,
    );
    const original = await readFile(join(root, 'wrangler.jsonc'), 'utf8');
    const serviceVars = `"ENVIRONMENT": "local", "AUTH_CONSUMER_ORIGINS": ${JSON.stringify(frontendBase)},`;
    await writeFile(
      config,
      original
        .replace('"main": "src/index.ts"', `"main": ${JSON.stringify(entry)}`)
        .replace('"directory": "./admin/dist"', `"directory": ${JSON.stringify(assets)}`)
        .replace(
          '"migrations_dir": "drizzle"',
          `"migrations_dir": ${JSON.stringify(join(root, 'drizzle'))}`,
        )
        .replace('"ENVIRONMENT": "local",', serviceVars),
    );
    const cli = join(root, 'node_modules/wrangler/bin/wrangler.js');
    const flags = ['--config', config, '--env-file', envFile, '--local', '--persist-to', persist];
    await command('isolated migrations', [cli, 'd1', 'migrations', 'apply', 'DB', ...flags]);
    const port = await availablePort();
    // A unique inspector port keeps this Worker from colliding with another
    // Wrangler dev instance in the same harness run (the pinned default
    // inspector port is shared, so two concurrent browser tests would make
    // one Worker exit immediately). These Wrangler-owned ports still have a
    // probe/release gap: Wrangler must bind them itself, so they cannot be
    // safely reserved and transferred by this harness.
    const inspectorPort = await availablePort();
    const base = `http://127.0.0.1:${String(port)}`;
    const serviceBase = `http://service.rc.test:${String(port)}`;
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
        String(port),
        '--inspector-port',
        String(inspectorPort),
      ],
      { cwd: root, stdio: 'ignore', detached: process.platform !== 'win32' },
    );
    worker.once('error', () => {
      processState.spawnFailed = true;
    });
    const http = (path: string, init: RequestInit = {}) =>
      fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(5_000) });
    let ready = false;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      assert(
        !processState.spawnFailed && worker.exitCode === null && worker.signalCode === null,
        'Worker stays running',
      );
      try {
        const health = await http('/v1/health');
        await health.arrayBuffer();
        ready = health.ok;
      } catch {
        /* Still starting. */
      }
      if (ready) break;
      await pause(250);
    }
    assert(ready, 'Worker readiness within 60 seconds');

    const email = 'consumer-browser@example.com';
    const password = 'Isolated-consumer-credential-41';

    phase = 'browser';

    console.info('Consumer CORS browser phase: browser');
    const executablePath = [
      process.env.CHROME_PATH,
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
    ].find((path) => path !== undefined && existsSync(path));
    if (executablePath === undefined) {
      await command('pinned Chromium installation', [
        join(root, 'node_modules/playwright-core/cli.js'),
        'install',
        'chromium',
        '--only-shell',
      ]);
    }
    const resolverRules = [
      'MAP www.rc.test 127.0.0.1',
      'MAP service.rc.test 127.0.0.1',
      'MAP evil.rc.test 127.0.0.1',
    ].join(',');
    browser = await chromium.launch({
      ...(executablePath === undefined ? {} : { executablePath }),
      headless: options.headless ?? true,
      timeout: 30_000,
      args: ['--no-sandbox', '--disable-dev-shm-usage', `--host-resolver-rules=${resolverRules}`],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    diagnosticPage = page;
    page.setDefaultTimeout(15_000);

    phase = 'editorial origin document';

    console.info('Consumer CORS browser phase: editorial origin document');
    const editorial = await page.goto(`${frontendBase}/`);
    assert(editorial !== null && editorial.status() === 200, 'editorial document served');

    phase = 'direct-browser registration';

    console.info('Consumer CORS browser phase: direct-browser registration');
    const httpRegistration = await http('/v1/auth/register', {
      method: 'POST',
      headers: {
        origin: frontendBase,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-site',
      },
      body: JSON.stringify({
        name: 'HTTP CORS Regression',
        email: 'http-cors-regression@example.com',
        password: 'Isolated-consumer-credential-41',
      }),
    });
    await httpRegistration.text();
    assert(httpRegistration.status === 201, 'HTTP registration succeeds');
    assert(
      httpRegistration.headers.get('access-control-allow-origin') === frontendBase,
      'HTTP registration grants the exact origin',
    );
    assert(
      httpRegistration.headers.get('access-control-allow-credentials') === 'true',
      'HTTP registration grants credentials',
    );

    const registered = await page.evaluate<RegisterResult>(`(async () => {
      const service = ${JSON.stringify(serviceBase)};
      const email = ${JSON.stringify(email)};
      const password = ${JSON.stringify(password)};
      const response = await fetch(service + '/v1/auth/register', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Consumer Browser', email, password })
      });
      await response.text();
      return { registerStatus: response.status };
    })()`);
    assert(registered.registerStatus === 201, 'registration from the approved origin succeeds');

    phase = 'direct-browser verification';

    console.info('Consumer CORS browser phase: direct-browser verification');
    const mailResponse = await http('/__fixture/verification-mail');
    const mail = (await mailResponse.json()) as { token?: unknown };
    assert(mailResponse.ok && typeof mail.token === 'string', 'verification mail captured');
    const verified = await page.evaluate<VerifyResult>(`(async () => {
      const service = ${JSON.stringify(serviceBase)};
      const token = ${JSON.stringify(mail.token)};
      const response = await fetch(service + '/v1/auth/verify-email', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token })
      });
      const body = response.status === 200 ? await response.json() : null;
      return {
        verifyStatus: response.status,
        emailVerified: !!(body && body.emailVerified === true)
      };
    })()`);
    assert(
      verified.verifyStatus === 200 && verified.emailVerified,
      'actual verify-email from the approved origin succeeds',
    );

    phase = 'versioned no-name registration strictness';

    console.info('Consumer CORS browser phase: versioned no-name registration strictness');
    const rejectedNameEmail = 'consumer-v2-name-rejected@example.com';
    const rejectedName = await page.evaluate<{
      readonly status: number;
      readonly code: string | null;
    }>(
      `(async () => {
      const service = ${JSON.stringify(serviceBase)};
      const response = await fetch(service + '/v2/auth/register', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Must be rejected',
          email: ${JSON.stringify(rejectedNameEmail)},
          password: ${JSON.stringify(password)}
        })
      });
      const body = await response.json().catch(() => null);
      return {
        status: response.status,
        code: body && typeof body.code === 'string' ? body.code : null
      };
    })()`,
    );
    assert(
      rejectedName.status === 400 && rejectedName.code === 'bad-request',
      'V2 rejects public name from the approved browser origin',
    );
    const rejectedNameLogin = await page.evaluate<{
      readonly status: number;
      readonly code: string | null;
    }>(
      `(async () => {
      const service = ${JSON.stringify(serviceBase)};
      const response = await fetch(service + '/v1/auth/reader-session/login', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: ${JSON.stringify(rejectedNameEmail)}, password: ${JSON.stringify(password)} })
      });
      const body = await response.json().catch(() => null);
      return {
        status: response.status,
        code: body && typeof body.code === 'string' ? body.code : null
      };
    })()`,
    );
    assert(
      rejectedNameLogin.status === 401 && rejectedNameLogin.code === 'invalid-credentials',
      'V2 name rejection creates no User',
    );

    phase = 'versioned no-name registration from approved browser origin';

    console.info(
      'Consumer CORS browser phase: versioned no-name registration from approved browser origin',
    );
    const versionedEmail = 'consumer-v2-browser@example.com';
    const versionedRegistration = await page.evaluate<VersionedRegisterResult>(`(async () => {
      const service = ${JSON.stringify(serviceBase)};
      const response = await fetch(service + '/v2/auth/register', {
        method: 'POST', credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: ${JSON.stringify(versionedEmail)},
          password: ${JSON.stringify(password)}
        })
      });
      const body = await response.json().catch(() => null);
      return {
        registerStatus: response.status,
        responseKeys: body && typeof body === 'object' ? Object.keys(body).sort() : [],
        email: body && typeof body.email === 'string' ? body.email : null,
        emailVerified: body && typeof body.emailVerified === 'boolean' ? body.emailVerified : null
      };
    })()`);
    assert(
      versionedRegistration.registerStatus === 201,
      'V2 credentialed POST and automatic CORS preflight succeed in Chromium',
    );
    assert(
      versionedRegistration.responseKeys.join(',') === 'email,emailVerified,id' &&
        versionedRegistration.email === versionedEmail &&
        versionedRegistration.emailVerified === false,
      'V2 returns only the application-owned unverified identity projection',
    );

    const versionedMailResponse = await http('/__fixture/verification-mail');
    const versionedMail = (await versionedMailResponse.json()) as { token?: unknown };
    assert(
      versionedMailResponse.ok && typeof versionedMail.token === 'string',
      'V2 verification message captured',
    );
    const versionedLifecycle = await page.evaluate<{
      readonly verifyStatus: number;
      readonly loginStatus: number;
      readonly meStatus: number;
      readonly meEmail: string | null;
      readonly accountDetailsStatus: number;
      readonly accountDetailsAreEmpty: boolean;
      readonly scriptReadableSessionCookie: boolean;
    }>(`(async () => {
      const service = ${JSON.stringify(serviceBase)};
      const json = { 'content-type': 'application/json' };
      const verification = await fetch(service + '/v1/auth/verify-email', {
        method: 'POST', credentials: 'include', headers: json,
        body: JSON.stringify({ token: ${JSON.stringify(versionedMail.token)} })
      });
      const login = await fetch(service + '/v1/auth/reader-session/login', {
        method: 'POST', credentials: 'include', headers: json,
        body: JSON.stringify({ email: ${JSON.stringify(versionedEmail)}, password: ${JSON.stringify(password)} })
      });
      const credentials = await login.json();
      const auth = { authorization: 'Bearer ' + credentials.accessToken };
      const me = await fetch(service + '/v1/me', { headers: auth });
      const meBody = me.status === 200 ? await me.json() : null;
      const details = await fetch(service + '/v1/account-details', { headers: auth });
      const detailsBody = details.status === 200 ? await details.json() : null;
      return {
        verifyStatus: verification.status,
        loginStatus: login.status,
        meStatus: me.status,
        meEmail: meBody && typeof meBody.email === 'string' ? meBody.email : null,
        accountDetailsStatus: details.status,
        accountDetailsAreEmpty: !!detailsBody &&
          detailsBody.firstName === null && detailsBody.lastName === null &&
          detailsBody.birthDate === null && detailsBody.phone === null && detailsBody.image === null,
        scriptReadableSessionCookie: document.cookie.includes('session_token'),
      };
    })()`);
    assert(
      versionedLifecycle.verifyStatus === 200 && versionedLifecycle.loginStatus === 200,
      'V2 User proceeds through verification and credential login',
    );
    assert(
      versionedLifecycle.meStatus === 200 && versionedLifecycle.meEmail === versionedEmail,
      'V2 User resolves through the authoritative /v1/me session',
    );
    assert(
      versionedLifecycle.accountDetailsStatus === 200 && versionedLifecycle.accountDetailsAreEmpty,
      'V2 registration invents no Account Details',
    );
    assert(
      !versionedLifecycle.scriptReadableSessionCookie,
      'Reader login creates no browser cookie',
    );
    const versionedServiceCookies = await context.cookies(`${serviceBase}/v1/me`);
    assert(
      !versionedServiceCookies.some((cookie) => cookie.name.includes('session_token')),
      'Reader login creates no service session cookie',
    );

    phase = 'direct-browser lifecycle';

    console.info('Consumer CORS browser phase: direct-browser lifecycle');
    const authenticated = await page.evaluate<AuthenticateResult>(`(async () => {
      const service = ${JSON.stringify(serviceBase)};
      const email = ${JSON.stringify(email)};
      const password = ${JSON.stringify(password)};
      const json = { 'content-type': 'application/json' };
      const login = await fetch(service + '/v1/auth/reader-session/login', {
        method: 'POST', credentials: 'include', headers: json,
        body: JSON.stringify({ email, password })
      });
      const loginStatus = login.status;
      const credentials = await login.json();
      const auth = { authorization: 'Bearer ' + credentials.accessToken };
      const me = await fetch(service + '/v1/me', { headers: auth });
      const meStatus = me.status;
      const meBody = meStatus === 200 ? await me.json() : null;
      const token = await fetch(service + '/v1/auth/reader-state', {
        method: 'POST', headers: { ...json, ...auth }, body: '{}'
      });
      const tokenStatus = token.status;
      const tokenBody = tokenStatus === 200 ? await token.json() : null;
      const renewed = await fetch(service + '/v1/auth/reader-state', {
        method: 'POST', headers: { ...json, ...auth }, body: '{}'
      });
      const renewStatus = renewed.status;
      const renewBody = renewStatus === 200 ? await renewed.json() : null;
      const jwks = await fetch(service + '/v1/auth/jwks');
      const jwksStatus = jwks.status;
      return {
        loginStatus, meStatus,
        meEmail: meBody && typeof meBody.email === 'string' ? meBody.email : null,
        tokenStatus,
        hasToken: !!(tokenBody && typeof tokenBody.readerState === 'string'),
        renewStatus,
        hasRenewedToken: !!(renewBody && typeof renewBody.readerState === 'string'),
        jwksStatus,
        hasScriptReadableSessionCookie: document.cookie.includes('session_token'),
        accessToken: credentials.accessToken,
        refreshToken: credentials.refreshToken
      };
    })()`);
    assert(
      authenticated.loginStatus === 200,
      'credentialed login from the editorial origin succeeds',
    );
    assert(authenticated.meStatus === 200, 'credentialed /v1/me resolves the session');
    assert(authenticated.meEmail === email, 'resolved identity matches the fixture');
    assert(authenticated.tokenStatus === 200 && authenticated.hasToken, 'Reader State issued');
    assert(
      authenticated.renewStatus === 200 && authenticated.hasRenewedToken,
      'Reader State refreshed with the same live session',
    );
    assert(authenticated.jwksStatus === 200, 'public JWKS readable across origins');
    assert(
      !authenticated.hasScriptReadableSessionCookie,
      'Reader access credential is not exposed through document.cookie',
    );

    phase = 'Reader JWT cookie independence';

    console.info('Consumer CORS browser phase: Reader JWT cookie independence');
    const serviceCookies = await context.cookies(`${serviceBase}/v1/me`);
    const session = serviceCookies.find((cookie) => cookie.name.includes('session_token'));
    assert(session === undefined, 'Reader Bearer login stores no service session cookie');
    const editorialCookies = await context.cookies(`${frontendBase}/`);
    assert(
      !editorialCookies.some((cookie) => cookie.name.includes('session_token')),
      'browser Reader credentials remain outside the service cookie jar',
    );

    phase = 'sign-out revocation';

    console.info('Consumer CORS browser phase: sign-out revocation');
    const revoked = await page.evaluate<RevokeResult>(`(async () => {
      const service = ${JSON.stringify(serviceBase)};
      const json = { 'content-type': 'application/json' };
      const signOut = await fetch(service + '/v1/auth/reader-session/logout', {
        method: 'POST', headers: json,
        body: JSON.stringify({ refreshToken: ${JSON.stringify(authenticated.refreshToken)} })
      });
      const signOutStatus = signOut.status;
      const tokenAfter = await fetch(service + '/v1/auth/reader-state', {
        method: 'POST', headers: { ...json, authorization: 'Bearer ' + ${JSON.stringify(authenticated.accessToken)} }, body: '{}'
      });
      return { signOutStatus, tokenAfterStatus: tokenAfter.status };
    })()`);
    assert(revoked.signOutStatus === 200, 'sign-out succeeds from the editorial origin');
    assert(revoked.tokenAfterStatus === 401, 'sign-out prevents further issuance');

    phase = 'hostile origin';

    console.info('Consumer CORS browser phase: hostile origin');
    await page.goto(`${hostileBase}/`);
    const hostileV2Email = 'hostile-v2@example.com';
    const hostile = await page.evaluate<HostileResult>(`(async () => {
      const service = ${JSON.stringify(serviceBase)};
      const json = { 'content-type': 'application/json' };
      let getMe = 'resolved';
      try {
        const response = await fetch(service + '/v1/me', { credentials: 'include' });
        await response.text();
        getMe = 'resolved:' + response.status;
      } catch {
        getMe = 'blocked';
      }
      let login = 'resolved';
      try {
        const response = await fetch(service + '/v1/auth/reader-session/login', {
          method: 'POST', credentials: 'include', headers: json, body: '{}'
        });
        await response.text();
        login = 'resolved:' + response.status;
      } catch {
        login = 'blocked';
      }
      let registerV2 = 'resolved';
      try {
        const response = await fetch(service + '/v2/auth/register', {
          method: 'POST', credentials: 'include', headers: json,
          body: JSON.stringify({
            email: ${JSON.stringify(hostileV2Email)},
            password: ${JSON.stringify(password)}
          })
        });
        await response.text();
        registerV2 = 'resolved:' + response.status;
      } catch {
        registerV2 = 'blocked';
      }
      return { getMe, login, registerV2 };
    })()`);
    assert(hostile.getMe === 'blocked', 'unapproved origin cannot read the identity response');
    assert(hostile.login === 'blocked', 'unapproved origin cannot perform the mutation');
    assert(hostile.registerV2 === 'blocked', 'unapproved origin cannot read V2 registration');
    const hostileV2Request = await http('/v2/auth/register', {
      method: 'POST',
      headers: {
        origin: hostileBase,
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email: hostileV2Email, password }),
    });
    assert(
      hostileV2Request.status === 403 &&
        hostileV2Request.headers.get('access-control-allow-origin') === null,
      'V2 cookie mutation guard rejects the hostile Origin',
    );
    await hostileV2Request.arrayBuffer();
    const hostileV2Login = await http('/v1/auth/reader-session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: hostileV2Email, password }),
    });
    const hostileV2LoginBody = (await hostileV2Login.json()) as { code?: unknown };
    assert(
      hostileV2Login.status === 401 && hostileV2LoginBody.code === 'invalid-credentials',
      'hostile V2 registration created no User',
    );

    await context.close();
    console.log(
      'Consumer CORS browser acceptance passed: Reader Bearer login, /me, Reader State, logout, cookie independence and hostile-origin rejection across distinct same-site origins.',
    );
  } catch (cause) {
    if (diagnosticPage !== undefined && !diagnosticPage.isClosed()) {
      // Metadata only: path and viewport. Cookie, storage, response-body and
      // token material never enter diagnostics, even though this scenario
      // expects no script-readable session cookie.
      const summary = await Promise.race([
        diagnosticPage
          .evaluate<string>(
            `JSON.stringify({ path: location.pathname, width: window.innerWidth, height: window.innerHeight })`,
          )
          .catch(() => 'Page diagnostics unavailable'),
        pause(2000).then(() => 'Page diagnostics timed out'),
      ]);
      console.info('Consumer CORS browser state:', summary.slice(0, 500));
    }
    throw new Error(`Consumer CORS browser acceptance failed during ${phase}`, { cause });
  } finally {
    try {
      await browser?.close();
    } finally {
      if (frontend !== undefined) await closeServer(frontend).catch(() => undefined);
      if (worker !== undefined) await stopWorker(worker);
      await rm(state, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runConsumerCorsBrowserTest().catch(() => {
    console.error('Consumer CORS browser acceptance failed; inspect the phase above.');
    process.exitCode = 1;
  });
}
