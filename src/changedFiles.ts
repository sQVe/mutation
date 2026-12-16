import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, symlinkSync } from 'node:fs';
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
import { affectedProductionFiles, changedTestFiles } from './testScope.ts';

export interface Selection {
  scopes: FileScope[];
  comparison?: { root: string; context: BaselineComparisonContext };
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

const regularFile = (root: string, path: string) =>
  lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile() === true;

const affectedFiles = (
  options: Options,
  tests: string[],
  baseline: string,
  untracked: string[],
) => {
  const { root, base, isProduction, sameFolderTests } = options;
  const before = pathsOf(git(root, 'ls-tree', '-r', '-z', '--name-only', base));
  const tracked = pathsOf(git(root, 'ls-files', '-z'));
  const knownFiles = new Set([...before, ...tracked, ...untracked]);

  const existing = before.filter(
    (path) => isProduction(path) && regularFile(root, path) && regularFile(baseline, path),
  );

  const readFileVersions = (path: string) =>
    [baseline, root]
      .filter((directory) => regularFile(directory, path))
      .map((directory) => readFileSync(join(directory, path), 'utf8'));

  return affectedProductionFiles({
    changedTests: tests,
    readFileVersions,
    knownFiles,
    existingProductionFiles: new Set(existing),
    isProduction,
    sameFolderTests,
  });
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

  const changed = changedTestFiles([...pathsOf(names), ...untracked], isProduction, isIgnored);

  const tests = options.sameFolderTests ? changed.filter(isUnitTestFile) : changed;

  if (tests.length === 0) {
    return run({ scopes });
  }

  return withTemporaryFolder('mutation-base-', async (baseline) => {
    git(
      root,
      `--work-tree=${baseline}`,
      'restore',
      '--overlay',
      '--worktree',
      `--source=${base}`,
      '--',
      '.',
    );

    const affected = affectedFiles(options, tests, baseline, untracked);

    if (affected.length === 0) {
      return run({ scopes });
    }

    const modules = join(baseline, 'node_modules');

    if (lstatSync(modules, { throwIfNoEntry: false }) === undefined) {
      symlinkSync(join(root, 'node_modules'), modules, 'junction');
    }

    const combined = new Map(scopes.map((scope) => [scope.path, scope]));

    for (const path of affected) {
      combined.set(path, { path });
    }

    const context = {
      testAffectedPaths: new Set(affected),
      hunksByFile: diffHunks(diff),
      productionRangesByFile: new Map(scopes.map(({ path, ranges }) => [path, ranges ?? []])),
    };

    return run({
      scopes: [...combined.values()].toSorted((left, right) => (left.path < right.path ? -1 : 1)),
      comparison: { root: baseline, context },
    });
  });
};
