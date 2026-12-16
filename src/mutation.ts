import { readFileSync } from 'node:fs';
import { join, matchesGlob, relative, resolve } from 'node:path';

import { Instrumenter } from '@stryker-mutator/instrumenter';
import { noopLogger } from '@stryker-mutator/util';
import { z } from 'zod';

import { baselineScopesForSurvivors, filterReportWithBaseline } from './baseline.ts';
import { git, withChangedFiles } from './changedFiles.ts';
import type { Selection } from './changedFiles.ts';
import type { Command } from './commandParser.ts';
import { errorMessageOf } from './errorMessage.ts';
import { configSchema, withSharedDefaults } from './mutationConfig.ts';
import type { StrykerConfig } from './mutationConfig.ts';
import { enabledIgnorers, unsupportedIgnorerError } from './mutationIgnorePolicy.ts';
import { mutationIgnorer } from './mutationIgnorer.ts';
import { buildMutationReport } from './mutationReport.ts';
import type { MutationOutcome, StrykerReport } from './mutationReport.ts';
import { runStrykerReport, untestedMutants } from './mutationRun.ts';
import type { InstrumentedMutants } from './mutationRun.ts';
import {
  auditScope,
  countedMutants,
  fitCap,
  isIgnoredByPatterns,
  isProductionFile,
  mutateConfigError,
  rejectedAuditPaths,
  unreportedFiles,
} from './mutationScope.ts';
import type { FileScope } from './mutationScope.ts';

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

const isSelectedSpan = ({ ranges }: FileScope, first: number, last: number) =>
  ranges === undefined || ranges.some(({ start, end }) => first >= start && last <= end);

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
      mutants: file.mutants.filter(({ location }) =>
        isSelectedSpan(scope, location.start.line, location.end.line),
      ),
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

const runScopesFor = async (
  root: string,
  config: StrykerConfig,
  command: Pick<Command, 'maxMutants' | 'sameFolderTests'> & {
    mode: Command['mode'] | 'comparison';
  },
  scopes: FileScope[],
) => {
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

  const rawReport =
    runScopes.length === 0
      ? undefined
      : runStrykerReport({
          root,
          config,
          mode: command.mode,
          scopes: runScopes,
          sameFolderTests: command.sameFolderTests,
          mutantsOf,
        });

  const stryker =
    rawReport === undefined
      ? undefined
      : withScopeMutants(withScopePaths(rawReport, runScopes), runScopes);

  const reportedPaths = Object.entries(stryker?.files ?? {})
    .filter(([, { mutants }]) => mutants.length > 0)
    .map(([path]) => path);

  const unreported = unreportedFiles(
    counts.filter(({ path }) => run.includes(path)),
    reportedPaths,
  );

  const ignored: StrykerReport['files'] = {};

  for (const [path, found] of mutantsOf) {
    if (found.length > 0 && found.every(({ status }) => status === 'Ignored')) {
      ignored[path] = { mutants: untestedMutants(found) };
    }
  }

  return { stryker, ignored, unmutated: [...unmutated, ...unreported].toSorted() };
};

const prioritizeProduction = async (
  selection: Selection,
  cap: number | undefined,
  count: (scope: FileScope) => Promise<number>,
) => {
  const { scopes, comparison } = selection;

  if (cap === undefined || comparison === undefined || comparison.production.length === 0) {
    return { scopes, skipped: [] };
  }

  const selected = new Map<string, FileScope>();
  const costs = new Map<string, number>();
  let remaining = cap;

  const costOf = async (scope: FileScope) => ({ scope, cost: await count(scope) });
  const production = await Promise.all(comparison.production.map(costOf));
  const expanded = await Promise.all(scopes.map(costOf));

  for (const { scope, cost } of production) {
    if (cost <= remaining) {
      selected.set(scope.path, scope);
      costs.set(scope.path, cost);
      remaining -= cost;
    }
  }

  const skipped: string[] = [];

  for (const { scope, cost } of expanded) {
    const extra = cost - (costs.get(scope.path) ?? 0);

    if (extra <= remaining) {
      selected.set(scope.path, scope);
      remaining -= extra;
    } else {
      skipped.push(scope.path);
    }
  }

  return { scopes: scopes.flatMap(({ path }) => selected.get(path) ?? []), skipped };
};

const compareWithBase = async (
  current: StrykerReport,
  comparison: NonNullable<Selection['comparison']>,
  command: Command,
  settings: StrykerConfig,
) => {
  try {
    const scopes = baselineScopesForSurvivors(current, comparison.context);

    const baseline = await runScopesFor(
      comparison.root,
      settings,
      { mode: 'comparison', sameFolderTests: command.sameFolderTests },
      scopes,
    );

    if (baseline.unmutated.length > 0) {
      throw new Error(`Could not compare base mutants in ${baseline.unmutated.join(', ')}`);
    }

    const files = { ...baseline.ignored, ...baseline.stryker?.files };
    const result = filterReportWithBaseline(current, { files }, comparison.context);

    for (const survivor of result.preExisting) {
      process.stderr.write(`Pre-existing survivor: ${survivor}\n`);
    }

    return { stryker: result.report };
  } catch (error) {
    const stryker = withScopeMutants(current, comparison.production);

    return { stryker, error: `Base comparison failed: ${errorMessageOf(error)}` };
  }
};

const runSelection = async (
  root: string,
  config: StrykerConfig,
  command: Command,
  selection: Selection,
) => {
  const { comparison } = selection;
  const settings = comparison === undefined ? config : { ...config, incremental: false };

  const budget = await prioritizeProduction(selection, command.maxMutants, async (scope) => {
    const mutants = await instrumentScope(root, scope, settings);

    return countedMutants(mutants);
  });

  const mode = comparison === undefined ? command.mode : 'comparison';
  const current = await runScopesFor(root, settings, { ...command, mode }, budget.scopes);

  const result =
    comparison !== undefined && current.stryker !== undefined
      ? await compareWithBase(current.stryker, comparison, command, settings)
      : { stryker: current.stryker };

  const sources = result.stryker === undefined ? {} : readSources(root, result.stryker);
  const unmutated = [...new Set([...current.unmutated, ...budget.skipped])].toSorted();

  return buildMutationReport({
    mode: command.mode,
    ...result,
    sources,
    unmutated,
    ...(selection.setupError === undefined ? {} : { error: selection.setupError }),
  });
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

  const isIgnored = (path: string) => isIgnoredByPatterns(path, config.ignorePatterns ?? []);

  const isProduction = (path: string) =>
    isProductionFile(path, config.mutate, matchesGlob, root) && !isIgnored(path);

  const run = (selection: Selection) =>
    runSelection(selection.root ?? root, config, command, selection);

  if (command.mode === 'changed') {
    const vitestConfig = config.vitest?.['configFile'];

    return withChangedFiles(
      {
        root,
        base: command.base,
        sameFolderTests: command.sameFolderTests,
        isProduction,
        isIgnored,
        ...(typeof vitestConfig === 'string'
          ? { vitestConfig: relative(root, resolve(root, vitestConfig)) }
          : {}),
      },
      run,
    );
  }

  return run({ scopes: auditFiles(root, cwd, command.paths, isProduction) });
};
