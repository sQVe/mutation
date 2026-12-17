import { lstatSync } from 'node:fs';
import { join } from 'node:path';

import type { Mutant, StrykerReport } from './mutationReport.ts';
import { isSurvivor } from './mutationReport.ts';
import type { FileScope } from './mutationScope.ts';
import { auditScope, isIgnoredByPatterns, isUnitTestFile } from './mutationScope.ts';

const isRegularFile = (path: string) => {
  try {
    return lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOTDIR') {
      return false;
    }

    throw error;
  }
};

export const siblingScope = (
  root: string,
  paths: string[],
  isProduction: (path: string) => boolean,
  ignored: string[],
): { scopes: FileScope[]; tests: string[] } => {
  const tests: string[] = [];

  const changed = paths.filter(
    (path) => isUnitTestFile(path) && !isIgnoredByPatterns(path, ignored),
  );

  const targets = new Set<string>();

  for (const test of changed) {
    const stem = test.replace(/\.test\.tsx?$/, '');

    const candidates = [`${stem}.ts`, `${stem}.tsx`].filter(
      (path) => isProduction(path) && isRegularFile(join(root, path)),
    );

    const [target] = candidates;

    if (target === undefined || candidates.length !== 1) {
      process.stderr.write(`No unique production sibling for ${test}. Skipping this test.\n`);

      continue;
    }

    targets.add(target);
    tests.push(test);
  }

  return { scopes: auditScope([...targets], isProduction), tests };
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
