import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createTerminalPrompter,
  parseCreateArguments,
  requestFirstAdministrator,
  resolveCreateTarget,
  runCreateFirstAdministrator,
  type FirstAdministratorPrompter,
} from '../../scripts/create-first-administrator.js';

const repoRoot = resolve(process.cwd());
const serviceKey = 'synthetic-cli-service-key-value';
const password = 'Correct-Horse-99!';
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryRootWithProfile(
  environment: 'sandbox' | 'production',
  transform?: (text: string) => string,
): Promise<string> {
  const root = await mkdtemp(resolve(tmpdir(), 'user-service-365-cli-'));
  temporaryDirectories.push(root);
  const source = await readFile(
    resolve(repoRoot, 'config/environments', `.env.${environment}`),
    'utf8',
  );
  await mkdir(resolve(root, 'config/environments'), { recursive: true });
  await writeFile(
    resolve(root, 'config/environments', `.env.${environment}`),
    transform?.(source) ?? source,
    'utf8',
  );
  return root;
}

function scriptedPrompter(answers: readonly string[]): {
  prompter: FirstAdministratorPrompter;
  calls: string[];
} {
  const queue = [...answers];
  const calls: string[] = [];
  const next = (kind: 'visible' | 'hidden', label: string): Promise<string> => {
    calls.push(`${kind}:${label}`);
    const answer = queue.shift();
    if (answer === undefined) return Promise.reject(new Error(`No scripted answer for ${label}`));
    return Promise.resolve(answer);
  };
  return {
    calls,
    prompter: {
      promptVisible: (label) => next('visible', label),
      promptHidden: (label) => next('hidden', label),
    },
  };
}

describe('create-first-administrator CLI', () => {
  it('requires an explicit remote environment and recipient, and never accepts secrets as arguments', () => {
    expect(() => parseCreateArguments([])).toThrow(/--env/);
    expect(() => parseCreateArguments(['--env', 'local', '--email', 'admin@example.com'])).toThrow(
      /admin:setup-local|admin:invite-first/,
    );
    expect(() =>
      parseCreateArguments([
        '--env',
        'sandbox',
        '--email',
        'admin@example.com',
        '--service-key',
        'x',
      ]),
    ).toThrow(/Unknown command option/);
    expect(() =>
      parseCreateArguments(['--env', 'sandbox', '--email', 'admin@example.com', '--password', 'x']),
    ).toThrow(/Unknown command option/);
    expect(() =>
      parseCreateArguments([
        '--env',
        'sandbox',
        '--email',
        'admin@example.com',
        '--email',
        'other@example.com',
      ]),
    ).toThrow(/Duplicate/);
    expect(parseCreateArguments(['--env', 'sandbox', '--email', 'admin@example.com'])).toEqual({
      environment: 'sandbox',
      email: 'admin@example.com',
    });
  });

  it('derives the exact canonical destination from the versioned profile', () => {
    const target = resolveCreateTarget({
      environment: 'sandbox',
      email: 'admin@example.com',
    });
    expect(target).toEqual({
      environment: 'sandbox',
      email: 'admin@example.com',
      destination:
        'https://rch-rugbychampagne-user-service-sandbox.rch-evolucion.workers.dev/v1/operations/first-administrator',
    });
  });

  it('rejects profile destinations that differ from the Worker URL and preview hosts', async () => {
    const mismatchedRoot = await temporaryRootWithProfile('sandbox', (text) =>
      text.replace(
        'FIRST_ADMINISTRATOR_DESTINATION=https://rch-rugbychampagne-user-service-sandbox.rch-evolucion.workers.dev/v1/operations/first-administrator',
        'FIRST_ADMINISTRATOR_DESTINATION=https://other.example.test/v1/operations/first-administrator',
      ),
    );
    expect(() =>
      resolveCreateTarget({ environment: 'sandbox', email: 'admin@example.com' }, mismatchedRoot),
    ).toThrow(/does not match/);

    const previewRoot = await temporaryRootWithProfile('sandbox', (text) =>
      text.replaceAll(
        'rch-rugbychampagne-user-service-sandbox.rch-evolucion.workers.dev',
        'preview.rch-rugbychampagne-user-service-sandbox.rch-evolucion.workers.dev',
      ),
    );
    expect(() =>
      resolveCreateTarget({ environment: 'sandbox', email: 'admin@example.com' }, previewRoot),
    ).toThrow(/preview/i);
  });

  it('confirms environment and email before prompting for any secret, then sends only header credentials', async () => {
    const { prompter, calls } = scriptedPrompter([
      'sandbox',
      'admin@example.com',
      'Ada Admin',
      serviceKey,
      password,
      password,
    ]);
    let captured: Request | undefined;
    let capturedInit: RequestInit | undefined;
    const logs: string[] = [];
    const result = await runCreateFirstAdministrator({
      args: { environment: 'sandbox', email: 'admin@example.com' },
      prompter,
      log: (line) => logs.push(line),
      fetcher: (input, init) => {
        captured = new Request(input, init);
        capturedInit = init;
        return Promise.resolve(
          Response.json(
            { id: 'admin-1', email: 'admin@example.com', emailVerified: true },
            { status: 201 },
          ),
        );
      },
    });

    expect(result).toEqual({ status: 201, code: 'created' });
    const hiddenIndexes = calls
      .map((call, index) => (call.startsWith('hidden:') ? index : -1))
      .filter((index) => index >= 0);
    const visibleIndexes = calls
      .map((call, index) => (call.startsWith('visible:') ? index : -1))
      .filter((index) => index >= 0);
    expect(hiddenIndexes.length).toBeGreaterThan(0);
    expect(Math.max(...visibleIndexes)).toBeLessThan(Math.min(...hiddenIndexes));

    expect(captured?.url).toBe(
      'https://rch-rugbychampagne-user-service-sandbox.rch-evolucion.workers.dev/v1/operations/first-administrator',
    );
    expect(captured?.headers.get('authorization')).toBe(`Bearer ${serviceKey}`);
    expect(capturedInit?.redirect).toBe('error');
    expect(await captured?.json()).toEqual({
      email: 'admin@example.com',
      name: 'Ada Admin',
      password,
      passwordConfirmation: password,
      emailAttestation: true,
    });
    const observable = JSON.stringify({ result, logs });
    expect(observable).not.toContain(serviceKey);
    expect(observable).not.toContain(password);
  });

  it('requires reinforced production confirmation of destination and email before secrets', async () => {
    const destination =
      'https://rch-rugbychampagne-user-service-production.workers.dev/v1/operations/first-administrator';
    const { prompter, calls } = scriptedPrompter([
      'production',
      'admin@example.com',
      destination,
      'Ada Admin',
      serviceKey,
      password,
      password,
    ]);
    const result = await runCreateFirstAdministrator({
      args: { environment: 'production', email: 'admin@example.com' },
      prompter,
      fetcher: () =>
        Promise.resolve(
          Response.json(
            { id: 'admin-1', email: 'admin@example.com', emailVerified: true },
            {
              status: 201,
            },
          ),
        ),
    });
    expect(result.status).toBe(201);
    expect(calls.filter((call) => call.startsWith('visible:'))).toHaveLength(4);
    expect(calls.findIndex((call) => call.startsWith('hidden:'))).toBeGreaterThan(
      calls
        .map((call, index) => (call.startsWith('visible:') ? index : -1))
        .filter((i) => i >= 0)
        .at(-1) ?? -1,
    );
  });

  it('aborts before secret prompts and network when confirmation does not match', async () => {
    const { prompter, calls } = scriptedPrompter(['staging']);
    let fetched = false;
    await expect(
      runCreateFirstAdministrator({
        args: { environment: 'sandbox', email: 'admin@example.com' },
        prompter,
        fetcher: () => {
          fetched = true;
          return Promise.resolve(Response.json({}, { status: 201 }));
        },
      }),
    ).rejects.toThrow(/Confirmation/);
    expect(calls.some((call) => call.startsWith('hidden:'))).toBe(false);
    expect(fetched).toBe(false);
  });

  it('retries only the password after policy failure or mismatch and sends only the valid attempt', async () => {
    const weakPassword = 'weak1!';
    const mismatchedPassword = 'Different-Horse-99!';
    const { prompter, calls } = scriptedPrompter([
      'sandbox',
      'admin@example.com',
      'Ada Admin',
      serviceKey,
      weakPassword,
      password,
      mismatchedPassword,
      password,
      password,
    ]);
    const requests: Request[] = [];
    const logs: string[] = [];
    const requirements =
      'Use 15–128 characters, with at least 1 uppercase letter, 1 digit, and 1 symbol.';
    const result = await runCreateFirstAdministrator({
      args: { environment: 'sandbox', email: 'admin@example.com' },
      prompter: {
        ...prompter,
        promptHidden: (label) => {
          if (label.startsWith('New Administrator password')) {
            expect(logs).toContain(requirements);
          }
          return prompter.promptHidden(label);
        },
      },
      log: (line) => logs.push(line),
      fetcher: (input, init) => {
        requests.push(new Request(input, init));
        return Promise.resolve(Response.json({}, { status: 201 }));
      },
    });

    expect(result.status).toBe(201);
    expect(calls.filter((call) => call.startsWith('visible:'))).toHaveLength(3);
    expect(calls.filter((call) => call.startsWith('hidden:'))).toEqual([
      'hidden:SERVICE_KEY (hidden): ',
      'hidden:New Administrator password (hidden): ',
      'hidden:New Administrator password (hidden): ',
      'hidden:Confirm password (hidden): ',
      'hidden:New Administrator password (hidden): ',
      'hidden:Confirm password (hidden): ',
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.get('authorization')).toBe(`Bearer ${serviceKey}`);
    expect(await requests[0]?.json()).toMatchObject({ password, passwordConfirmation: password });
    expect(logs).toContain(`Password does not meet the requirements. ${requirements}`);
    expect(logs.join('\n')).not.toContain('min-length');
    expect(logs.join('\n')).toMatch(/do not match/);
    for (const secret of [serviceKey, weakPassword, mismatchedPassword, password]) {
      expect(logs.join('\n')).not.toContain(secret);
    }
  });

  it('sends the service key only as a Bearer header and never returns it', async () => {
    const secret = 'cli-request-secret-must-not-return';
    const result = await requestFirstAdministrator({
      destination: 'https://sandbox.example.test/v1/operations/first-administrator',
      email: 'admin@example.com',
      name: 'Ada Admin',
      password,
      serviceKey: secret,
      fetcher: () => Promise.resolve(Response.json({ code: 'forbidden' }, { status: 403 })),
    });
    expect(result).toEqual({ status: 403, code: 'forbidden' });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(password);
  });

  it('refuses hidden prompts without an interactive TTY', async () => {
    const prompter = createTerminalPrompter();
    await expect(prompter.promptHidden('SERVICE_KEY: ')).rejects.toThrow(/TTY/);
  });
});
