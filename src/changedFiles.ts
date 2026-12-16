import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import type { BaselineComparisonContext } from './baseline.ts';
import { withTemporaryFolder } from './mutationRun.ts';
import {
  changedLinesDiffArguments,
  changedScope,
  diffHunks,
  isUnitTestFile,
} from './mutationScope.ts';
import type { FileScope } from './mutationScope.ts';
import {
  affectedProductionFiles,
  changedTestFiles,
  isSourceFile,
  isTestFile,
} from './testScope.ts';

export interface Selection {
  scopes: FileScope[];
  comparison?: { root: string; context: BaselineComparisonContext; production: FileScope[] };
}

interface Options {
  root: string;
  base: string;
  sameFolderTests: boolean;
  isProduction: (path: string) => boolean;
  isIgnored: (path: string) => boolean;
}

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Number.POSITIVE_INFINITY });

const pathsOf = (output: string) => output.split('\0').filter((path) => path !== '');

const comparisonBase = (root: string, revision: string) => {
  const [left = '', right = ''] = revision.split('...');

  if (revision.includes('...')) {
    return git(root, 'merge-base', '--', left || 'HEAD', right || 'HEAD').trim();
  }

  const [start = ''] = revision.split('..');

  return start === '' ? 'HEAD' : start;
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
    const helpers = changes.some((path) => !isTestFile(path));
    const candidates = helpers ? [...knownFiles] : changes;
    const tests = changedTestFiles(candidates, isProduction, options.isIgnored);
    const existing = tests.filter((path) => knownFiles.has(path));
    const changedTests = sameFolderTests ? existing.filter(isUnitTestFile) : existing;

    return affectedProductionFiles({
      changedTests,
      changedPaths: new Set(changes),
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

// Stryker discovers only real node_modules directories when it builds its sandbox.
const linkDependencies = (root: string, baseline: string): void => {
  const modules = join(root, 'node_modules');
  const target = join(baseline, 'node_modules');

  if (
    lstatSync(modules, { throwIfNoEntry: false })?.isDirectory() === true &&
    lstatSync(target, { throwIfNoEntry: false }) === undefined
  ) {
    mkdirSync(target);

    for (const entry of readdirSync(modules, { withFileTypes: true })) {
      const kind = entry.isFile() ? 'file' : 'junction';

      symlinkSync(join(modules, entry.name), join(target, entry.name), kind);
    }
  }

  for (const entry of readdirSync(baseline, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'node_modules') {
      continue;
    }

    const current = join(root, entry.name);

    if (lstatSync(current, { throwIfNoEntry: false })?.isDirectory() === true) {
      linkDependencies(current, join(baseline, entry.name));
    }
  }
};

export const withChangedFiles = async <Result>(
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
    .filter((path) => isSourceFile(path) && !isProduction(path) && !isIgnored(path))
    .filter((path) => !options.sameFolderTests || !isTestFile(path) || isUnitTestFile(path));

  if (tests.length === 0) {
    return run({ scopes });
  }

  return withTemporaryFolder('mutation-base-', async (baseline) => {
    const revision = comparisonBase(root, base);

    git(
      root,
      `--work-tree=${baseline}`,
      'restore',
      '--overlay',
      '--worktree',
      `--source=${revision}`,
      '--',
      '.',
    );

    const affected = affectedFiles(options, tests, baseline, revision);

    if (affected.size === 0) {
      return run({ scopes });
    }

    linkDependencies(root, baseline);

    const combined = new Map(scopes.map((scope) => [scope.path, scope]));

    for (const path of affected.keys()) {
      combined.set(path, { path });
    }

    const context = {
      basePaths: affected,
      hunksByFile: diffHunks(diff),
      productionRangesByFile: new Map(scopes.map(({ path, ranges }) => [path, ranges ?? []])),
    };

    return run({
      scopes: [...combined.values()].toSorted((left, right) => (left.path < right.path ? -1 : 1)),
      comparison: { root: baseline, context, production: scopes },
    });
  });
};
