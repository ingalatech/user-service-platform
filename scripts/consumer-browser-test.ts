import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium, type Browser, type Page } from 'playwright-core';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const exec = promisify(execFile);
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// Fixture-owned issuer/audience: the disposable Worker configures its own
// values and the shipped client verifies exactly them. Production token
// lifetime is unchanged; the fixture uses a short TTL plus stored-expiry
// manipulation instead of long real waits.
const FIXTURE_ISSUER = 'https://consumer-fixture.example';
const FIXTURE_AUDIENCE = 'consumer-fixture-reader-state';
const FIXTURE_TTL_SECONDS = '120';
const FIXTURE_GOOGLE_CLIENT_ID = '1234567890-browser-fixture.apps.googleusercontent.com';
const FIXTURE_GOOGLE_SUBJECT = 'browser-google-subject-fixture';
// Two separate real document URLs on the Worker origin. These service-owned
// fallback pages need no frontend build and make no requests without a query
// token, so every counted identity call comes from the shipped client.
const DOC_A = '/auth-actions/verify-email';
const DOC_B = '/auth-actions/reset-password';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Consumer browser assertion: ${message}`);
}

async function command(label: string, args: string[]): Promise<void> {
  try {
    await exec(process.execPath, args, { cwd: root, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
  } catch (cause) {
    // Command output can contain fixture data: expose only a stable stage.
    throw new Error(`Consumer browser setup failed: ${label}`, { cause });
  }
}

async function availablePort(): Promise<number> {
  const server = createServer();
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

interface TrackedRequests {
  readonly me: number;
  readonly readerState: number;
  readonly sessionRefresh: number;
  readonly jwks: number;
}

// Request observation across real page navigations. Counts live behind a
// snapshot boundary so single-page assertions never fight control-flow
// narrowing; every counted call is a genuine client request, never a mock.
function createTracker() {
  let me = 0;
  let readerState = 0;
  let sessionRefresh = 0;
  let jwks = 0;
  return {
    watch(page: Page): void {
      page.on('request', (request) => {
        const pathname = new URL(request.url()).pathname;
        if (pathname === '/v1/me') me += 1;
        else if (pathname === '/v1/auth/reader-state') readerState += 1;
        else if (pathname === '/v1/auth/reader-session/refresh') sessionRefresh += 1;
        else if (pathname === '/v1/auth/jwks') jwks += 1;
      });
    },
    reset(): void {
      me = 0;
      readerState = 0;
      sessionRefresh = 0;
      jwks = 0;
    },
    snapshot(): TrackedRequests {
      return { me, readerState, sessionRefresh, jwks };
    },
  };
}

// Installs the shipped client bundle and fixture scope once per document,
// then runs one action and returns its JSON outcome. Browser code travels as
// strings (the repository compiles without DOM globals); only request counts
// and stable outcomes cross back — never raw tokens.
async function browserJson(page: Page, body: string): Promise<unknown> {
  const raw = await page.evaluate<string>(
    `(async () => { ${ENSURE_CLIENT} ${body} })().then((value) => JSON.stringify(value ?? null))`,
  );
  return JSON.parse(raw) as unknown;
}

const ENSURE_CLIENT = `
  window.__consumer = window.__consumer ?? ConsumerClient.createConsumerClient({
    baseUrl: window.location.origin,
    issuer: window.__cfg.issuer,
    audience: window.__cfg.audience,
    nowSeconds: () => Math.floor(Date.now() / 1000) + (window.__clockOffset ?? 0),
    fetchImpl: async (request, init) => {
      const response = await fetch(request, init);
       if (new URL(request.url).pathname === '/v1/auth/reader-state' && response.ok) window.__clockOffset = 0;
      return response;
    },
  });
  const client = window.__consumer;
`;

async function installClient(page: Page, bundle: string): Promise<void> {
  await page.addScriptTag({ content: bundle });
  await page.evaluate(
    `window.__cfg = ${JSON.stringify({ issuer: FIXTURE_ISSUER, audience: FIXTURE_AUDIENCE })};`,
  );
}

function outcomeOf(expression: string): string {
  return `
    try {
      const value = await (${expression});
      return { ok: true, value };
    } catch (error) {
      const code = error && typeof error.code === 'string' ? error.code : 'unknown-error';
      return { ok: false, code };
    }
  `;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  return value as Record<string, unknown>;
}

// Real shipped-client + real built Worker/D1 browser fixture. Two document
// URLs exercise actual localStorage across full navigations, reloads and tabs;
// every Identity and Reader State renewal call is observed, never mocked. Fixture-only
// mail capture uses the public AuthMailer injection seam in a temporary
// Worker entrypoint. Registration, verification and login use the real API;
// the mailbox route exists only in this disposable loopback fixture.
export async function runConsumerBrowserTest(): Promise<void> {
  const state = await mkdtemp(join(tmpdir(), 'user-service-consumer-'));
  const port = await availablePort();
  const base = `http://127.0.0.1:${String(port)}`;
  const googleKeyPair = await generateKeyPair('RS256', { modulusLength: 2048 });
  const googlePublicJwk = {
    ...(await exportJWK(googleKeyPair.publicKey)),
    kid: 'browser-fixture-key',
  };
  let worker: ChildProcess | undefined;
  let browser: Browser | undefined;
  let diagnosticPage: Page | undefined;
  let phase = 'setup';
  try {
    const config = join(state, 'wrangler.jsonc');
    const persist = join(state, 'd1');
    const envFile = join(state, '.env');
    const assetsDir = join(state, 'assets');
    await mkdir(assetsDir, { recursive: true });
    await writeFile(envFile, '');
    await writeFile(join(state, '.dev.vars'), '');
    const entry = join(state, 'fixture-worker.ts');
    await writeFile(
      entry,
      `
import { createApp } from ${JSON.stringify(join(root, 'src/app.ts'))};
import { InMemoryAuthMailer } from ${JSON.stringify(join(root, 'src/features/identity/index.ts'))};
const googlePublicKey = crypto.subtle.importKey('jwk', ${JSON.stringify(googlePublicJwk)}, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
const mailer = new InMemoryAuthMailer();
const app = createApp({ authMailer: mailer, googleCredentialKeyResolver: async () => googlePublicKey });
export default {
  fetch(request, env, context) {
    if (new URL(request.url).pathname === '/__fixture/link-google' && request.method === 'POST') {
      return (async () => {
        const input = await request.json();
        await env.DB.prepare("INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at) VALUES (?, ?, 'google', ?, ?, ?)")
          .bind('browser-google-account-fixture', input.subject, input.readerId, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000)).run();
        return Response.json({ linked: true }, { headers: { 'cache-control': 'no-store' } });
      })();
    }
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
    await writeFile(
      config,
      original
        .replace('"main": "src/index.ts"', `"main": ${JSON.stringify(entry)}`)
        .replace('"directory": "./admin/dist"', `"directory": ${JSON.stringify(assetsDir)}`)
        .replace(
          '"migrations_dir": "drizzle"',
          `"migrations_dir": ${JSON.stringify(join(root, 'drizzle'))}`,
        )
        .replace(
          '"ENVIRONMENT": "local",',
          `"ENVIRONMENT": "local",\n    "AUTH_JWT_ISSUER": ${JSON.stringify(FIXTURE_ISSUER)},\n    "AUTH_READER_STATE_AUDIENCE": ${JSON.stringify(FIXTURE_AUDIENCE)},\n    "AUTH_READER_STATE_TTL_SECONDS": ${JSON.stringify(FIXTURE_TTL_SECONDS)},\n    "AUTH_GOOGLE_ENABLED": "true",\n    "AUTH_GOOGLE_CLIENT_ID": ${JSON.stringify(FIXTURE_GOOGLE_CLIENT_ID)},\n    "AUTH_CONSUMER_ORIGINS": ${JSON.stringify(base)},`,
        ),
    );
    const cli = join(root, 'node_modules/wrangler/bin/wrangler.js');
    const flags = ['--config', config, '--env-file', envFile, '--local', '--persist-to', persist];
    await command('isolated migrations', [cli, 'd1', 'migrations', 'apply', 'DB', ...flags]);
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
        String(port),
        '--inspector-port',
        String(inspectorPort),
      ],
      {
        cwd: root,
        stdio: 'ignore',
        detached: process.platform !== 'win32',
      },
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
    phase = 'bundle shipped client';
    console.info('Consumer browser phase: bundle shipped client');
    const bundlePath = join(state, 'consumer-client.js');
    await exec(join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'), [
      join(root, 'src', 'features', 'identity', 'consumer-client', 'index.ts'),
      '--bundle',
      '--format=iife',
      '--global-name=ConsumerClient',
      '--platform=browser',
      `--outfile=${bundlePath}`,
      '--log-level=error',
    ]);
    const bundle = await readFile(bundlePath, 'utf8');
    assert(bundle.includes('createConsumerClient'), 'bundle exposes the shipped entrypoint');

    const executablePath = [
      process.env.CHROME_PATH,
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
    ].find((path) => path !== undefined && existsSync(path));
    if (executablePath === undefined)
      await command('pinned Chromium installation', [
        join(root, 'node_modules/playwright-core/cli.js'),
        'install',
        'chromium',
        '--only-shell',
      ]);
    browser = await chromium.launch({
      ...(executablePath === undefined ? {} : { executablePath }),
      headless: true,
      timeout: 30_000,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    diagnosticPage = page;
    page.setDefaultTimeout(15_000);
    // The shipped consumer client is injected by this harness after each
    // navigation. Strip only the document CSP in this test fixture so that
    // this harness injection does not become a production CSP exception.
    await context.route('**/*', async (route) => {
      if (new URL(route.request().url()).pathname === '/__fixture/google-credential') {
        const input = route.request().postDataJSON() as {
          nonce?: unknown;
          email?: unknown;
          subject?: unknown;
          hostedDomain?: unknown;
        };
        assert(
          typeof input.nonce === 'string',
          'fake GIS requests a nonce-bound fixture credential',
        );
        const now = Math.floor(Date.now() / 1_000);
        const credential = await new SignJWT({
          nonce: input.nonce,
          email: typeof input.email === 'string' ? input.email : email,
          email_verified: true,
          ...(typeof input.hostedDomain === 'string' ? { hd: input.hostedDomain } : {}),
        })
          .setProtectedHeader({ alg: 'RS256', kid: 'browser-fixture-key' })
          .setIssuer('https://accounts.google.com')
          .setAudience(FIXTURE_GOOGLE_CLIENT_ID)
          .setSubject(typeof input.subject === 'string' ? input.subject : FIXTURE_GOOGLE_SUBJECT)
          .setIssuedAt(now)
          .setExpirationTime(now + 300)
          .sign(googleKeyPair.privateKey);
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ credential }),
        });
        return;
      }
      if (route.request().resourceType() !== 'document') {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const headers = { ...response.headers() };
      delete headers['content-security-policy'];
      await route.fulfill({ response, headers });
    });
    const tracker = createTracker();
    tracker.watch(page);
    const googleResponseStatuses: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname !== '/v1/auth/google/session') return;
      const payloadShape = (() => {
        try {
          const payload = asRecord(request.postDataJSON());
          const credential = payload?.credential;
          return `keys=${Object.keys(payload ?? {}).join(',')};credential=${typeof credential}:${typeof credential === 'string' ? String(credential.length) : 'n/a'}`;
        } catch {
          return `content-type=${request.headers()['content-type'] ?? 'missing'}`;
        }
      })();
      googleResponseStatuses.push(`request:${payloadShape}`);
    });
    page.on('response', (response) => {
      const pathname = new URL(response.url()).pathname;
      if (pathname.startsWith('/v1/auth/google/') || pathname === '/v1/auth/reader-state') {
        const responseIndex =
          googleResponseStatuses.push(`${pathname}:${String(response.status())}:pending`) - 1;
        void response
          .json()
          .then((payload: unknown) => {
            const record = asRecord(payload);
            const code = typeof record?.code === 'string' ? record.code : 'ok';
            googleResponseStatuses[responseIndex] =
              `${pathname}:${String(response.status())}:${code}`;
          })
          .catch(() => {
            googleResponseStatuses[responseIndex] =
              `${pathname}:${String(response.status())}:unreadable`;
          });
      }
    });

    phase = 'register and login';

    console.info('Consumer browser phase: register and login');
    const email = 'fixture-reader@example.com';
    const password = 'Isolated-consumer-credential-41';
    await page.goto(`${base}${DOC_A}`);
    await installClient(page, bundle);
    const registered = await browserJson(
      page,
      outcomeOf(
        `client.register({ name: 'Fixture Reader', email: '${email}', password: '${password}' })`,
      ),
    );
    assert(asRecord(registered)?.ok === true, 'register through typed API');
    const verifyLatestEmail = async (): Promise<void> => {
      const mailResponse = await http('/__fixture/verification-mail');
      const mail = asRecord(await mailResponse.json());
      assert(mailResponse.ok && typeof mail?.token === 'string', 'verification mail captured');
      const verified = await browserJson(
        page,
        outcomeOf(`client.verifyEmail(${JSON.stringify(mail.token)})`),
      );
      assert(asRecord(verified)?.ok === true, 'verify through typed API');
    };
    await verifyLatestEmail();
    const loggedIn = await browserJson(
      page,
      outcomeOf(`client.login({ email: '${email}', password: '${password}' })`),
    );
    const loginRecord = asRecord(asRecord(loggedIn)?.value);
    assert(asRecord(loggedIn)?.ok === true, 'login obtains Reader State');
    assert(loginRecord !== null, 'login returns presentation state');
    assert(typeof loginRecord.subject === 'string', 'Reader State carries an opaque subject');
    assert(loginRecord.sessionStatus === 'authenticated', 'login confirms the live session');
    assert(typeof loginRecord.expiresAt === 'number', 'Reader State carries expiry');

    phase = 'fake GIS button and One Tap share Reader login callback';

    console.info('Consumer browser phase: fake GIS button and One Tap share Reader login callback');
    const registrationValue = asRecord(asRecord(registered)?.value);
    assert(typeof registrationValue?.id === 'string', 'registered Reader id available to fixture');
    const linkedFixture = await http('/__fixture/link-google', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ readerId: registrationValue.id, subject: FIXTURE_GOOGLE_SUBJECT }),
    });
    assert(linkedFixture.ok, 'test fixture links only the synthetic Google subject');

    phase = 'explicit Google link is bound to the live Reader session';

    console.info(
      'Consumer browser phase: explicit Google link is bound to the live Reader session',
    );
    const explicitLinkResult = await browserJson(
      page,
      `
        return await new Promise((resolve, reject) => {
          const sdk = {
            initialize(options) { this.callback = options.callback; this.nonce = options.nonce; },
            async renderButton() {
              const response = await fetch('/__fixture/google-credential', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ nonce: this.nonce, email: 'unrelated-google-mailbox@gmail.com', subject: 'browser-explicit-google-subject' }),
              });
              this.callback(await response.json());
            },
            prompt() { throw new Error('explicit linking never invokes One Tap'); },
          };
          void ConsumerClient.initializeGoogleIdentityLink({
            client: window.__consumer,
            sdk,
            clientId: ${JSON.stringify(FIXTURE_GOOGLE_CLIENT_ID)},
            onLinked: resolve,
            onError: (error) => resolve({ code: error.code }),
          }).then((link) => link.renderButton({})).catch(reject);
        });
      `,
    );
    assert(
      asRecord(explicitLinkResult)?.kind === 'linked',
      'explicit GIS button callback links the Google identity through the ConsumerClient',
    );
    const explicitLinkState = await browserJson(
      page,
      'return await window.__consumer.getSnapshot();',
    );
    assert(
      asRecord(explicitLinkState)?.subject === loginRecord.subject,
      'explicit linking preserves the current Reader State subject',
    );
    assert(
      (await page.evaluate<string>('window.location.search')) === '',
      'explicit linking does not transport credentials through a URL',
    );
    const publicConfig = asRecord(await browserJson(page, 'return await client.getAuthConfig();'));
    assert(
      asRecord(publicConfig?.googleLogin)?.enabled === true &&
        asRecord(publicConfig?.googleLogin)?.clientId === FIXTURE_GOOGLE_CLIENT_ID,
      'enabled Google Client ID is published in auth config',
    );

    const runFakeGisEntryPoint = async (
      entryPoint: 'button' | 'one-tap',
      credentialEmail = email,
      credentialSubject = FIXTURE_GOOGLE_SUBJECT,
      shouldKeepExistingReader = true,
      expectedReaderSubject = loginRecord.subject,
      credentialHostedDomain?: string,
    ): Promise<void> => {
      let result: unknown;
      try {
        result = await browserJson(
          page,
          `
          await window.__consumer.logout();
          window.__googleResult = await new Promise((resolve, reject) => {
            const sdk = {
              initialize(options) { this.callback = options.callback; this.nonce = options.nonce; },
              async renderButton() {
                const response = await fetch('/__fixture/google-credential', {
                  method: 'POST', headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ nonce: this.nonce, email: ${JSON.stringify(credentialEmail)}, subject: ${JSON.stringify(credentialSubject)}, hostedDomain: ${JSON.stringify(credentialHostedDomain)} }),
                });
                this.callback(await response.json());
              },
              async prompt() {
                const response = await fetch('/__fixture/google-credential', {
                  method: 'POST', headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ nonce: this.nonce, email: ${JSON.stringify(credentialEmail)}, subject: ${JSON.stringify(credentialSubject)}, hostedDomain: ${JSON.stringify(credentialHostedDomain)} }),
                });
                this.callback(await response.json());
              },
            };
            void ConsumerClient.initializeGoogleIdentityLogin({
              client: window.__consumer,
              sdk,
              clientId: ${JSON.stringify(FIXTURE_GOOGLE_CLIENT_ID)},
              onAuthenticated: resolve,
              onError: reject,
            }).then((login) => {
              if (${JSON.stringify(entryPoint)} === 'button') login.renderButton({});
              else login.promptOneTap();
            }).catch(reject);
          });
          return window.__googleResult;
        `,
        );
      } catch (cause) {
        await pause(50);
        throw new Error(
          `Fake GIS ${entryPoint} response statuses: ${googleResponseStatuses.join(',')}`,
          { cause },
        );
      }
      const googleState = asRecord(result);
      assert(googleState !== null, `${entryPoint} receives Reader State`);
      assert(
        shouldKeepExistingReader
          ? googleState.subject === expectedReaderSubject
          : googleState.subject !== expectedReaderSubject,
        shouldKeepExistingReader
          ? `${entryPoint} keeps the linked Reader`
          : `${entryPoint} creates a distinct Gmail Reader`,
      );
      assert(
        googleState.sessionStatus === 'authenticated',
        `${entryPoint} confirms Reader session`,
      );
    };
    await runFakeGisEntryPoint('button');
    await runFakeGisEntryPoint('one-tap');
    phase = 'Workspace GIS auto-links the locally verified Reader';
    console.info('Consumer browser phase: Workspace GIS auto-links the locally verified Reader');
    const workspaceEmail = 'browser-workspace-reader@workspace.example';
    const workspacePassword = 'Isolated-workspace-credential-42';
    const workspaceRegistered = await browserJson(
      page,
      outcomeOf(
        `client.register({ name: 'Workspace Reader', email: '${workspaceEmail}', password: '${workspacePassword}' })`,
      ),
    );
    assert(
      asRecord(workspaceRegistered)?.ok === true,
      'register Workspace Reader through typed API',
    );
    await verifyLatestEmail();
    const workspaceLogin = await browserJson(
      page,
      outcomeOf(`client.login({ email: '${workspaceEmail}', password: '${workspacePassword}' })`),
    );
    const workspaceLoginRecord = asRecord(asRecord(workspaceLogin)?.value);
    assert(asRecord(workspaceLogin)?.ok === true, 'verified Workspace Reader can sign in locally');
    assert(
      typeof workspaceLoginRecord?.subject === 'string',
      'Workspace Reader has an opaque subject',
    );
    await runFakeGisEntryPoint(
      'button',
      workspaceEmail,
      'browser-workspace-google-subject',
      true,
      workspaceLoginRecord.subject,
      'workspace.example',
    );
    await runFakeGisEntryPoint(
      'button',
      'browser-new-reader@gmail.com',
      'browser-new-reader-google-subject',
      false,
    );
    const untrustedMailboxOutcome = await browserJson(
      page,
      `
        return await (async () => {
          await window.__consumer.logout();
          return await new Promise((resolve, reject) => {
            const sdk = {
              initialize(options) { this.callback = options.callback; this.nonce = options.nonce; },
              async renderButton() {
                const response = await fetch('/__fixture/google-credential', {
                  method: 'POST', headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ nonce: this.nonce, email: 'browser-external@example.test', subject: 'browser-external-google-subject' }),
                });
                this.callback(await response.json());
              },
              prompt() {},
            };
            void ConsumerClient.initializeGoogleIdentityLogin({
              client: window.__consumer,
              sdk,
              clientId: ${JSON.stringify(FIXTURE_GOOGLE_CLIENT_ID)},
              onAuthenticated: (state) => resolve({ state }),
              onError: (error) => resolve({ code: error.code, message: error.message }),
            }).then((login) => login.renderButton({})).catch(reject);
          });
        })()
      `,
    );
    assert(
      asRecord(untrustedMailboxOutcome)?.code === 'google-email-verification-required',
      `non-authoritative Google mailbox produces an actionable verification outcome (${JSON.stringify(untrustedMailboxOutcome)})`,
    );
    const externalMailResponse = await http('/__fixture/verification-mail');
    const externalMail = asRecord(await externalMailResponse.json());
    assert(
      externalMailResponse.ok && typeof externalMail?.token === 'string',
      'local verification email is captured',
    );
    const externalVerified = await browserJson(
      page,
      outcomeOf(`client.verifyEmail(${JSON.stringify(externalMail.token)})`),
    );
    assert(
      asRecord(externalVerified)?.ok === true,
      'external Google mailbox can complete local verification',
    );
    const restoredGoogleFixture = await browserJson(
      page,
      outcomeOf(`client.login({ email: '${email}', password: '${password}' })`),
    );
    assert(
      asRecord(restoredGoogleFixture)?.ok === true,
      'existing Reader remains usable after signup',
    );

    phase = 'valid Reader State navigation performs zero identity calls';

    console.info(
      'Consumer browser phase: valid Reader State navigation performs zero identity calls',
    );
    tracker.reset();
    await page.goto(`${base}${DOC_B}`);
    await installClient(page, bundle);
    const navigated = await browserJson(page, outcomeOf('client.getSnapshot()'));
    assert(asRecord(navigated)?.ok === true, 'snapshot resolves after navigation');
    assert(
      (asRecord(asRecord(navigated)?.value)?.subject as string) === loginRecord.subject,
      'same presentation subject after navigation',
    );
    assert(
      tracker.snapshot().me === 0 && tracker.snapshot().readerState === 0,
      'zero /me/token calls on navigation',
    );
    assert(tracker.snapshot().jwks <= 1, 'bounded initial JWKS behavior');
    await page.reload();
    await installClient(page, bundle);
    tracker.reset();
    const reloaded = await browserJson(page, outcomeOf('client.getSnapshot()'));
    assert(asRecord(reloaded)?.ok === true, 'snapshot resolves after reload');
    assert(
      tracker.snapshot().me === 0 && tracker.snapshot().readerState === 0,
      'zero /me/token calls on reload',
    );
    assert(tracker.snapshot().jwks === 0, 'cached keys verify without refetch');
    await page.goto(`${base}${DOC_A}`);
    await installClient(page, bundle);
    tracker.reset();
    const backAgain = await browserJson(page, outcomeOf('client.getSnapshot()'));
    assert(asRecord(backAgain)?.ok === true, 'snapshot resolves after second navigation');
    assert(
      tracker.snapshot().me === 0 && tracker.snapshot().readerState === 0,
      'zero /me/token calls across documents',
    );
    assert(tracker.snapshot().jwks === 0, 'cached keys shared across documents');

    phase = 'concurrent consumers renew exactly once after expiry';

    console.info('Consumer browser phase: concurrent consumers renew exactly once after expiry');
    await browserJson(
      page,
      outcomeOf(`
        (() => {
           const key = ConsumerClient.readerStateStorageKey({ service: window.location.origin, issuer: window.__cfg.issuer, audience: window.__cfg.audience });
           const stored = JSON.parse(window.localStorage.getItem(key));
          window.__clockOffset = stored.expiresAt - Math.floor(Date.now() / 1000) + 1;
          return stored.expiresAt;
        })()
      `),
    );
    tracker.reset();
    const renewed = await browserJson(
      page,
      outcomeOf(
        'Promise.all([client.getSnapshot(), client.getSnapshot(), client.getSnapshot(), client.getSnapshot(), client.getSnapshot()])',
      ),
    );
    assert(asRecord(renewed)?.ok === true, 'concurrent renewal resolves');
    assert(tracker.snapshot().readerState === 1, 'exactly one renewal for concurrent consumers');
    assert(tracker.snapshot().me === 0, 'renewal performs no /me call');

    phase = 'invalid signature is discarded without renewal';

    console.info('Consumer browser phase: invalid signature is discarded without renewal');
    tracker.reset();
    await browserJson(
      page,
      outcomeOf(`
        (() => {
           const key = ConsumerClient.readerStateStorageKey({ service: window.location.origin, issuer: window.__cfg.issuer, audience: window.__cfg.audience });
           const stored = JSON.parse(window.localStorage.getItem(key));
           stored.readerState = stored.readerState.slice(0, -4) + 'AAAA';
           window.localStorage.setItem(key, JSON.stringify(stored));
           return stored.readerState.length;
        })()
      `),
    );
    const tampered = await browserJson(page, outcomeOf('client.getSnapshot()'));
    assert(
      asRecord(tampered)?.ok === true && asRecord(tampered)?.value === null,
      'tampered Reader State is discarded',
    );
    assert(tracker.snapshot().readerState === 0, 'no renewal for invalid Reader State');

    phase = 'second user replaces previous state live in an open tab';

    console.info('Consumer browser phase: second user replaces previous state live in an open tab');
    const restoredBeforeReplacement = await browserJson(
      page,
      outcomeOf('client.refreshReaderState()'),
    );
    assert(asRecord(restoredBeforeReplacement)?.ok === true, 'restore state before replacement');
    const previousSubject = asRecord(asRecord(restoredBeforeReplacement)?.value)?.subject;
    const second = await context.newPage();
    const secondTracker = createTracker();
    secondTracker.watch(second);
    await second.goto(`${base}${DOC_A}`);
    await installClient(second, bundle);
    await second.evaluate(
      `
        (() => {
          const scope = { service: window.location.origin, issuer: window.__cfg.issuer, audience: window.__cfg.audience };
          const key = 'usp.reader-state.v1.change.' + encodeURIComponent(scope.service) + '.' + encodeURIComponent(scope.issuer) + '.' + encodeURIComponent(scope.audience);
          let blocked = false;
          const queued = [];
          window.__blockReaderStateEvents = () => { blocked = true; };
          window.__releaseReaderStateEvents = () => {
            blocked = false;
            for (const event of queued.splice(0)) window.dispatchEvent(event);
          };
          window.addEventListener('storage', (event) => {
            if (!blocked || event.key !== key) return;
            event.stopImmediatePropagation();
            queued.push(new StorageEvent('storage', {
              key: event.key,
              newValue: event.newValue,
              oldValue: event.oldValue,
              storageArea: event.storageArea,
              url: event.url,
            }));
          }, true);
          return true;
        })()
      `,
    );
    const restoredSecondTab = await browserJson(second, outcomeOf('client.getSnapshot()'));
    assert(asRecord(restoredSecondTab)?.ok === true, 'open second tab restores Reader State');
    assert(
      asRecord(asRecord(restoredSecondTab)?.value)?.subject === previousSubject,
      'open second tab starts with the previous presentation subject',
    );
    await browserJson(
      second,
      'client.observeReaderState((state) => { if (state !== null) window.__replacementSubject = state.subject; }); return null;',
    );
    secondTracker.reset();
    const otherEmail = 'fixture-second@example.com';
    const otherRegistered = await browserJson(
      page,
      outcomeOf(
        `client.register({ name: 'Second Reader', email: '${otherEmail}', password: '${password}' })`,
      ),
    );
    assert(asRecord(otherRegistered)?.ok === true, 'second registration');
    await verifyLatestEmail();
    const otherLogin = await browserJson(
      page,
      outcomeOf(`client.login({ email: '${otherEmail}', password: '${password}' })`),
    );
    assert(asRecord(otherLogin)?.ok === true, 'later login replaces Reader State');
    assert(
      asRecord(asRecord(otherLogin)?.value)?.subject !== loginRecord.subject,
      'replacement carries the new opaque subject',
    );
    const replacementSubject = asRecord(asRecord(otherLogin)?.value)?.subject;
    assert(typeof replacementSubject === 'string', 'replacement subject is available');
    await second.waitForFunction(
      (expected: string) =>
        (globalThis as Record<string, unknown>).__replacementSubject === expected,
      replacementSubject,
    );
    const liveReplacement = await browserJson(second, outcomeOf('client.getSnapshot()'));
    assert(
      asRecord(asRecord(liveReplacement)?.value)?.subject === replacementSubject,
      'replacement propagates to the already-open second tab',
    );
    assert(
      asRecord(asRecord(liveReplacement)?.value)?.sessionStatus === 'unknown',
      'cross-tab replacement does not claim a live session',
    );
    assert(
      secondTracker.snapshot().me === 0 && secondTracker.snapshot().readerState === 0,
      'live replacement performs no credentialed Identity calls in the second tab',
    );

    phase = 'manual refresh propagates live to an already-current tab';

    console.info(
      'Consumer browser phase: manual refresh propagates live to an already-current tab',
    );
    await browserJson(
      second,
      'window.__manualRefreshIssuedAt = undefined; client.observeReaderState((state) => { if (state !== null) window.__manualRefreshIssuedAt = state.issuedAt; }); return null;',
    );
    await pause(1100);
    const manualRefresh = await browserJson(page, outcomeOf('client.refreshReaderState()'));
    assert(asRecord(manualRefresh)?.ok === true, 'manual Reader State refresh succeeds');
    const manualRefreshIssuedAt = asRecord(asRecord(manualRefresh)?.value)?.issuedAt;
    assert(typeof manualRefreshIssuedAt === 'number', 'manual refresh has a new issue time');
    await second.waitForFunction(
      (expected: number) =>
        (globalThis as Record<string, unknown>).__manualRefreshIssuedAt === expected,
      manualRefreshIssuedAt,
    );
    assert(
      (await browserJson(second, 'return window.__manualRefreshIssuedAt;')) ===
        manualRefreshIssuedAt,
      'manual refresh replacement propagates to the already-current tab',
    );

    phase = 'newer cross-tab login wins over an older delayed refresh';

    console.info(
      'Consumer browser phase: newer cross-tab login wins over an older delayed refresh',
    );
    let releaseDelayedRefresh: () => void = () => undefined;
    let delayedRefreshReady: () => void = () => undefined;
    const delayedRefreshBlocked = new Promise<void>((resolve) => {
      releaseDelayedRefresh = resolve;
    });
    const delayedRefreshResponse = new Promise<void>((resolve) => {
      delayedRefreshReady = resolve;
    });
    const olderTabLogin = await browserJson(
      second,
      outcomeOf(`client.login({ email: '${email}', password: '${password}' })`),
    );
    assert(asRecord(olderTabLogin)?.ok === true, 'older tab has a live Reader credential');
    await browserJson(
      second,
      `(() => {
        const key = ConsumerClient.readerStateStorageKey({ service: window.location.origin, issuer: window.__cfg.issuer, audience: window.__cfg.audience });
        const stored = JSON.parse(window.localStorage.getItem(key));
        window.__clockOffset = stored.expiresAt - Math.floor(Date.now() / 1000) + 1;
        return stored.expiresAt;
      })()`,
    );
    await second.route('**/v1/auth/reader-state', async (route) => {
      const response = await route.fetch();
      delayedRefreshReady();
      await delayedRefreshBlocked;
      await route.fulfill({ response });
    });
    await browserJson(second, 'window.__blockReaderStateEvents(); return null;');
    const delayedRefresh = browserJson(second, outcomeOf('client.refreshReaderState()'));
    const refreshRace = await Promise.race([
      delayedRefreshResponse.then(() => ({ kind: 'request' as const })),
      delayedRefresh.then((value) => ({ kind: 'completed' as const, value })),
      pause(15_000).then(() => ({ kind: 'timeout' as const })),
    ]);
    if (refreshRace.kind !== 'request') {
      const outcome = asRecord(refreshRace.kind === 'completed' ? refreshRace.value : null);
      throw new Error(
        `Expected refresh request; observed ${refreshRace.kind} (ok=${String(outcome?.ok)}, code=${String(outcome?.code)})`,
      );
    }
    const newerCrossTabLogin = await browserJson(
      page,
      outcomeOf(`client.login({ email: '${email}', password: '${password}' })`),
    );
    assert(asRecord(newerCrossTabLogin)?.ok === true, 'newer cross-tab login succeeds');
    const newerCrossTabSubject = asRecord(asRecord(newerCrossTabLogin)?.value)?.subject;
    assert(typeof newerCrossTabSubject === 'string', 'newer cross-tab subject is available');
    releaseDelayedRefresh();
    const delayedRefreshOutcome = await delayedRefresh;
    assert(
      asRecord(delayedRefreshOutcome)?.ok === false &&
        asRecord(delayedRefreshOutcome)?.code === 'unauthenticated',
      'older refresh is rejected after the persisted mutation revision advances',
    );
    await browserJson(second, 'window.__releaseReaderStateEvents(); return null;');
    await second.waitForFunction(
      (expected: string) =>
        (globalThis as Record<string, unknown>).__replacementSubject === expected,
      newerCrossTabSubject,
    );
    await second.unroute('**/v1/auth/reader-state');
    const crossTabRefresh = await browserJson(second, outcomeOf('client.getSnapshot()'));
    assert(
      asRecord(asRecord(crossTabRefresh)?.value)?.subject === newerCrossTabSubject,
      'newer cross-tab login remains the shared Reader State',
    );

    phase = 'newer replacement wins over a delayed login response';

    console.info('Consumer browser phase: newer replacement wins over a delayed login response');
    let releaseDelayedReplacementLogin: () => void = () => undefined;
    let delayedReplacementLoginReady: () => void = () => undefined;
    const delayedReplacementLoginBlocked = new Promise<void>((resolve) => {
      releaseDelayedReplacementLogin = resolve;
    });
    const delayedReplacementLoginResponse = new Promise<void>((resolve) => {
      delayedReplacementLoginReady = resolve;
    });
    await page.route('**/v1/auth/reader-session/login', async (route) => {
      const response = await route.fetch();
      delayedReplacementLoginReady();
      await delayedReplacementLoginBlocked;
      await route.fulfill({ response });
    });
    const delayedReplacementLogin = browserJson(
      page,
      outcomeOf(`client.login({ email: '${email}', password: '${password}' })`),
    );
    await delayedReplacementLoginResponse;
    const newerLogin = browserJson(
      second,
      outcomeOf(`client.login({ email: '${otherEmail}', password: '${password}' })`),
    );
    await pause(100);
    releaseDelayedReplacementLogin();
    await delayedReplacementLogin;
    const newerLoginOutcome = await newerLogin;
    assert(asRecord(newerLoginOutcome)?.ok === true, 'newer replacement login succeeds');
    await page.unroute('**/v1/auth/reader-session/login');
    const replacementAfterDelayedLogin = await browserJson(
      second,
      outcomeOf('client.refreshReaderState()'),
    );
    assert(
      asRecord(asRecord(replacementAfterDelayedLogin)?.value)?.subject === replacementSubject,
      'Reader State refresh retains the newer replacement session',
    );

    phase = 'logout wins over a delayed login response';

    console.info('Consumer browser phase: logout wins over a delayed login response');
    let releaseDelayedLogoutLogin: () => void = () => undefined;
    let delayedLogoutLoginReady: () => void = () => undefined;
    const delayedLogoutLoginBlocked = new Promise<void>((resolve) => {
      releaseDelayedLogoutLogin = resolve;
    });
    const delayedLogoutLoginResponse = new Promise<void>((resolve) => {
      delayedLogoutLoginReady = resolve;
    });
    await page.route('**/v1/auth/reader-session/login', async (route) => {
      const response = await route.fetch();
      delayedLogoutLoginReady();
      await delayedLogoutLoginBlocked;
      await route.fulfill({ response });
    });
    const delayedLogoutLogin = browserJson(
      page,
      outcomeOf(`client.login({ email: '${email}', password: '${password}' })`),
    );
    await delayedLogoutLoginResponse;
    const laterLogout = browserJson(second, outcomeOf('client.logout()'));
    await pause(100);
    releaseDelayedLogoutLogin();
    await delayedLogoutLogin;
    const laterLogoutOutcome = await laterLogout;
    assert(asRecord(laterLogoutOutcome)?.ok === true, 'later logout succeeds');
    await page.unroute('**/v1/auth/reader-session/login');
    const localStateAfterDelayedLoginLogout = await browserJson(
      second,
      outcomeOf(`
        (async () => {
          const scope = { service: window.location.origin, issuer: window.__cfg.issuer, audience: window.__cfg.audience };
          const key = ConsumerClient.readerStateStorageKey(scope);
          return {
            snapshot: await client.getSnapshot(),
            stored: window.localStorage.getItem(key),
          };
        })()
      `),
    );
    assert(
      asRecord(asRecord(localStateAfterDelayedLoginLogout)?.value)?.snapshot === null &&
        asRecord(asRecord(localStateAfterDelayedLoginLogout)?.value)?.stored === null,
      'serialized logout owns final local Reader State cleanup',
    );
    const refreshAfterDelayedLogin = await browserJson(
      second,
      outcomeOf('client.refreshReaderState()'),
    );
    assert(
      asRecord(refreshAfterDelayedLogin)?.ok === false &&
        asRecord(refreshAfterDelayedLogin)?.code === 'unauthenticated',
      'Reader State refresh cannot resurrect the delayed login after logout',
    );
    const restoreReplacement = await browserJson(
      second,
      outcomeOf(`client.login({ email: '${otherEmail}', password: '${password}' })`),
    );
    assert(asRecord(restoreReplacement)?.ok === true, 'restore replacement after ordering tests');

    phase = 'refresh after logout marker cannot survive delayed server sign-out';

    console.info(
      'Consumer browser phase: refresh after logout marker cannot survive delayed server sign-out',
    );
    await browserJson(
      second,
      'window.__logoutRaceStates = []; client.observeReaderState((state) => { window.__logoutRaceStates.push(state?.subject ?? null); }); return null;',
    );
    let releaseDelayedSignOut: () => void = () => undefined;
    let delayedSignOutReady: () => void = () => undefined;
    const delayedSignOutBlocked = new Promise<void>((resolve) => {
      releaseDelayedSignOut = resolve;
    });
    const delayedSignOutRequest = new Promise<void>((resolve) => {
      delayedSignOutReady = resolve;
    });
    await page.route('**/v1/auth/reader-session/logout', async (route) => {
      delayedSignOutReady();
      await delayedSignOutBlocked;
      await route.continue();
    });
    const delayedSignOut = browserJson(page, outcomeOf('client.logout()'));
    await delayedSignOutRequest;
    await second.waitForFunction(
      () =>
        (globalThis as Record<string, unknown>).__logoutRaceStates instanceof Array &&
        ((globalThis as Record<string, unknown>).__logoutRaceStates as unknown[]).includes(null),
    );
    const refreshBetweenMarkerAndSignOut = await browserJson(
      second,
      outcomeOf('client.refreshReaderState()'),
    );
    assert(
      asRecord(refreshBetweenMarkerAndSignOut)?.ok === true,
      'refresh starts after logout marker while the authoritative session is still live',
    );
    releaseDelayedSignOut();
    const delayedSignOutOutcome = await delayedSignOut;
    assert(asRecord(delayedSignOutOutcome)?.ok === true, 'delayed server sign-out succeeds');
    await page.unroute('**/v1/auth/reader-session/logout');
    await second.waitForFunction(() => {
      const states = (globalThis as Record<string, unknown>).__logoutRaceStates;
      return states instanceof Array && states.at(-1) === null;
    });
    const stateAfterDelayedSignOut = await browserJson(
      second,
      outcomeOf(`
        (async () => {
          const scope = { service: window.location.origin, issuer: window.__cfg.issuer, audience: window.__cfg.audience };
          return {
            snapshot: await client.getSnapshot(),
            stored: window.localStorage.getItem(ConsumerClient.readerStateStorageKey(scope)),
          };
        })()
      `),
    );
    assert(
      asRecord(asRecord(stateAfterDelayedSignOut)?.value)?.snapshot === null &&
        asRecord(asRecord(stateAfterDelayedSignOut)?.value)?.stored === null,
      'logout completion owns final local clear after an intervening refresh',
    );

    const restoreAfterLogoutRace = await browserJson(
      second,
      outcomeOf(`client.login({ email: '${otherEmail}', password: '${password}' })`),
    );
    assert(
      asRecord(restoreAfterLogoutRace)?.ok === true,
      'login after completed logout remains valid',
    );

    phase = 'unavailable JWKS refresh recovers without credentialed renewal';

    console.info(
      'Consumer browser phase: unavailable JWKS refresh recovers without credentialed renewal',
    );
    await browserJson(
      page,
      outcomeOf(`
        (() => {
          for (let index = window.localStorage.length - 1; index >= 0; index -= 1) {
            const key = window.localStorage.key(index);
            if (key?.startsWith('usp.reader-state.v1.jwks.')) window.localStorage.removeItem(key);
          }
          window.__consumer = undefined;
          return true;
        })()
      `),
    );
    await page.route('**/v1/auth/jwks', (route) => route.abort());
    tracker.reset();
    const keysUnavailable = await browserJson(page, outcomeOf('client.getSnapshot()'));
    assert(asRecord(keysUnavailable)?.ok === false, 'unavailable verification keys surface');
    assert(
      asRecord(keysUnavailable)?.code === 'service-unavailable',
      'unavailable verification keys keep a stable code',
    );
    assert(tracker.snapshot().readerState === 0, 'JWKS outage never triggers credentialed renewal');
    await page.unroute('**/v1/auth/jwks');
    await browserJson(
      page,
      outcomeOf('(() => { window.__clockOffset = 61; return window.__clockOffset; })()'),
    );
    const keysRestored = await browserJson(page, outcomeOf('client.getSnapshot()'));
    assert(asRecord(keysRestored)?.ok === true, 'verification recovers after JWKS returns');
    assert(
      asRecord(asRecord(keysRestored)?.value)?.subject === replacementSubject,
      'restored key refresh verifies the retained Reader State',
    );
    assert(tracker.snapshot().readerState === 0, 'key-refresh restoration performs no renewal');
    await browserJson(page, outcomeOf('(() => { window.__clockOffset = 0; return true; })()'));

    phase = 'lost renewal session clears expired authentication';

    console.info('Consumer browser phase: lost renewal session clears expired authentication');
    await browserJson(
      page,
      outcomeOf(`
        (() => {
           const key = ConsumerClient.readerStateStorageKey({ service: window.location.origin, issuer: window.__cfg.issuer, audience: window.__cfg.audience });
           const stored = JSON.parse(window.localStorage.getItem(key));
           const renewalKey = 'usp.reader-session.v1.renewal.' + encodeURIComponent(window.location.origin) + '.' + encodeURIComponent(window.__cfg.issuer) + '.' + encodeURIComponent(window.__cfg.audience);
           window.sessionStorage.setItem(renewalKey, '');
           window.__clockOffset = stored.expiresAt - Math.floor(Date.now() / 1000) + 1;
           return true;
        })()
      `),
    );
    tracker.reset();
    const revoked = await browserJson(page, outcomeOf('client.getSnapshot()'));
    assert(
      asRecord(revoked)?.ok === true && asRecord(revoked)?.value === null,
      'denied renewal resolves anonymous',
    );
    assert(
      tracker.snapshot().sessionRefresh === 1 && tracker.snapshot().readerState === 0,
      'one denied renewal credential attempt before Reader State issuance',
    );
    const staleRead = await browserJson(page, outcomeOf('client.getSnapshot()'));
    assert(
      asRecord(staleRead)?.ok === true && asRecord(staleRead)?.value === null,
      'expired presentation state cannot resurrect the prior user without renewal credentials',
    );

    phase = 'service and network failure yield unavailable';

    console.info('Consumer browser phase: service and network failure yield unavailable');
    await page.goto(`${base}${DOC_B}`);
    await installClient(page, bundle);
    const relogin = await browserJson(
      page,
      outcomeOf(`client.login({ email: '${otherEmail}', password: '${password}' })`),
    );
    assert(asRecord(relogin)?.ok === true, 'login again for outage coverage');
    await browserJson(
      page,
      outcomeOf(`
        (() => {
           const key = ConsumerClient.readerStateStorageKey({ service: window.location.origin, issuer: window.__cfg.issuer, audience: window.__cfg.audience });
           const stored = JSON.parse(window.localStorage.getItem(key));
          window.__clockOffset = stored.expiresAt - Math.floor(Date.now() / 1000) + 1;
          return true;
        })()
      `),
    );
    await page.route('**/v1/auth/reader-state', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/problem+json',
        body: '{"type":"urn:problem:internal-error","title":"Internal Server Error","status":500,"code":"internal-error"}',
      }),
    );
    const outage = await browserJson(page, outcomeOf('client.getSnapshot()'));
    assert(asRecord(outage)?.ok === false, 'service failure surfaces');
    assert(asRecord(outage)?.code === 'service-unavailable', 'stable unavailable code');
    await page.unroute('**/v1/auth/reader-state');
    await page.route('**/v1/auth/reader-state', (route) => route.abort());
    const offline = await browserJson(page, outcomeOf('client.getSnapshot()'));
    assert(asRecord(offline)?.ok === false, 'network failure surfaces');
    assert(asRecord(offline)?.code === 'network-unavailable', 'stable network code');
    await page.unroute('**/v1/auth/reader-state');

    phase = 'separate deployment stays isolated';

    console.info('Consumer browser phase: separate deployment stays isolated');
    tracker.reset();
    const foreign = await browserJson(
      page,
      outcomeOf(`
        ConsumerClient.createConsumerClient({
          baseUrl: window.location.origin,
          issuer: 'https://unrelated.example',
          audience: 'unrelated-web',
        }).getSnapshot()
      `),
    );
    assert(
      asRecord(foreign)?.ok === true && asRecord(foreign)?.value === null,
      'unrelated deployment has no credentials',
    );
    assert(
      tracker.snapshot().me === 0 && tracker.snapshot().readerState === 0,
      'no probing for unrelated deployments',
    );

    phase = 'logout propagates credential-free to the open second tab';

    console.info(
      'Consumer browser phase: logout propagates credential-free to the open second tab',
    );
    secondTracker.reset();
    await browserJson(
      second,
      'client.observeReaderState((state) => { if (state === null) window.__consumerLoggedOut = true; }); return null;',
    );
    await browserJson(page, outcomeOf('client.logout()'));
    await second.waitForFunction(
      () => (globalThis as Record<string, unknown>).__consumerLoggedOut === true,
    );
    const propagated = await browserJson(second, outcomeOf('client.getSnapshot()'));
    assert(
      asRecord(propagated)?.ok === true && asRecord(propagated)?.value === null,
      'logout notification clears the second tab',
    );
    assert(
      secondTracker.snapshot().me === 0 && secondTracker.snapshot().readerState === 0,
      'propagated logout performs no identity calls',
    );

    phase = 'failed server logout stays visible';

    console.info('Consumer browser phase: failed server logout stays visible');
    const finalLogin = await browserJson(
      page,
      outcomeOf(`client.login({ email: '${otherEmail}', password: '${password}' })`),
    );
    assert(asRecord(finalLogin)?.ok === true, 'login again for logout-failure coverage');
    await page.route('**/v1/auth/reader-session/logout', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/problem+json',
        body: '{"type":"urn:problem:internal-error","title":"Internal Server Error","status":500,"code":"internal-error"}',
      }),
    );
    const failedLogout = await browserJson(page, outcomeOf('client.logout()'));
    assert(asRecord(failedLogout)?.ok === false, 'failed logout surfaces');
    assert(asRecord(failedLogout)?.code === 'logout-failed', 'stable logout-failed code');
    await second.waitForFunction(() => {
      const states = (globalThis as Record<string, unknown>).__logoutRaceStates;
      return states instanceof Array && states.at(-1) === null;
    });
    const stateAfterFailedLogout = await browserJson(second, outcomeOf('client.getSnapshot()'));
    assert(
      asRecord(stateAfterFailedLogout)?.ok === true &&
        asRecord(stateAfterFailedLogout)?.value === null,
      'failed server logout still owns final cross-tab local clear',
    );
    await page.unroute('**/v1/auth/reader-session/logout');

    phase = 'unsupported browser auth mutations fail closed after local logout';

    console.info(
      'Consumer browser phase: unsupported browser auth mutations fail closed after local logout',
    );
    const unsupported = await context.newPage();
    await unsupported.goto(`${base}${DOC_A}`);
    await installClient(unsupported, bundle);
    const unsupportedOutcomes = await browserJson(
      unsupported,
      `
        const originalLocks = navigator.locks;
        const originalStorage = window.localStorage;
        const requests = [];
        const originalFetch = window.fetch;
        window.fetch = async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : input, window.location.href).pathname;
          if (path === '/v1/auth/reader-session/login' || path === '/v1/auth/reader-session/logout') requests.push(path);
          return originalFetch(input, init);
        };
        const makeStore = () => {
          const values = new Map();
          return {
            values,
            getItem: (key) => values.get(key) ?? null,
            setItem: (key, value) => values.set(key, value),
            removeItem: (key) => values.delete(key),
          };
        };
        const run = async (locks, storage) => {
          Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
          Object.defineProperty(window, 'localStorage', { configurable: true, value: storage });
          const store = makeStore();
          const client = ConsumerClient.createConsumerClient({
            baseUrl: window.location.origin,
            issuer: window.__cfg.issuer,
            audience: window.__cfg.audience,
            readerStateStore: store,
            broadcast: null,
          });
          const scope = { service: window.location.origin, issuer: window.__cfg.issuer, audience: window.__cfg.audience };
          const stateKey = ConsumerClient.readerStateStorageKey(scope);
          store.setItem(stateKey, 'locally-retained-state');
          const login = await (async () => { ${outcomeOf(`client.login({ email: '${otherEmail}', password: '${password}' })`)} })();
          const retainedBeforeLogout = store.getItem(stateKey);
          const logout = await (async () => { ${outcomeOf('client.logout()')} })();
          return { login, logout, retainedBeforeLogout, storedAfterLogout: store.getItem(stateKey) };
        };
        const rejectedLocks = { request: () => Promise.reject(new Error('lock denied')) };
        const failingStorage = {
          getItem: () => { throw new Error('storage denied'); },
          setItem: () => { throw new Error('storage denied'); },
          removeItem: () => { throw new Error('storage denied'); },
        };
        const outcomes = {
          absentLocks: await run(undefined, originalStorage),
          rejectedLocks: await run(rejectedLocks, originalStorage),
          unavailableStorage: await run(originalLocks, undefined),
          failingStorage: await run(originalLocks, failingStorage),
        };
        let runtimeStorageFailure = false;
        const runtimeScope = { service: window.location.origin, issuer: window.__cfg.issuer, audience: window.__cfg.audience };
        const stateKey = ConsumerClient.readerStateStorageKey(runtimeScope);
        const runtimeStorage = new Proxy(originalStorage, {
          get(target, property, receiver) {
            if (property === 'getItem' || property === 'setItem' || property === 'removeItem') {
              return (key, value) => {
                if (
                  runtimeStorageFailure &&
                  key === stateKey &&
                  (property === 'setItem' || property === 'removeItem')
                )
                  throw new Error('storage denied');
                return target[property].call(target, key, value);
              };
            }
            return Reflect.get(target, property, receiver);
          },
        });
        Object.defineProperty(window, 'localStorage', { configurable: true, value: runtimeStorage });
        const runtimeClient = ConsumerClient.createConsumerClient({
          baseUrl: window.location.origin,
          issuer: window.__cfg.issuer,
          audience: window.__cfg.audience,
          readerStateStore: runtimeStorage,
          broadcast: null,
        });
        const unsupportedRequests = [...requests];
        requests.length = 0;
        const runtimeLogin = await (async () => { ${outcomeOf(`runtimeClient.login({ email: '${otherEmail}', password: '${password}' })`)} })();
        const runtimeInitialRefresh = await (async () => { ${outcomeOf('runtimeClient.refreshReaderState()')} })();
        runtimeStorageFailure = true;
        const runtimeRefresh = await (async () => { ${outcomeOf('runtimeClient.refreshReaderState()')} })();
        const runtimeLogout = await (async () => { ${outcomeOf('runtimeClient.logout()')} })();
        Object.defineProperty(navigator, 'locks', { configurable: true, value: originalLocks });
        Object.defineProperty(window, 'localStorage', { configurable: true, value: originalStorage });
        window.fetch = originalFetch;
        return { outcomes, requests: unsupportedRequests, runtimeLogin, runtimeInitialRefresh, runtimeRefresh, runtimeLogout };
      `,
    );
    const unsupportedRecord = asRecord(asRecord(unsupportedOutcomes)?.outcomes);
    for (const scenario of [
      'absentLocks',
      'rejectedLocks',
      'unavailableStorage',
      'failingStorage',
    ]) {
      const result = asRecord(unsupportedRecord?.[scenario]);
      assert(
        asRecord(result?.login)?.code === 'unsupported-browser',
        `${scenario} login has stable unsupported-browser code`,
      );
      assert(
        result?.retainedBeforeLogout === 'locally-retained-state',
        `${scenario} login fails closed before changing local state`,
      );
      assert(
        asRecord(result.logout)?.code === 'unsupported-browser',
        `${scenario} logout reports server revocation did not run`,
      );
      assert(result.storedAfterLogout === null, `${scenario} logout clears local state first`);
    }
    assert(
      Array.isArray(asRecord(unsupportedOutcomes)?.requests) &&
        (asRecord(unsupportedOutcomes)?.requests as unknown[]).length === 0,
      'unsupported browser performs no login or server sign-out mutation',
    );
    assert(
      asRecord(asRecord(unsupportedOutcomes)?.runtimeLogin)?.ok === true,
      'runtime storage scenario establishes a live Reader session before refresh',
    );
    assert(
      asRecord(unsupportedOutcomes)?.runtimeInitialRefresh !== undefined &&
        asRecord(asRecord(unsupportedOutcomes)?.runtimeInitialRefresh)?.ok === true,
      'runtime storage scenario constructs and refreshes successfully before failure',
    );
    assert(
      asRecord(asRecord(unsupportedOutcomes)?.runtimeRefresh)?.code === 'unsupported-browser',
      'runtime localStorage save failure has stable unsupported-browser code',
    );
    assert(
      asRecord(asRecord(unsupportedOutcomes)?.runtimeLogout)?.code === 'unsupported-browser',
      'runtime localStorage clear failure has stable unsupported-browser code',
    );

    phase = 'cross-tab logout storage failure stays contained';

    console.info('Consumer browser phase: cross-tab logout storage failure stays contained');
    await browserJson(
      page,
      outcomeOf(`client.login({ email: '${otherEmail}', password: '${password}' })`),
    );
    await browserJson(
      unsupported,
      `
        window.__crossTabErrors = [];
        window.addEventListener('error', (event) => window.__crossTabErrors.push(event.message));
         window.addEventListener('unhandledrejection', (event) => window.__crossTabErrors.push(String(event.reason)));
         const stateKey = ConsumerClient.readerStateStorageKey({ service: window.location.origin, issuer: window.__cfg.issuer, audience: window.__cfg.audience });
         const persistedBeforeLogout = window.localStorage.getItem(stateKey);
         if (persistedBeforeLogout === null) throw new Error('expected valid persisted Reader State');
         const failingStore = {
           getItem: (key) => window.localStorage.getItem(key),
           setItem: (key, value) => window.localStorage.setItem(key, value),
           removeItem: (key) => {
             if (key === stateKey) throw new Error('storage denied');
             window.localStorage.removeItem(key);
           },
         };
        window.__crossTabStates = [];
        window.__crossTabClient = ConsumerClient.createConsumerClient({
          baseUrl: window.location.origin,
          issuer: window.__cfg.issuer,
          audience: window.__cfg.audience,
           readerStateStore: failingStore,
         });
         window.__crossTabBefore = await window.__crossTabClient.getSnapshot();
         window.__crossTabClient.observeReaderState((state) => window.__crossTabStates.push(state));
        return null;
      `,
    );
    await browserJson(page, outcomeOf('client.logout()'));
    await unsupported.waitForFunction(() => {
      const states = (globalThis as Record<string, unknown>).__crossTabStates;
      return states instanceof Array && states.length > 0;
    });
    const crossTabFailure = await browserJson(
      unsupported,
      'return { state: window.__crossTabStates.at(-1) ?? null, before: window.__crossTabBefore, errors: window.__crossTabErrors };',
    );
    assert(
      typeof asRecord(asRecord(crossTabFailure)?.before)?.subject === 'string' &&
        asRecord(crossTabFailure)?.state === null &&
        Array.isArray(asRecord(crossTabFailure)?.errors) &&
        (asRecord(crossTabFailure)?.errors as unknown[]).length === 0,
      'cross-tab storage failure is handled as unsupported-browser without an event error',
    );
    const reloadedAfterFailedRemoval = await browserJson(
      unsupported,
      `
        const next = ConsumerClient.createConsumerClient({
          baseUrl: window.location.origin,
          issuer: window.__cfg.issuer,
          audience: window.__cfg.audience,
          readerStateStore: window.__crossTabClient ? {
            getItem: (key) => window.localStorage.getItem(key),
            setItem: (key, value) => window.localStorage.setItem(key, value),
            removeItem: (key) => window.localStorage.removeItem(key),
          } : undefined,
          broadcast: null,
        });
        return await next.getSnapshot();
      `,
    );
    assert(
      reloadedAfterFailedRemoval === null,
      'new controller cannot restore state after failed cross-tab removal',
    );
    await unsupported.close();

    await second.close();
    await context.close();
    console.log(
      'Consumer browser acceptance passed: zero-call navigation/reload, one renewal, revocation, outage, isolation and logout propagation.',
    );
  } catch (cause) {
    if (diagnosticPage !== undefined && !diagnosticPage.isClosed()) {
      const summary = await Promise.race([
        diagnosticPage
          .evaluate<string>(`JSON.stringify({ path: location.pathname, title: document.title })`)
          .catch(() => 'Page diagnostics unavailable'),
        pause(2000).then(() => 'Page diagnostics timed out'),
      ]);
      // Only fixed document labels; no fixture values, cookies, storage,
      // response bodies or tokens are inspected here.
      console.info('Consumer browser state:', summary.slice(0, 500));
    }
    const failure = cause instanceof Error ? (cause.message.split('\n', 1)[0] ?? '') : '';
    const boundedFailure = failure.startsWith('Timed out waiting for ')
      ? failure
      : failure.startsWith('Expected refresh request; observed ')
        ? failure
        : failure.startsWith('Consumer browser assertion: ')
          ? failure
          : 'unclassified browser or transport failure';
    console.error(`Consumer browser acceptance failed during phase: ${phase} (${boundedFailure})`);
    throw new Error(`Consumer browser acceptance failed during ${phase}`, { cause });
  } finally {
    try {
      await browser?.close();
    } finally {
      if (worker !== undefined) await stopWorker(worker);
      await rm(state, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runConsumerBrowserTest().catch(() => {
    // Raw browser/transport exceptions can carry fixture values; no raw output.
    console.error(
      'Consumer browser acceptance failed. Run the test harness for its bounded stage report.',
    );
    process.exitCode = 1;
  });
}
