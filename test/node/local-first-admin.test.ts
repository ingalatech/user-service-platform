import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { TLSSocket, createSecureContext } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const wranglerConfig = resolve(root, 'config/local-first-admin.wrangler.jsonc');
const wrangler = resolve(root, 'node_modules/wrangler/bin/wrangler.js');
const tsx = resolve(root, 'node_modules/.bin/tsx');
const certificateDirectory = resolve(root, 'test/fixtures/local-smtp');
const childProcesses: ChildProcess[] = [];
const temporaryDirectories: string[] = [];
const mailServers: Server[] = [];

afterEach(async () => {
  for (const child of childProcesses.splice(0)) {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) =>
        child.once('exit', () => {
          resolve();
        }),
      );
    }
  }
  await Promise.all(
    mailServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) =>
          server.close(() => {
            resolve();
          }),
        ),
    ),
  );
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(resolve(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function run(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeout?: number },
): string {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout: options.timeout ?? 120_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} failed (${String(result.status)}): ${result.stderr.slice(-2000)} ${result.stdout.slice(-1000)}`,
    );
  }
  return result.stdout;
}

async function runAsync(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<string> {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  childProcesses.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const timer = setTimeout(() => child.kill('SIGTERM'), 30_000);
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => {
      resolve(code);
    });
  });
  clearTimeout(timer);
  if (status !== 0)
    throw new Error(`Local invitation command failed (${String(status)}): ${stderr.slice(-1000)}`);
  return stdout;
}

interface MailServer {
  readonly server: Server;
  readonly port: number;
  readonly message: Promise<string>;
}

async function startMailServer(): Promise<MailServer> {
  const [key, cert] = await Promise.all([
    readFile(resolve(certificateDirectory, 'server.key')),
    readFile(resolve(certificateDirectory, 'server.pem')),
  ]);
  let resolveMessage!: (message: string) => void;
  const message = new Promise<string>((resolve) => {
    resolveMessage = resolve;
  });
  const server = createServer((socket) => {
    socket.write('220 localhost ESMTP\r\n');
    let buffer = '';
    let inData = false;
    let body = '';
    const consume = (stream: Socket) => {
      stream.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        for (;;) {
          const end = buffer.indexOf('\r\n');
          if (end < 0) return;
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (inData) {
            if (line === '.') {
              inData = false;
              resolveMessage(body);
              body = '';
              stream.write('250 queued\r\n');
            } else body += `${line}\r\n`;
          } else if (line.startsWith('EHLO ')) stream.write('250-localhost\r\n250 STARTTLS\r\n');
          else if (line === 'STARTTLS') {
            stream.write('220 begin TLS\r\n');
            stream.removeAllListeners('data');
            stream.pause();
            const secure = new TLSSocket(stream, {
              isServer: true,
              secureContext: createSecureContext({ key, cert }),
            });
            secure.on('error', () => undefined);
            consume(secure);
            secure.resume();
          } else if (line === 'AUTH LOGIN') stream.write('334 username\r\n');
          else if (line === 'dGVzdC11c2Vy') stream.write('334 password\r\n');
          else if (line === 'dGVzdC1wYXNz') stream.write('235 authenticated\r\n');
          else if (line.startsWith('MAIL FROM:') || line.startsWith('RCPT TO:'))
            stream.write('250 accepted\r\n');
          else if (line === 'DATA') {
            inData = true;
            stream.write('354 send message\r\n');
          } else if (line === 'QUIT') stream.write('221 bye\r\n');
        }
      });
    };
    consume(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, 'localhost', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Could not start SMTP test server.');
  mailServers.push(server);
  return { server, port: address.port, message };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  return port;
}

function startWorker(input: {
  cwd: string;
  persistTo: string;
  envFile: string;
  port: number;
}): ChildProcess {
  const child = spawn(
    wrangler,
    [
      'dev',
      '--config',
      wranglerConfig,
      '--local',
      '--ip',
      '127.0.0.1',
      '--port',
      String(input.port),
      '--persist-to',
      input.persistTo,
      '--env-file',
      input.envFile,
    ],
    { cwd: input.cwd, stdio: ['ignore', 'ignore', 'ignore'] },
  );
  childProcesses.push(child);
  return child;
}

async function waitForWorker(port: number): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}/v1/health`);
      if (response.ok) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw new Error('Wrangler dev did not become ready.');
}

describe('local first Administrator command', () => {
  it('uses an isolated persisted D1 shared with Wrangler dev and completes acceptance and login over HTTP', async () => {
    const fixture = await temporaryDirectory('user-service-371-');
    const state = resolve(fixture, 'state');
    const secret = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
    const mailServer = await startMailServer();
    const envFile = resolve(fixture, 'private-worker.env');
    await writeFile(
      envFile,
      [
        `BETTER_AUTH_SECRET=${secret}`,
        'AUTH_MAIL_TRANSPORT=inmemory',
        'AUTH_MAIL_FROM=User Service <noreply@example.test>',
      ].join('\n'),
      { mode: 0o600 },
    );
    await chmod(envFile, 0o600);
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${String(port)}`;
    run(
      process.execPath,
      [
        wrangler,
        'd1',
        'migrations',
        'apply',
        'DB',
        '--local',
        '--config',
        wranglerConfig,
        '--persist-to',
        state,
        '--env-file',
        '/dev/null',
      ],
      { cwd: fixture },
    );
    const env = {
      ...process.env,
      BETTER_AUTH_SECRET: secret,
      SMTP_HOST: 'localhost',
      SMTP_PORT: String(mailServer.port),
      SMTP_SECURE: 'false',
      SMTP_USER: 'test-user',
      SMTP_PASSWORD: 'test-pass',
      AUTH_MAIL_FROM: 'User Service <noreply@example.test>',
      AUTH_MAIL_ALLOWLIST: 'admin@example.test',
      LOCAL_ADMIN_BASE_URL: baseUrl,
      NODE_EXTRA_CA_CERTS: resolve(certificateDirectory, 'ca.pem'),
    };
    const command = await runAsync(
      process.execPath,
      [
        tsx,
        'scripts/invite-first-admin.ts',
        '--env',
        'local',
        '--email',
        'admin@example.test',
        '--persist-to',
        state,
      ],
      { cwd: root, env },
    );
    expect(command).toContain('"status":201');
    expect(command).not.toContain('admin@example.test');
    expect(command).not.toContain(secret);
    expect(command).not.toContain('token=');
    expect(command).not.toContain('test-pass');
    const delivered = await Promise.race([
      mailServer.message,
      new Promise<never>((_, reject) =>
        setTimeout(() => {
          reject(new Error('SMTP fixture received no invitation.'));
        }, 10_000),
      ),
    ]);
    const token = /\/admin\/aceptar-invitacion\?token=([^\s&<>]+)/.exec(delivered)?.[1];
    expect(token).toBeDefined();

    const child = startWorker({ cwd: fixture, persistTo: state, envFile, port });
    expect(child.pid).toBeDefined();
    try {
      await waitForWorker(port);
      const accepted = await fetch(`${baseUrl}/v1/admin/auth/invitations/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token,
          name: 'First Admin',
          password: 'Correct-horse-41',
          passwordConfirmation: 'Correct-horse-41',
        }),
      });
      expect(accepted.status).toBe(201);
      const login = await fetch(`${baseUrl}/v1/admin/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'admin@example.test', password: 'Correct-horse-41' }),
      });
      expect(login.status).toBe(200);
    } finally {
      child.kill('SIGTERM');
      if (child.exitCode === null)
        await new Promise<void>((resolve) =>
          child.once('exit', () => {
            resolve();
          }),
        );
    }
    const verification = run(
      process.execPath,
      [
        wrangler,
        'd1',
        'execute',
        'DB',
        '--local',
        '--config',
        wranglerConfig,
        '--persist-to',
        state,
        '--command',
        'SELECT state FROM administrator_initial_invitation WHERE id=1',
        '--env-file',
        '/dev/null',
      ],
      { cwd: fixture },
    );
    expect(verification).toContain('completed');
  }, 120_000);
});
