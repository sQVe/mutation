import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

import type { BaselineComparisonContext } from './baseline.ts';
import { errorMessageOf } from './errorMessage.ts';
import { withTemporaryFolder } from './mutationRun.ts';
import {
  changedLinesDiffArguments,
  changedScope,
  diffHunks,
  isUnitTestFile,
} from './mutationScope.ts';
import type { FileScope } from './mutationScope.ts';
import { affectedProductionFiles, changedTestFiles, isSourceFile } from './testScope.ts';

export interface Selection {
  root?: string;
  setupError?: string;
  scopes: FileScope[];
  comparison?: { root: string; context: BaselineComparisonContext; production: FileScope[] };
}

interface Options {
  root: string;
  base: string;
  sameFolderTests: boolean;
  isProduction: (path: string) => boolean;
  isIgnored: (path: string) => boolean;
  vitestConfig?: string;
}

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Number.POSITIVE_INFINITY });

const pathsOf = (output: string) => output.split('\0').filter((path) => path !== '');

const comparisonRange = (root: string, revision: string) => {
  if (revision.endsWith('^!')) {
    const end = revision.slice(0, -'^!'.length);

    return { start: `${end}^`, end };
  }

  const [left = '', right = ''] = revision.split(/\.\.\.?/);
  const end = right || 'HEAD';

  const start = revision.includes('...')
    ? git(root, 'merge-base', '--', left || 'HEAD', end).trim()
    : left || 'HEAD';

  return { start, end };
};

const renamedFiles = (root: string, revision: string) => {
  const output = git(
    root,
    'diff',
    '--name-status',
    '-z',
    '-M',
    '--diff-filter=R',
    '--end-of-options',
    revision,
    '--',
  );

  const fields = pathsOf(output);
  const renamed = new Map<string, string>();
  const fieldsPerRename = 3;

  for (let index = 0; index < fields.length; index += fieldsPerRename) {
    const before = fields[index + 1];
    const after = fields[index + 2];

    if (before !== undefined && after !== undefined) {
      renamed.set(after, before);
    }
  }

  return renamed;
};

const filesInTree = (root: string, paths: string[]) =>
  new Set(
    paths.filter((path) => {
      try {
        return lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile() === true;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOTDIR') {
          return false;
        }

        throw error;
      }
    }),
  );

const setupChanged = (
  directory: string,
  paths: Set<string>,
  changes: string[],
  config?: string,
) => {
  const configs =
    config === undefined
      ? [...paths].filter((path) => /^(?:vitest|vite)\.config\.[cm]?[jt]s$/.test(path))
      : [config];

  return configs.some((path) => {
    if (!paths.has(path)) {
      return false;
    }

    const source = readFileSync(join(directory, path), 'utf8');

    return source.includes('setupFiles') && changes.some((change) => source.includes(change));
  });
};

const affectedFiles = (options: Options, changes: string[], baseline: string, base: string) => {
  const { root, isProduction, sameFolderTests } = options;

  const before = filesInTree(
    baseline,
    pathsOf(git(root, 'ls-tree', '-r', '-z', '--name-only', base)),
  );

  const current = filesInTree(
    root,
    pathsOf(git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard')),
  );

  const renamed = renamedFiles(root, options.base);
  const basePaths = new Map<string, string>();

  for (const path of current) {
    const previous = renamed.get(path) ?? path;

    if (before.has(previous) && isProduction(path)) {
      basePaths.set(path, previous);
    }
  }

  const affected = (directory: string, knownFiles: Set<string>, production: Set<string>) => {
    const tests = changedTestFiles([...knownFiles], isProduction, options.isIgnored);
    const changedTests = sameFolderTests ? tests.filter(isUnitTestFile) : tests;

    const inputs = setupChanged(directory, knownFiles, changes, options.vitestConfig)
      ? changedTests
      : changes;

    return affectedProductionFiles({
      changedTests,
      changedPaths: new Set(inputs),
      readFileVersions: (path) => [readFileSync(join(directory, path), 'utf8')],
      knownFiles,
      existingProductionFiles: production,
      isProduction: (path) => production.has(path) || isProduction(path),
      sameFolderTests,
    });
  };

  const previous = new Set(affected(baseline, before, new Set(basePaths.values())));
  const selected = new Set(affected(root, current, new Set(basePaths.keys())));

  return new Map([...basePaths].filter(([path, old]) => selected.has(path) || previous.has(old)));
};

const installedModules = (directory: string, searchParents: boolean): string | undefined => {
  const local = join(directory, 'node_modules');

  if (statSync(local, { throwIfNoEntry: false })?.isDirectory() === true) {
    return local;
  }

  const parent = dirname(directory);

  return searchParents && parent !== directory ? installedModules(parent, true) : undefined;
};

const linkPackages = (modules: string, target: string, root: string, snapshot: string): void => {
  mkdirSync(target);

  for (const entry of readdirSync(modules, { withFileTypes: true })) {
    const source = join(modules, entry.name);
    const destination = join(target, entry.name);

    if (entry.name.startsWith('@') && entry.isDirectory()) {
      linkPackages(source, destination, root, snapshot);

      continue;
    }

    const resolved = entry.isSymbolicLink() ? realpathSync(source) : source;
    const path = relative(root, resolved);

    const external =
      isAbsolute(path) || path.startsWith('..') || path.split(sep).includes('node_modules');

    const local = entry.isSymbolicLink() && !external;
    const dependency = local ? join(snapshot, path) : source;
    const kind = entry.isFile() ? 'file' : 'junction';

    symlinkSync(dependency, destination, kind);
  }
};

// Stryker discovers only real node_modules directories when it builds its sandbox.
const linkDependencies = (root: string, snapshot: string): void => {
  const pending = new Set(['']);

  for (const path of pending) {
    const directory = join(snapshot, path);
    const modules = installedModules(join(root, path), path === '');
    const target = join(directory, 'node_modules');

    if (modules !== undefined && lstatSync(target, { throwIfNoEntry: false }) === undefined) {
      linkPackages(modules, target, root, snapshot);
    }

    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === '.git') {
        continue;
      }

      const child = join(path, entry.name);

      if (lstatSync(join(root, child), { throwIfNoEntry: false })?.isDirectory() === true) {
        pending.add(child);
      }
    }
  }
};

const checkout = (root: string, directory: string, revision: string) => {
  const commit = git(
    root,
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${revision}^{commit}`,
  ).trim();

  const hooks = `core.hooksPath=${join(directory, '.git', 'hooks')}`;

  git(
    root,
    '-c',
    hooks,
    'clone',
    '--shared',
    '--no-checkout',
    '--quiet',
    '--template=',
    '--',
    root,
    directory,
  );

  git(directory, '-c', hooks, 'checkout', '--detach', '--quiet', commit);
};

const selectChanges = async <Result>(
  options: Options,
  run: (selection: Selection) => Promise<Result>,
): Promise<Result> => {
  const { root, base, isProduction, isIgnored } = options;
  const diff = git(root, ...changedLinesDiffArguments(base));
  const untracked = pathsOf(git(root, 'ls-files', '-z', '--others', '--exclude-standard'));
  const scopes = changedScope(diff, untracked, isProduction);

  const names = git(
    root,
    'diff',
    '--name-only',
    '-z',
    '--no-renames',
    '--end-of-options',
    base,
    '--',
  );

  const tests = [...pathsOf(names), ...untracked]
    .map((path) => path.replace(/(^|\/)__snapshots__\/(.+)\.snap$/, '$1$2'))
    .filter((path) => isSourceFile(path) || path.endsWith('.json'))
    .filter((path) => !isProduction(path) && !isIgnored(path));

  if (tests.length === 0) {
    return run({ scopes });
  }

  return withTemporaryFolder('mutation-base-', async (baseline) => {
    let affected: Map<string, string>;

    try {
      checkout(root, baseline, base);
      affected = affectedFiles(options, tests, baseline, base);

      for (const path of untracked) {
        affected.delete(path);
      }

      if (affected.size > 0) {
        linkDependencies(root, baseline);
      }
    } catch (error) {
      return run({ scopes, setupError: `Base comparison failed: ${errorMessageOf(error)}` });
    }

    if (affected.size === 0) {
      return run({ scopes });
    }

    const combined = new Map(scopes.map((scope) => [scope.path, scope]));

    for (const path of affected.keys()) {
      combined.set(path, { path });
    }

    const context = {
      basePaths: affected,
      hunksByFile: diffHunks(diff),
      productionRangesByFile: new Map(
        scopes.map(({ path, ranges }) => [
          path,
          ranges ?? [{ start: 1, end: Number.MAX_SAFE_INTEGER }],
        ]),
      ),
    };

    return run({
      scopes: [...combined.values()].toSorted((left, right) => (left.path < right.path ? -1 : 1)),
      comparison: { root: baseline, context, production: scopes },
    });
  });
};

export const withChangedFiles = async <Result>(
  options: Options,
  run: (selection: Selection) => Promise<Result>,
): Promise<Result> => {
  const { root, base } = options;

  if (!base.includes('..') && !base.endsWith('^!')) {
    return selectChanges(options, run);
  }

  const range = comparisonRange(root, base);

  const start = git(
    root,
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${range.start}^{commit}`,
  ).trim();

  return withTemporaryFolder('mutation-endpoint-', async (directory) => {
    checkout(root, directory, range.end);
    linkDependencies(root, directory);

    return selectChanges({ ...options, root: directory, base: start }, (selection) =>
      run({ ...selection, root: directory }),
    );
  });
};
