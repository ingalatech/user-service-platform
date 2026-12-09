import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateLocalPersistencePath } from '../../scripts/local-persistence-path.js';

const fixtures: string[] = [];

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map((fixture) => rm(fixture, { recursive: true, force: true })),
  );
});

async function fixture(): Promise<{ root: string; isolated: string }> {
  const root = await mkdtemp(resolve(tmpdir(), 'local-persist-root-'));
  fixtures.push(root);
  const isolated = resolve(root, 'isolated-state');
  await mkdir(isolated);
  await mkdir(resolve(root, '.wrangler'));
  return { root, isolated };
}

describe('local persistence path policy', () => {
  it('accepts a canonical isolated directory and its effective v3 destination', async () => {
    const { root, isolated } = await fixture();
    await expect(validateLocalPersistencePath(isolated, root)).resolves.toBe(isolated);
  });

  it.each(['.wrangler', '.wrangler/v3', '.'])(
    'rejects default-state overlap at %s',
    async (path) => {
      const { root } = await fixture();
      await expect(validateLocalPersistencePath(resolve(root, path), root)).rejects.toThrow(
        /isolated --persist-to/,
      );
    },
  );

  it('rejects a path that contains the default Wrangler state', async () => {
    const { root } = await fixture();
    await expect(validateLocalPersistencePath(root, root)).rejects.toThrow(/isolated --persist-to/);
  });

  it('rejects symlink components, ambiguous traversal, and non-directories', async () => {
    const { root, isolated } = await fixture();
    const alias = resolve(root, 'alias');
    await symlink(isolated, alias, 'dir');
    await expect(validateLocalPersistencePath(alias, root)).rejects.toThrow(/symbolic links/);
    await expect(
      validateLocalPersistencePath(`${root}/isolated-state/../isolated-state`, root),
    ).rejects.toThrow(/unambiguous/);
    await expect(validateLocalPersistencePath(resolve(root, 'missing'), root)).rejects.toThrow();
  });
});
