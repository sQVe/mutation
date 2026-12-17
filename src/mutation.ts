import { readFileSync } from 'node:fs';
import { join, matchesGlob, relative, resolve } from 'node:path';

import { Instrumenter } from '@stryker-mutator/instrumenter';
import { noopLogger } from '@stryker-mutator/util';
import { z } from 'zod';

import type { Command } from './commandParser.ts';
import { configSchema, withSharedDefaults } from './mutationConfig.ts';
import type { StrykerConfig } from './mutationConfig.ts';
import { baseTree, git, readBaseTests } from './mutationGit.ts';
import { enabledIgnorers, unsupportedIgnorerError } from './mutationIgnorePolicy.ts';
import { mutationIgnorer } from './mutationIgnorer.ts';
import { buildMutationReport, falseSurvivorTest, isSurvivor } from './mutationReport.ts';
import type { MutationOutcome, StrykerReport } from './mutationReport.ts';
import { runStrykerReport } from './mutationRun.ts';
import type { InstrumentedMutants, StrykerRun } from './mutationRun.ts';
import {
  auditScope,
  changedLinesDiffArguments,
  changedScope,
  countedMutants,
  fitCap,
  isIgnoredByPatterns,
  isProductionFile,
  mutateConfigError,
  rejectedAuditPaths,
  unreportedFiles,
} from './mutationScope.ts';
import type { FileScope } from './mutationScope.ts';
import { excludeExisting, siblingScope } from './siblingTests.ts';

const readConfig = (path: string): StrykerConfig => {
  const parsed = configSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));

  if (!parsed.success) {
    throw new Error(`${path} is not a usable Stryker config: ${z.prettifyError(parsed.error)}`);
  }

  const problem = mutateConfigError(parsed.data.mutate, path);

  if (problem !== undefined) {
    throw new Error(problem);
  }

  return parsed.data;
};

const changedFiles = (
  root: string,
  base: string,
  isProduction: (path: string) => boolean,
  config: StrykerConfig,
) => {
  const tree = baseTree(root, base);
  const diff = git(root, ...changedLinesDiffArguments(tree ?? base));
  const untrackedOutput = git(root, 'ls-files', '-z', '--others', '--exclude-standard');
  const untracked = untrackedOutput.split('\0').filter((path) => path !== '');

  const scopes = changedScope(diff, untracked, isProduction);

  if (scopes.length > 0 || tree === undefined) {
    return { scopes };
  }

  const names = git(
    root,
    'diff',
    '--name-only',
    '--no-renames',
    '-z',
    '--end-of-options',
    tree,
    '--',
  );

  const paths = [...names.split('\0').filter(Boolean), ...untracked];

  if (paths.some(isProduction)) {
    return { scopes };
  }

  const siblings = siblingScope(root, paths, isProduction, config.ignorePatterns ?? []);

  if (siblings.scopes.length === 0) {
    return { scopes };
  }

  if (config['testFiles'] !== undefined || config.bun?.['testFiles'] !== undefined) {
    throw new Error('Test comparisons need automatic discovery. Remove testFiles.');
  }

  if (config['inPlace'] === true) {
    throw new Error('Test comparisons need a Stryker sandbox. Turn off inPlace.');
  }

  if (config['buildCommand'] !== undefined) {
    throw new Error('Test comparisons cannot replace a configured buildCommand.');
  }

  return { scopes: siblings.scopes, comparison: { base: tree, tests: siblings.tests } };
};

const auditFiles = (
  root: string,
  cwd: string,
  paths: readonly string[],
  isProduction: (path: string) => boolean,
) => {
  const relativePaths = paths.map((path) => relative(root, resolve(cwd, path)));
  const rejected = rejectedAuditPaths(relativePaths, isProduction);

  if (rejected.length > 0) {
    throw new Error(`Not production code in the config's mutate globs: ${rejected.join(', ')}`);
  }

  return auditScope(relativePaths, isProduction);
};

const wholeFileRanges = (scope: FileScope) =>
  scope.ranges === undefined
    ? true
    : scope.ranges.map(({ start, end }) => ({
        start: { line: start - 1, column: 0 },
        end: { line: end - 1, column: Number.MAX_SAFE_INTEGER },
      }));

export const instrumentScope = async (
  root: string,
  scope: FileScope,
  config: StrykerConfig,
): Promise<InstrumentedMutants> => {
  const instrumenter = new Instrumenter(noopLogger);
  const ignorers = enabledIgnorers(config.ignorers, mutationIgnorer);
  const content = readFileSync(join(root, scope.path), 'utf8');

  const result = await instrumenter.instrument(
    [{ name: scope.path, content, mutate: wholeFileRanges(scope) }],
    {
      plugins: config.mutator?.plugins ?? null,
      excludedMutations: config.mutator?.excludedMutations ?? [],
      ignorers,
    },
  );

  return result.mutants;
};

// Stryker reports a backslash in a file name as a path separator. Map each key back to the tracked
// path.
const withScopePaths = (report: StrykerReport, scopes: readonly FileScope[]): StrykerReport => {
  const scopePaths = new Map(scopes.map(({ path }) => [path.replaceAll('\\', '/'), path]));

  const files: StrykerReport['files'] = {};

  for (const [path, file] of Object.entries(report.files)) {
    files[scopePaths.get(path) ?? path] = file;
  }

  return { ...report, files };
};

const isSelectedLine = ({ ranges }: FileScope, line: number): boolean =>
  ranges === undefined || ranges.some(({ start, end }) => line >= start && line <= end);

// Stryker's incremental file holds the mutants of earlier runs and adds the ones the current
// mutate patterns exclude, so the report is cut back to the selected scopes.
const withScopeMutants = (report: StrykerReport, scopes: readonly FileScope[]): StrykerReport => {
  const files: StrykerReport['files'] = {};

  for (const scope of scopes) {
    const file = report.files[scope.path];

    if (file === undefined) {
      continue;
    }

    files[scope.path] = {
      ...file,
      mutants: file.mutants.filter(({ location }) => isSelectedLine(scope, location.start.line)),
    };
  }

  return { ...report, files };
};

const readSources = (root: string, report: StrykerReport) => {
  const sourceEntries = Object.keys(report.files).map((path): [string, string] => [
    path,
    readFileSync(join(root, path), 'utf8'),
  ]);

  return Object.fromEntries(sourceEntries);
};

const assertSupportedIgnorers = (command: Command, config: StrykerConfig) => {
  const preInstruments = command.maxMutants !== undefined || command.sameFolderTests;
  const problem = unsupportedIgnorerError(config.ignorers);

  if (preInstruments && problem !== undefined) {
    throw new Error(problem);
  }
};

const compareTests = (
  request: StrykerRun,
  stryker: StrykerReport,
  comparison: { base: string; tests: string[] },
) => {
  const isFalse = falseSurvivorTest(stryker);

  const hasSurvivors = Object.values(stryker.files).some((file) =>
    file.mutants.some((mutant) => isSurvivor(mutant) || isFalse(mutant)),
  );

  if (!hasSurvivors) {
    return { stryker };
  }

  const root = request.root;
  const baseTests = readBaseTests(root, comparison.base, comparison.tests);
  const previous = runStrykerReport({ ...request, comparison: baseTests });

  const { report, existing } = excludeExisting(stryker, withScopePaths(previous, request.scopes));

  for (const label of existing) {
    process.stderr.write(`Pre-existing survivor: ${label}\n`);
  }

  return { stryker: report, hadCurrentSurvivors: true };
};

export const mutate = async (
  command: Command,
  cwd: string,
): Promise<{ report: MutationOutcome; exitCode: number }> => {
  const root = git(cwd, 'rev-parse', '--show-toplevel').trim();

  const config = withSharedDefaults(
    readConfig(resolve(root, command.configPath ?? 'stryker.config.json')),
  );

  assertSupportedIgnorers(command, config);

  const isProduction = (path: string) =>
    isProductionFile(path, config.mutate, matchesGlob, root) &&
    !isIgnoredByPatterns(path, config.ignorePatterns ?? []);

  const { scopes, comparison } =
    command.mode === 'changed'
      ? changedFiles(root, command.base, isProduction, config)
      : { scopes: auditFiles(root, cwd, command.paths, isProduction), comparison: undefined };

  const mutantsOf = new Map<string, InstrumentedMutants>();

  const counts = await Promise.all(
    scopes.map(async (scope) => {
      const found = await instrumentScope(root, scope, config);

      mutantsOf.set(scope.path, found);

      return { path: scope.path, mutants: countedMutants(found) };
    }),
  );

  const { run, unmutated } = fitCap(counts, command.maxMutants);
  const runScopes = scopes.filter(({ path }) => run.includes(path));

  const request: StrykerRun = {
    root,
    ...(comparison
      ? { comparison: 'current', config: { ...config, incremental: false, inPlace: false } }
      : { config }),
    mode: command.mode,
    scopes: runScopes,
    sameFolderTests: command.sameFolderTests,
    mutantsOf,
  };

  const rawReport = runScopes.length === 0 ? undefined : runStrykerReport(request);

  const stryker =
    rawReport === undefined
      ? undefined
      : withScopeMutants(withScopePaths(rawReport, runScopes), runScopes);

  const sources = stryker === undefined ? {} : readSources(root, stryker);

  const reportedPaths = Object.entries(stryker?.files ?? {})
    .filter(([, { mutants }]) => mutants.length > 0)
    .map(([path]) => path);

  const unreported = unreportedFiles(
    counts.filter(({ path }) => run.includes(path)),
    reportedPaths,
  );

  const compared = comparison && stryker ? compareTests(request, stryker, comparison) : { stryker };

  return buildMutationReport({
    mode: command.mode,
    ...compared,
    sources,
    unmutated: [...unmutated, ...unreported].toSorted(),
  });
};
