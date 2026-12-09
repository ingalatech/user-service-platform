import { createServer, type Socket } from 'node:net';
import { TLSSocket, createSecureContext } from 'node:tls';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createNodeSmtpSendMail } from '../../scripts/local-smtp-transport.js';

const fixtures = resolve(fileURLToPath(new URL('.', import.meta.url)), '../fixtures/local-smtp');
const ca = readFileSync(resolve(fixtures, 'ca.pem'));
const serverKey = readFileSync(resolve(fixtures, 'server.key'));
const serverCert = readFileSync(resolve(fixtures, 'server.pem'));
const wrongHostKey = readFileSync(resolve(fixtures, 'wrong-host.key'));
const wrongHostCert = readFileSync(resolve(fixtures, 'wrong-host.pem'));

interface SmtpFixture {
  readonly port: number;
  readonly commands: string[];
  readonly message: Promise<string>;
  close(): Promise<void>;
}

async function startSmtpFixture(input: {
  readonly key: Buffer;
  readonly cert: Buffer;
}): Promise<SmtpFixture> {
  const commands: string[] = [];
  let resolveMessage!: (value: string) => void;
  const message = new Promise<string>((resolve) => {
    resolveMessage = resolve;
  });
  const server = createServer((plainSocket) => {
    plainSocket.write('220 localhost ESMTP\r\n');
    let buffer = '';
    let inData = false;
    let data = '';
    const consume = (socket: Socket) => {
      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        for (;;) {
          const boundary = buffer.indexOf('\r\n');
          if (boundary < 0) break;
          const line = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (inData) {
            if (line === '.') {
              inData = false;
              resolveMessage(data);
              data = '';
              socket.write('250 queued\r\n');
            } else {
              data += `${line}\r\n`;
            }
            continue;
          }
          commands.push(line);
          if (line.startsWith('EHLO ')) socket.write('250-localhost\r\n250 STARTTLS\r\n');
          else if (line === 'STARTTLS') {
            socket.write('220 begin TLS\r\n');
            socket.removeAllListeners('data');
            socket.pause();
            const secure = new TLSSocket(socket, {
              isServer: true,
              secureContext: createSecureContext({ key: input.key, cert: input.cert }),
            });
            secure.on('error', () => undefined);
            consume(secure);
            secure.resume();
          } else if (line === 'AUTH LOGIN') socket.write('334 username\r\n');
          else if (line === 'dGVzdC11c2Vy') socket.write('334 password\r\n');
          else if (line === 'dGVzdC1wYXNz') socket.write('235 authenticated\r\n');
          else if (line.startsWith('MAIL FROM:') || line.startsWith('RCPT TO:'))
            socket.write('250 accepted\r\n');
          else if (line === 'DATA') {
            inData = true;
            socket.write('354 send message\r\n');
          } else if (line === 'QUIT') socket.write('221 bye\r\n');
        }
      });
    };
    consume(plainSocket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, 'localhost', () => {
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('SMTP fixture did not bind.');
  return {
    port: address.port,
    commands,
    message,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
  };
}

const openFixtures: SmtpFixture[] = [];
afterEach(async () => {
  await Promise.all(openFixtures.splice(0).map((fixture) => fixture.close()));
});

function mailer(port: number, trust: Buffer) {
  return createNodeSmtpSendMail(
    { host: 'localhost', port, secure: false, user: 'test-user', pass: 'test-pass' },
    { ca: trust },
  );
}

const message = {
  from: 'User Service <noreply@example.test>',
  to: 'admin@example.test',
  subject: 'Invitation',
  text: 'Choose a password',
  html: '<p>Choose a password</p>',
};

describe('Node-local SMTP adapter', () => {
  it('upgrades via STARTTLS and delivers through the existing SMTP conversation', async () => {
    const fixture = await startSmtpFixture({ key: serverKey, cert: serverCert });
    openFixtures.push(fixture);
    await mailer(fixture.port, ca)(message);
    const delivered = await fixture.message;
    expect(fixture.commands).toContain('STARTTLS');
    expect(fixture.commands.filter((command) => command.startsWith('EHLO '))).toHaveLength(2);
    expect(fixture.commands).toContain('AUTH LOGIN');
    expect(delivered).toContain('Subject: Invitation');
    expect(delivered).toContain('Choose a password');
  });

  it('rejects an untrusted TLS certificate before SMTP authentication', async () => {
    const fixture = await startSmtpFixture({ key: serverKey, cert: serverCert });
    openFixtures.push(fixture);
    await expect(mailer(fixture.port, wrongHostCert)(message)).rejects.toThrow();
    expect(fixture.commands).not.toContain('AUTH LOGIN');
  });

  it('rejects a trusted certificate whose hostname does not match', async () => {
    const fixture = await startSmtpFixture({ key: wrongHostKey, cert: wrongHostCert });
    openFixtures.push(fixture);
    await expect(mailer(fixture.port, wrongHostCert)(message)).rejects.toThrow();
    expect(fixture.commands).not.toContain('AUTH LOGIN');
  });
});
