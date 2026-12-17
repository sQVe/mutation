import { execFileSync, spawnSync } from 'node:child_process';

import type { BaseTests } from './mutationRun.ts';

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Number.POSITIVE_INFINITY });

export const resolveRevision = (cwd: string, revision: string): string | undefined => {
  const result = spawnSync(
    'git',
    ['rev-parse', '--verify', '--quiet', '--end-of-options', revision],
    { cwd, encoding: 'utf8' },
  );

  return result.status === 0 ? result.stdout.trim() : undefined;
};

export const readBaseTests = (root: string, base: string, tests: string[]): BaseTests => {
  const contents: BaseTests = new Map(tests.map((test) => [test, null]));

  const tree = git(
    root,
    '--literal-pathspecs',
    'ls-tree',
    '-rz',
    '--end-of-options',
    base,
    '--',
    ...tests,
  );

  for (const entry of tree.split('\0')) {
    if (!entry) {
      continue;
    }

    const separator = entry.indexOf('\t');
    const path = entry.slice(separator + 1);
    const [mode, , object] = entry.slice(0, separator).split(' ');

    if (!contents.has(path)) {
      continue;
    }

    if (mode?.startsWith('100') !== true || object === undefined) {
      throw new Error(`Expected a regular test file at ${path}`);
    }

    contents.set(path, git(root, 'cat-file', 'blob', object));
  }

  return contents;
};
