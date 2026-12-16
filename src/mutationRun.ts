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
import { dirname, join, relative, resolve } from 'node:path';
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
import { mergeStrykerReports, strykerReportSchema, withPlannedTests } from './mutationReport.ts';
import type { Mutant, MutationMode, StrykerReport } from './mutationReport.ts';
import { groupByFolder, mutatePatterns, unitTestFiles } from './mutationScope.ts';
import type { FileScope } from './mutationScope.ts';

export type InstrumentedMutants = readonly {
  mutatorName: string;
  replacement: string;
  status?: string;
  location: Mutant['location'];
}[];

export interface StrykerRun {
  root: string;
  config: StrykerConfig;
  mode: MutationMode | 'comparison';
  scopes: FileScope[];
  sameFolderTests: boolean;
  mutantsOf: Map<string, InstrumentedMutants>;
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

export const withTemporaryFolder = async <Result>(
  prefix: string,
  run: (directory: string) => Promise<Result>,
): Promise<Result> => {
  const directory = createTemporaryFolder(prefix);

  try {
    return await run(directory);
  } finally {
    removeTemporaryFolder(directory);
  }
};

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
export const untestedMutants = (found: InstrumentedMutants): Mutant[] =>
  found.map(({ mutatorName, replacement, location, status }) => ({
    mutatorName,
    replacement,
    status: status === 'Ignored' ? 'Ignored' : 'NoCoverage',
    location: {
      start: { line: location.start.line + 1, column: location.start.column + 1 },
      end: { line: location.end.line + 1, column: location.end.column + 1 },
    },
  }));

const uncoveredReport = ({ scopes, mutantsOf }: StrykerRun): StrykerReport => {
  const files: StrykerReport['files'] = {};

  for (const { path } of scopes) {
    const mutants = untestedMutants(mutantsOf.get(path) ?? []);

    files[path] = { mutants: mutants.filter(({ status }) => status !== 'Ignored') };
  }

  return { files };
};

// Stryker 10 joins suite names with spaces. Vitest 5 matches them with " > ", so the
// per-test pattern can skip every grouped assertion. Keep the covering files instead.
const comparisonPlugin = (
  runner: string,
  empty: string,
) => `import { writeFileSync } from 'node:fs';
import { strykerPlugins as original } from ${JSON.stringify(runner)};
export { strykerValidationSchema } from ${JSON.stringify(runner)};

export const strykerPlugins = original.map((plugin) => {
  const factory = (injector) => {
    const runner = plugin.factory(injector);
    const dryRun = runner.dryRun.bind(runner);
    const mutantRun = runner.mutantRun.bind(runner);

    runner.dryRun = async (options) => {
      const result = await dryRun(options);

      if (result.status === 'complete' && result.tests.length === 0) {
        writeFileSync(${JSON.stringify(empty)}, '');
      }

      return result;
    };

    runner.mutantRun = (options) => {
      if (!options.testFilter) {
        return mutantRun(options);
      }

      const files = options.testFilter.map((id) => id.split('#')[0] + '#');

      return mutantRun({ ...options, testFilter: [...new Set(files)] });
    };

    return runner;
  };

  factory.inject = plugin.factory.inject;
  return { ...plugin, factory };
});
`;

const comparisonConfig = (run: StrykerRun, configPath: string) => {
  const { config, root, mode } = run;

  if (mode !== 'comparison' || config.testRunner !== 'vitest') {
    return config;
  }

  const runner = '@stryker-mutator/vitest-runner';
  const modulePath = resolveFrom(join(root, 'package.json'), runner);

  if (modulePath === undefined) {
    return config;
  }

  const plugin = `${configPath}.mjs`;
  const url = pathToFileURL(modulePath).href;
  const plugins = (config.plugins ?? []).filter((name) => name !== runner);

  writeFileSync(plugin, comparisonPlugin(url, `${configPath}.empty`));
  plugins.push(plugin);

  return { ...config, plugins, allowEmpty: true };
};

const runStryker = (run: StrykerRun, directory: string, name: string) => {
  const { root, scopes } = run;
  const mode = run.mode === 'comparison' ? 'changed' : run.mode;
  const reportPath = join(directory, `${name}.mutation.json`);
  const configPath = join(directory, `${name}.stryker.config.json`);
  const config = comparisonConfig(run, configPath);
  const merged = mergedConfig(config, scopes.flatMap(mutatePatterns), reportPath, mode);

  writeFileSync(configPath, JSON.stringify(merged, undefined, 2));

  const stryker = spawnStrykerWithTemporaryFolder(root, configPath);

  if (stryker.status !== 0) {
    throw new Error(`Stryker exited with status ${stryker.status}. See its output on stderr.`);
  }

  if (existsSync(`${configPath}.empty`)) {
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

// Runs Stryker once per folder, with only the unit tests of that folder. A folder with no unit test
// gets no run: all its mutants have no coverage.
const runPerFolder = (run: StrykerRun, directory: string) => {
  assertFolderRunner(run.config);

  const reports: StrykerReport[] = [];

  for (const [folder, scopes] of groupByFolder(run.scopes)) {
    const testFiles = unitTestFiles(folder, readdirSync(join(run.root, folder)));
    const folderRun = { ...run, scopes };

    const report =
      testFiles.length === 0
        ? uncoveredReport(folderRun)
        : runFolder(folderRun, directory, reports.length, testFiles);

    reports.push(report);
  }

  return mergeStrykerReports(reports);
};

export const runStrykerReport = (run: StrykerRun): StrykerReport => {
  const directory = createTemporaryFolder('mutation-');

  try {
    if (run.sameFolderTests) {
      return runPerFolder(run, directory);
    }

    return runStryker(run, directory, '0');
  } finally {
    removeTemporaryFolder(directory);
  }
};
