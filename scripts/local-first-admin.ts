import { resolve } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import type { Env } from '../src/env.js';
import { LOCAL_PROFILE } from '../src/config/profiles.js';
import { createIdentityRuntime } from '../src/features/identity/identity-runtime.js';
import { createInitialAdministratorInvitation } from '../src/features/identity/admin-initial-invitation.js';
import { resolveSmtpConfig, SmtpAuthMailer } from '../src/features/identity/smtp-transport.js';
import { createNodeSmtpSendMail } from './local-smtp-transport.js';

export interface LocalFirstAdministratorInput {
  readonly email: string;
  readonly persistTo: string;
  readonly root?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export type LocalFirstAdministratorResult =
  | { readonly status: 201; readonly code: 'requested' }
  | {
      readonly status: 409;
      readonly code:
        | 'admin-already-bootstrapped'
        | 'admin-bootstrap-in-progress'
        | 'admin-bootstrap-state-conflict';
    }
  | { readonly status: 503; readonly code: 'service-unavailable' }
  | { readonly status: 500; readonly code: 'internal-error' };

function localStatePath(persistTo: string, root: string): string {
  const target = resolve(persistTo);
  const regularState = resolve(root, '.wrangler');
  if (target === root || target === regularState || target.startsWith(`${regularState}/`)) {
    throw new Error(
      'Local invitation requires an isolated --persist-to directory, not the default Wrangler state.',
    );
  }
  return target;
}

function localOrigin(value: string | undefined): string {
  const raw = value?.trim() ?? 'http://localhost:8787';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('LOCAL_ADMIN_BASE_URL must be an HTTP loopback origin.');
  }
  if (
    url.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error('LOCAL_ADMIN_BASE_URL must be an HTTP loopback origin.');
  }
  return url.origin;
}

export async function inviteFirstAdministratorLocally(
  input: LocalFirstAdministratorInput,
): Promise<LocalFirstAdministratorResult> {
  const root = resolve(input.root ?? process.cwd());
  const persistTo = localStatePath(input.persistTo, root);
  const env = input.env ?? process.env;
  const required = [
    'BETTER_AUTH_SECRET',
    'SMTP_HOST',
    'SMTP_PORT',
    'SMTP_USER',
    'SMTP_PASSWORD',
    'AUTH_MAIL_FROM',
    'AUTH_MAIL_ALLOWLIST',
  ] as const;
  if (required.some((name) => !env[name])) {
    throw new Error(
      'Local invitation requires BETTER_AUTH_SECRET and configured SMTP credentials, sender, and recipient allowlist in the process environment.',
    );
  }

  const proxy = await getPlatformProxy<Env>({
    configPath: resolve(root, 'config/local-first-admin.wrangler.jsonc'),
    envFiles: [],
    remoteBindings: false,
    persist: { path: resolve(persistTo, 'v3') },
  });
  try {
    const pendingDeliveries: Promise<unknown>[] = [];
    const runtimeEnv: Env = {
      ...LOCAL_PROFILE,
      DB: proxy.env.DB,
      BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
      AUTH_MAIL_TRANSPORT: 'smtp',
      AUTH_MAIL_FROM: env.AUTH_MAIL_FROM,
      AUTH_MAIL_ALLOWLIST: env.AUTH_MAIL_ALLOWLIST,
      AUTH_APP_NAME: env.AUTH_APP_NAME ?? LOCAL_PROFILE.AUTH_APP_NAME,
      SMTP_HOST: env.SMTP_HOST,
      SMTP_PORT: env.SMTP_PORT,
      SMTP_SECURE: env.SMTP_SECURE ?? 'false',
      SMTP_USER: env.SMTP_USER,
      SMTP_PASSWORD: env.SMTP_PASSWORD,
    };
    const smtpConfig = resolveSmtpConfig(runtimeEnv);
    const mailer = new SmtpAuthMailer(smtpConfig, createNodeSmtpSendMail(smtpConfig));
    const requestUrl = localOrigin(env.LOCAL_ADMIN_BASE_URL);
    const runtime = createIdentityRuntime({
      env: runtimeEnv,
      requestUrl,
      authMailer: mailer,
      background: (task) => pendingDeliveries.push(task),
    });
    const result = await createInitialAdministratorInvitation({
      db: runtimeEnv.DB,
      runtime,
      email: input.email,
      accessSubject: 'local-command-operator',
      requestId: crypto.randomUUID(),
    });
    let outcome: LocalFirstAdministratorResult;
    switch (result.kind) {
      case 'created':
        outcome = { status: 201, code: 'requested' };
        break;
      case 'already-initialized':
        outcome = { status: 409, code: 'admin-already-bootstrapped' };
        break;
      case 'in-progress':
        outcome = { status: 409, code: 'admin-bootstrap-in-progress' };
        break;
      case 'delivery-failed':
        outcome = { status: 503, code: 'service-unavailable' };
        break;
      case 'conflicting-legacy-state':
        outcome = { status: 409, code: 'admin-bootstrap-state-conflict' };
        break;
      case 'internal-error':
        outcome = { status: 500, code: 'internal-error' };
        break;
    }
    await Promise.allSettled(pendingDeliveries);
    return outcome;
  } finally {
    await proxy.dispose();
  }
}
