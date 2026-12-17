import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';

import type { Mutant, StrykerReport } from './mutationReport.ts';
import { isSurvivor } from './mutationReport.ts';
import type { FileScope } from './mutationScope.ts';
import { auditScope, isIgnoredByPatterns, isUnitTestFile } from './mutationScope.ts';

export type BaseTests = Map<string, string | null>;

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Number.POSITIVE_INFINITY });

export const siblingScope = (
  root: string,
  paths: string[],
  isProduction: (path: string) => boolean,
  ignored: string[],
): { scopes: FileScope[]; tests: string[] } => {
  const tests = paths.filter((path) => isUnitTestFile(path) && !isIgnoredByPatterns(path, ignored));
  const targets = new Set<string>();

  for (const test of tests) {
    const stem = test.replace(/\.test\.tsx?$/, '');

    const candidates = [`${stem}.ts`, `${stem}.tsx`].filter(
      (path) =>
        isProduction(path) &&
        lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile() === true,
    );

    const [target] = candidates;

    if (target === undefined || candidates.length !== 1) {
      process.stderr.write(`No unique production sibling for ${test}. Skipping this test.\n`);

      continue;
    }

    targets.add(target);
  }

  return { scopes: auditScope([...targets], isProduction), tests };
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

    if (!contents.has(path) || mode?.startsWith('100') !== true || object === undefined) {
      throw new Error(`Expected a regular test file at ${path}`);
    }

    contents.set(path, git(root, 'cat-file', 'blob', object));
  }

  return contents;
};

const identity = ({ location: { start, end }, mutatorName, replacement }: Mutant) =>
  JSON.stringify([start.line, start.column, end.line, end.column, mutatorName, replacement]);

export const excludeExisting = (current: StrykerReport, base: StrykerReport): string[] => {
  const existing: string[] = [];

  for (const [path, file] of Object.entries(current.files)) {
    const previous = new Map(
      (base.files[path]?.mutants ?? []).map((mutant) => [identity(mutant), mutant]),
    );

    file.mutants = file.mutants.filter((mutant) => {
      if (!isSurvivor(mutant)) {
        return true;
      }

      const before = previous.get(identity(mutant));

      if (before?.status === 'Killed') {
        return true;
      }

      if (before?.status === 'Ignored') {
        return false;
      }

      const { line, column } = mutant.location.start;
      const label = `${path}:${line}:${column} ${mutant.mutatorName}`;

      if (!before || !isSurvivor(before)) {
        throw new Error(`Inconclusive base result for ${label}: ${before?.status ?? 'missing'}`);
      }

      existing.push(`${label} ${JSON.stringify(mutant.replacement)}`);

      return false;
    });
  }

  return existing;
};
