import { connect as connectTcp } from 'node:net';
import { connect as connectTls, type ConnectionOptions } from 'node:tls';
import { Readable, Writable, type Duplex } from 'node:stream';
import type {
  WorkersSmtpConfig,
  WorkersSmtpConnect,
  WorkersSmtpSocket,
} from '../src/features/identity/smtp-client.js';
import { deliverViaWorkersSmtp } from '../src/features/identity/smtp-client.js';
import type { SmtpOutboundMail, SmtpSendMail } from '../src/features/identity/smtp-transport.js';

function streams(
  socket: Duplex,
  hostname: string,
  ca?: ConnectionOptions['ca'],
): WorkersSmtpSocket {
  return {
    readable: Readable.toWeb(socket) as ReadableStream<Uint8Array>,
    writable: Writable.toWeb(socket) as WritableStream<Uint8Array>,
    startTls: () => {
      const secured = connectTls({
        socket,
        servername: hostname,
        rejectUnauthorized: true,
        ...(ca === undefined ? {} : { ca }),
      });
      return streams(secured, hostname, ca);
    },
    close: () => socket.destroy(),
  };
}

function nodeSmtpConnect(hostname: string, ca?: ConnectionOptions['ca']): WorkersSmtpConnect {
  return ({ hostname: requestedHost, port }, options) => {
    if (requestedHost !== hostname) throw new Error('SMTP target did not match configured host.');
    if (options.secureTransport === 'on') {
      return streams(
        connectTls({
          host: hostname,
          port,
          servername: hostname,
          rejectUnauthorized: true,
          ...(ca === undefined ? {} : { ca }),
        }),
        hostname,
        ca,
      );
    }
    return streams(connectTcp({ host: hostname, port }), hostname, ca);
  };
}

export function createNodeSmtpSendMail(
  config: WorkersSmtpConfig,
  tlsOptions: { readonly ca?: ConnectionOptions['ca'] } = {},
): SmtpSendMail {
  const connect = nodeSmtpConnect(config.host, tlsOptions.ca);
  return async (mail: SmtpOutboundMail) => {
    await deliverViaWorkersSmtp({
      config,
      envelope: mail,
      connect,
      heloName: 'localhost',
    });
    return {};
  };
}
