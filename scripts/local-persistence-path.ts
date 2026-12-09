import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, parse, relative, resolve, sep } from 'node:path';

function containsPath(parent: string, child: string): boolean {
  const fromParent = relative(parent, child);
  return (
    fromParent === '' ||
    (!fromParent.startsWith(`..${sep}`) && fromParent !== '..' && !isAbsolute(fromParent))
  );
}

async function canonicalDirectory(path: string): Promise<string> {
  const absolute = resolve(path);
  const { root } = parse(absolute);
  let current = root;
  for (const component of absolute.slice(root.length).split(sep).filter(Boolean)) {
    current = resolve(current, component);
    const info = await lstat(current);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(
        'Local invitation requires an unambiguous directory path without symbolic links.',
      );
    }
  }
  const canonical = await realpath(absolute);
  if (canonical !== absolute) {
    throw new Error('Local invitation requires an unambiguous canonical directory path.');
  }
  return canonical;
}

export async function validateLocalPersistencePath(
  persistTo: string,
  root: string,
): Promise<string> {
  if (
    !persistTo ||
    persistTo.split(/[\\/]/).some((component) => component === '.' || component === '..')
  ) {
    throw new Error('Local invitation requires an unambiguous --persist-to directory.');
  }
  const canonicalRoot = await canonicalDirectory(root);
  const regularState = resolve(canonicalRoot, '.wrangler');
  const requestedTarget = resolve(persistTo);
  const requestedEffectiveState = resolve(requestedTarget, 'v3');
  if (
    containsPath(regularState, requestedTarget) ||
    containsPath(requestedTarget, regularState) ||
    containsPath(regularState, requestedEffectiveState) ||
    containsPath(requestedEffectiveState, regularState)
  ) {
    throw new Error(
      'Local invitation requires an isolated --persist-to directory, not the default Wrangler state.',
    );
  }
  const canonicalTarget = await canonicalDirectory(persistTo);
  const effectiveState = resolve(canonicalTarget, 'v3');
  if (
    containsPath(regularState, canonicalTarget) ||
    containsPath(canonicalTarget, regularState) ||
    containsPath(regularState, effectiveState) ||
    containsPath(effectiveState, regularState)
  ) {
    throw new Error(
      'Local invitation requires an isolated --persist-to directory, not the default Wrangler state.',
    );
  }
  try {
    await canonicalDirectory(effectiveState);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return canonicalTarget;
}
