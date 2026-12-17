import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { z } from 'zod';

import { errorMessageOf } from './errorMessage.ts';
import {
  assertFolderRunner,
  configWithTestFiles,
  mergedConfig,
  vitestFolderConfigSource,
} from './mutationConfig.ts';
import type { StrykerConfig } from './mutationConfig.ts';
import { emptySuiteMarker, emptySuiteReporterName } from './mutationIgnorer.ts';
import { mergeStrykerReports, strykerReportSchema, withPlannedTests } from './mutationReport.ts';
import type { Mutant, MutationMode, StrykerReport } from './mutationReport.ts';
import { groupByFolder, mutatePatterns, unitTestFiles } from './mutationScope.ts';
import type { FileScope } from './mutationScope.ts';

export type BaseTests = Map<string, string | null>;

export type InstrumentedMutants = readonly {
  mutatorName: string;
  replacement: string;
  status?: string;
  location: Mutant['location'];
}[];

export interface StrykerRun {
  root: string;
  config: StrykerConfig;
  mode: MutationMode;
  scopes: FileScope[];
  sameFolderTests: boolean;
  mutantsOf: Map<string, InstrumentedMutants>;
  comparison?: { kind: 'current'; tests: string[] } | { kind: 'base'; tests: BaseTests };
}

// Stryker runs from the project, so its bin resolves from there.
const strykerBin = (root: string) => {
  const require = createRequire(join(root, 'package.json'));

  return join(dirname(require.resolve('@stryker-mutator/core/package.json')), 'bin/stryker.js');
};

const vitestConfigNames = ['vitest.config', 'vite.config'].flatMap((name) =>
  ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map((extension) => `${name}.${extension}`),
);

// The project's own Vitest config, which Vitest would find itself without a `configFile`.
export const projectVitestConfig = (root: string, config: StrykerConfig): string | undefined => {
  const configured = config.vitest?.['configFile'];

  if (typeof configured === 'string') {
    return resolve(root, configured);
  }

  const found = vitestConfigNames.find((name) => existsSync(join(root, name)));

  return found === undefined ? undefined : join(root, found);
};

const resolveFrom = (from: string, specifier: string): string | undefined => {
  try {
    return createRequire(from).resolve(specifier);
  } catch {
    return undefined;
  }
};

// The generated config sits outside the project, so it imports the Vite that the project's Vitest
// uses. With pnpm, that Vite is often reachable only from Vitest's own folder.
export const viteUrlOf = (root: string): string => {
  const project = join(root, 'package.json');
  const vitest = resolveFrom(project, 'vitest/package.json');
  const besideVitest = vitest === undefined ? undefined : resolveFrom(vitest, 'vite');
  const vite = besideVitest ?? resolveFrom(project, 'vite');

  if (vite === undefined) {
    throw new Error(
      '--same-folder-tests with the Vitest runner needs "vite" to resolve from the project root or from "vitest".',
    );
  }

  return pathToFileURL(vite).href;
};

const parseReport = (reportPath: string): StrykerReport => {
  const parsed = strykerReportSchema.safeParse(JSON.parse(readFileSync(reportPath, 'utf8')));

  if (!parsed.success) {
    throw new Error(`Stryker wrote an unusable report: ${z.prettifyError(parsed.error)}`);
  }

  return withPlannedTests(parsed.data);
};

const ownerCanReadWriteAndOpen = 0o700;

// A test may take away its own permissions inside a folder. Gives them back so that removal can
// read and empty every folder. Does not follow symbolic links out of the folder.
const restoreFolderPermissions = (folder: string): void => {
  chmodSync(folder, ownerCanReadWriteAndOpen);

  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      restoreFolderPermissions(join(folder, entry.name));
    }
  }
};

// A test may also remove the temporary folder, or replace it with a link. A link is removed
// without following it.
const removeFolderTree = (folder: string): void => {
  const status = lstatSync(folder, { throwIfNoEntry: false });

  if (status === undefined) {
    return;
  }

  if (status.isDirectory()) {
    restoreFolderPermissions(folder);
  }

  rmSync(folder, { recursive: true });
};

// A failed removal must not replace the Stryker report or its error, so it is only reported.
const removeTemporaryFolder = (folder: string): void => {
  try {
    removeFolderTree(folder);
  } catch (error) {
    process.stderr.write(
      `Could not remove the temporary folder ${folder}: ${errorMessageOf(error)}\n`,
    );
  }
};

// Workers resolve a relative path from their own sandbox, so the folder path is absolute.
const createTemporaryFolder = (prefix: string): string => mkdtempSync(resolve(tmpdir(), prefix));

// When Stryker kills a test worker, the test's own cleanup does not run. The workers inherit this
// temporary folder, and the run removes it afterwards. Node reads TMPDIR on POSIX and TEMP or TMP
// on Windows.
const spawnStrykerWithTemporaryFolder = (root: string, configPath: string) => {
  const temporaryFolder = createTemporaryFolder('mutation-tests-');

  const temporaryVariables = {
    TMPDIR: temporaryFolder,
    TMP: temporaryFolder,
    TEMP: temporaryFolder,
  };

  // oxlint-disable-next-line node/no-process-env -- Stryker needs the rest of the environment as is.
  const environment = { ...process.env, ...temporaryVariables };

  try {
    return spawnSync(process.execPath, [strykerBin(root), 'run', configPath], {
      cwd: root,
      env: environment,
      stdio: ['ignore', 2, 2],
    });
  } finally {
    removeTemporaryFolder(temporaryFolder);
  }
};

// The instrumenter counts lines and columns from 0, the report from 1.
const noCoverageMutants = (found: InstrumentedMutants): Mutant[] =>
  found
    .filter(({ status }) => status !== 'Ignored')
    .map(({ mutatorName, replacement, location }) => ({
      mutatorName,
      replacement,
      status: 'NoCoverage',
      location: {
        start: { line: location.start.line + 1, column: location.start.column + 1 },
        end: { line: location.end.line + 1, column: location.end.column + 1 },
      },
    }));

const uncoveredReport = (run: StrykerRun): StrykerReport => {
  const files: StrykerReport['files'] = {};

  for (const { path } of run.scopes) {
    files[path] = {
      mutants: noCoverageMutants(run.mutantsOf.get(path) ?? []),
      ...(run.comparison === undefined ? {} : { emptySuite: true }),
    };
  }

  return { files };
};

const runStryker = (run: StrykerRun, directory: string, name: string) => {
  const { root, config, scopes, mode } = run;
  const reportPath = join(directory, `${name}.mutation.json`);
  const configPath = join(directory, `${name}.stryker.config.json`);
  const merged = mergedConfig(config, scopes.flatMap(mutatePatterns), reportPath, mode);

  if (run.comparison !== undefined) {
    merged['allowEmpty'] = true;
    merged.reporters.push(emptySuiteReporterName);
  }

  writeFileSync(configPath, JSON.stringify(merged, undefined, 2));

  const stryker = spawnStrykerWithTemporaryFolder(root, configPath);

  if (stryker.status !== 0) {
    throw new Error(`Stryker exited with status ${stryker.status}. See its output on stderr.`);
  }

  if (run.comparison !== undefined && existsSync(emptySuiteMarker(reportPath))) {
    return uncoveredReport(run);
  }

  return parseReport(reportPath);
};

const refusedSetting = (markerPath: string): string | undefined =>
  existsSync(markerPath) ? readFileSync(markerPath, 'utf8') : undefined;

const runFolder = (run: StrykerRun, directory: string, index: number, testFiles: string[]) => {
  const { root, config } = run;
  const vitestConfigFile = join(directory, `${index}.vitest.config.mjs`);
  const markerPath = join(directory, `${index}.projects-marker`);
  const withTests = configWithTestFiles(config, testFiles, vitestConfigFile);

  if (config.testRunner === 'vitest') {
    const base = projectVitestConfig(root, config);

    const baseConfig =
      base === undefined
        ? undefined
        : { viteUrl: viteUrlOf(root), path: relative(root, base), markerPath };

    const source = vitestFolderConfigSource(baseConfig, testFiles);

    writeFileSync(vitestConfigFile, source);
  }

  try {
    return runStryker({ ...run, config: withTests }, directory, String(index));
  } catch (error) {
    const refused = refusedSetting(markerPath);
    const base = projectVitestConfig(root, config);

    if (refused === undefined || base === undefined) {
      throw error;
    }

    throw new Error(
      `${relative(root, base)} sets "test.${refused}". --same-folder-tests does not support it.`,
      { cause: error },
    );
  }
};

const testsForFolder = (run: StrykerRun, folder: string) => {
  const entries = new Set(readdirSync(join(run.root, folder)));
  const baseTests = run.comparison?.kind === 'base' ? run.comparison.tests : undefined;

  for (const [path, content] of baseTests ?? []) {
    if (posix.dirname(path) !== folder) {
      continue;
    }

    const name = posix.basename(path);

    if (content === null) {
      entries.delete(name);
    } else {
      entries.add(name);
    }
  }

  return unitTestFiles(folder, [...entries]);
};

// Runs Stryker once per folder, with only the unit tests of that folder. A folder with no unit test
// gets no run: all its mutants have no coverage.
const runPerFolder = (run: StrykerRun, directory: string) => {
  assertFolderRunner(run.config);

  const reports: StrykerReport[] = [];

  for (const [folder, folderScopes] of groupByFolder(run.scopes)) {
    const testFiles = testsForFolder(run, folder);

    if (testFiles.length > 0) {
      reports.push(
        runFolder({ ...run, scopes: folderScopes }, directory, reports.length, testFiles),
      );

      continue;
    }

    reports.push(uncoveredReport({ ...run, scopes: folderScopes }));
  }

  return mergeStrykerReports(reports);
};

const comparisonConfig = (config: StrykerConfig) => {
  if (config['files'] !== undefined) {
    throw new Error(
      'Test comparisons need consistent exclusions. Replace files with ignorePatterns.',
    );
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

  return { ...config, incremental: false, inPlace: false };
};

// Bun fails before reporting zero tests if it finds no test file. An empty module
// lets discovery count the remaining tests when a file disappears on either side.
const emptyModuleFolders = ({ config, comparison, root, sameFolderTests }: StrykerRun) => {
  if (!comparison || config.testRunner !== 'bun' || sameFolderTests) {
    return [];
  }

  const missing =
    comparison.kind === 'current'
      ? comparison.tests.filter(
          (file) => lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile() !== true,
        )
      : [...comparison.tests.keys()].filter((file) => comparison.tests.get(file) === null);

  return [...new Set(missing.map((file) => posix.dirname(file)))];
};

// Stryker calls buildCommand after copying the files and before linking dependencies.
const withComparison = (run: StrykerRun, directory: string) => {
  if (!run.comparison) {
    return run;
  }

  const config = comparisonConfig(run.config);
  const folders = emptyModuleFolders(run);

  if (run.comparison.kind === 'current' && folders.length === 0) {
    return { ...run, config };
  }

  const script = join(directory, 'base.cjs');
  const entries = run.comparison.kind === 'base' ? [...run.comparison.tests] : [];
  const data = JSON.stringify(entries);

  writeFileSync(
    script,
    `const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
if (process.cwd() === ${JSON.stringify(run.root)} || !path.basename(process.cwd()).startsWith('sandbox-')) {
  throw new Error('Expected a disposable Stryker sandbox');
}
for (const folder of ${JSON.stringify(folders)}) {
  const name = randomUUID() + '.test.ts';
  fs.writeFileSync(path.join(folder, name), 'export {};', {flag: 'wx'});
}
for (const [file, contents] of ${data}) {
  if (contents === null) {
    fs.rmSync(file, {force: true});
  } else {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    if (fs.lstatSync(file, {throwIfNoEntry: false})?.isDirectory()) {
      fs.renameSync(file, file + '.' + randomUUID());
    }
    fs.writeFileSync(file, contents);
  }
}`,
  );

  const escaped = script.replaceAll(' ', '\\ ');
  const buildCommand = `node ${escaped}`;

  return { ...run, config: { ...config, buildCommand } };
};

export const runStrykerReport = (request: StrykerRun): StrykerReport => {
  const directory = createTemporaryFolder('mutation-');

  try {
    const run = withComparison(request, directory);

    if (run.sameFolderTests) {
      return runPerFolder(run, directory);
    }

    return runStryker(run, directory, '0');
  } finally {
    removeTemporaryFolder(directory);
  }
};
