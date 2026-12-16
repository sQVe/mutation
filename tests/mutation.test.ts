import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, onTestFinished } from 'vitest';

import type { MutationOutcome } from '../src/mutationReport.ts';
import { createTemporaryRepository } from './gitRepository.ts';

type Runner = 'vitest' | 'bun';

const root = fileURLToPath(new URL('../', import.meta.url));
const command = join(root, 'src/cli.ts');
const stryker = 'Stryker runs take a while.';
const strykerTimeout = 180_000;

const runnerConfig = {
  vitest: { testRunner: 'vitest', plugins: ['@stryker-mutator/vitest-runner'] },
  bun: { testRunner: 'bun', plugins: ['@hughescr/stryker-bun-runner'] },
};

const baseConfig = {
  coverageAnalysis: 'perTest',
  mutate: ['src/**/*.ts', '!src/**/*.test.ts'],
  checkers: [],
  concurrency: 1,
  fileLogLevel: 'off',
  tempDirName: '.stryker-tmp',
};

const sources = `export const add = (left: number, right: number) => left + right;

export const negate = (value: number) => -value;
`;

const testModule = (runner: Runner) => (runner === 'bun' ? 'bun:test' : 'vitest');

// The test next to the source pins only negate. The test in the other folder pins both.
const sameFolderTest = (runner: Runner) => `import { expect, it } from '${testModule(runner)}';

import { add, negate } from '${runner === 'vitest' ? '@math' : './math.ts'}';

it('adds', () => {
  add(1, 2);
});

it('negates', () => expect(negate(2)).toBe(-2));
`;

const otherFolderTest = (runner: Runner) => `import { expect, it } from '${testModule(runner)}';

import { add, negate } from '../math/math.ts';

it('adds exactly', () => expect(add(1, 2)).toBe(3));

it('negates exactly', () => expect(negate(2)).toBe(-2));
`;

const writeFiles = async (directory: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), content);
  }
};

const createProject = async (config: Record<string, unknown>, files: Record<string, string>) => {
  const repository = await createTemporaryRepository(onTestFinished);

  await symlink(join(root, 'node_modules'), join(repository, 'node_modules'));
  await writeFiles(repository, { 'stryker.config.json': JSON.stringify(config), ...files });

  return repository;
};

const git = (repository: string, ...args: string[]) =>
  spawnSync('git', args, { cwd: repository, encoding: 'utf8' });

const commitBase = (repository: string) => {
  git(repository, 'add', 'stryker.config.json');
  git(repository, 'commit', '--quiet', '-m', 'base');
};

const commitAll = (repository: string) => {
  git(repository, 'add', '.');
  git(repository, 'commit', '--quiet', '-m', 'base');
};

// The test process runs under Vitest, but the command starts without that marker, as in a shell.
const { VITEST: _marker, ...withoutVitestMarker } = process.env;

const runCommand = (repository: string, args: string[]) => {
  const result = spawnSync(process.execPath, [command, ...args], {
    cwd: repository,
    encoding: 'utf8',
    env: withoutVitestMarker,
  });

  // SAFETY: the command prints one MutationOutcome as JSON on stdout.
  const report = JSON.parse(result.stdout) as MutationOutcome;

  return { status: result.status, report, stderr: result.stderr };
};

const survivorLines = ({ survivors }: MutationOutcome) =>
  survivors.map(({ file, line, mutator, covered }) => `${file}:${line} ${mutator} ${covered}`);

// The same-folder test imports the source through this alias, so the run fails to load the test
// unless the generated config extends this one. The log line must not reach the report on stdout.
const vitestConfig = `import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

import { include } from './settings';

console.log('vitest config loaded');

export default defineConfig({
  resolve: { alias: { '@math': fileURLToPath(new URL('./src/math/math.ts', import.meta.url)) } },
  root: fileURLToPath(new URL('./src', import.meta.url)),
  test: { include, includeSource: ['checks/**/*.ts'] },
});
`;

// An in-source test in another folder that kills the add mutant. Same-folder mode must not run it.
const inSourceTest = `import { add } from '../math/math.ts';

if (import.meta.vitest) {
  const { expect, it } = import.meta.vitest;

  it('adds in source', () => expect(add(1, 2)).toBe(3));
}
`;

// An extensionless import only Vite's config loader resolves.
const settings = "export const include = ['**/*.test.ts'];\n";

const fixtureProject = (runner: Runner) =>
  createProject(
    {
      ...baseConfig,
      ...runnerConfig[runner],
      ...(runner === 'vitest' ? { mutate: ['src/math/**/*.ts', '!src/**/*.test.ts'] } : {}),
    },
    {
      ...(runner === 'vitest'
        ? {
            'vitest.config.ts': vitestConfig,
            'settings.ts': settings,
            'src/checks/inline.ts': inSourceTest,
          }
        : {}),
      'src/math/math.ts': sources,
      'src/math/math.test.ts': sameFolderTest(runner),
      'src/checks/math.test.ts': otherFolderTest(runner),
    },
  );

describe.each(['vitest', 'bun'] as const)('mutation changed with the %s runner', (runner) => {
  it(
    `runs the tests of the changed file's folder only with --same-folder-tests. ${stryker}`,
    async () => {
      const repository = await fixtureProject(runner);

      commitBase(repository);

      const { status, report } = runCommand(repository, ['--same-folder-tests', 'changed', 'HEAD']);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);
      expect(report.status).toBe('survivors');
      expect(report.totals).toMatchObject({ mutants: 2, killed: 1, survived: 1, noCoverage: 0 });
      expect(survivorLines(report)).toEqual(['src/math/math.ts:1 ArithmeticOperator true']);
      expect(report.unmutated).toEqual([]);
    },
    strykerTimeout,
  );

  it(
    `runs every test without --same-folder-tests. ${stryker}`,
    async () => {
      const repository = await fixtureProject(runner);

      commitBase(repository);

      const { status, report } = runCommand(repository, ['changed', 'HEAD']);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);
      expect(report.status).toBe('pass');
      expect(report.totals).toMatchObject({ mutants: 2, killed: 2, survived: 0, noCoverage: 0 });
      expect(report.survivors).toEqual([]);
      expect(report.unmutated).toEqual([]);
    },
    strykerTimeout,
  );
});

const importingTest = (name: string) => `import { expect, it } from 'vitest';

import { add, negate } from './${name}';

it('adds', () => {
  add(1, 2);
});

it('negates', () => expect(negate(2)).toBe(-2));
`;

// A backslash in an import path is not portable, so this test leaves the file uncovered.
const unrelatedTest = `import { expect, it } from 'vitest';

it('runs', () => expect(1).toBe(1));
`;

const trackedProject = (name: string, testSource = importingTest(name), extraConfig = {}) =>
  createProject(
    { ...baseConfig, ...runnerConfig.vitest, ...extraConfig },
    {
      'vitest.config.ts': vitestConfig,
      'settings.ts': settings,
      [`src/${name}`]: sources,
      'src/math.test.ts': testSource,
    },
  );

describe('mutation changed on a test-only diff', () => {
  const exact = `import { describe, expect, it } from 'vitest';
import { add } from './math.ts';
describe('math', () => it('adds numbers', () => expect(add(3, 1)).toBe(4)));
`;

  const loose = exact.replace('toBe(4)', 'toBeTypeOf("number")');
  const addition = 'export const add = (a: number, b: number) => a + b;\n';

  const projectWithTest = (test: string) =>
    createProject(
      { ...baseConfig, ...runnerConfig.vitest },
      { 'src/math.ts': addition, 'src/math.test.ts': test },
    );

  it(
    'detects a weakened grouped assertion',
    async () => {
      const repository = await projectWithTest(exact);

      commitAll(repository);
      await writeFile(join(repository, 'src/math.test.ts'), loose);

      const { status, report } = runCommand(repository, ['changed', 'HEAD']);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);
      expect(survivorLines(report)).toEqual(['src/math.ts:1 ArithmeticOperator true']);
    },
    strykerTimeout,
  );

  it(
    'passes a strengthened grouped assertion',
    async () => {
      const repository = await projectWithTest(loose);

      commitAll(repository);
      await writeFile(join(repository, 'src/math.test.ts'), exact);

      const { status, report } = runCommand(repository, ['changed', 'HEAD']);

      expect(status).toBe(0);
      expect(report.status).toBe('pass');
      expect(report.totals.killed).toBe(1);
      expect(report.survivors).toEqual([]);
    },
    strykerTimeout,
  );

  it(
    'reports lost coverage on deletion of the sole test',
    async () => {
      const repository = await projectWithTest(exact);

      commitAll(repository);
      await rm(join(repository, 'src/math.test.ts'));

      const { status, report } = runCommand(repository, ['changed', 'HEAD']);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);
      expect(survivorLines(report)).toEqual(['src/math.ts:1 ArithmeticOperator false']);
    },
    strykerTimeout,
  );

  it(
    'compares the first test with an uncovered base',
    async () => {
      const repository = await createProject(
        { ...baseConfig, ...runnerConfig.vitest },
        { 'src/math.ts': addition },
      );

      commitAll(repository);
      await writeFile(join(repository, 'src/math.test.ts'), loose);

      const { status, report, stderr } = runCommand(repository, ['changed', 'HEAD']);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);
      expect(report.survivors).toEqual([]);
      expect(stderr).toContain('Pre-existing survivor: src/math.ts:1');
    },
    strykerTimeout,
  );

  it(
    `compares Bun same-folder tests after a production rename. ${stryker}`,
    async () => {
      const repository = await createProject(
        { ...baseConfig, ...runnerConfig.bun },
        { 'src/math.ts': sources, 'src/math.test.ts': sameFolderTest('bun') },
      );

      commitAll(repository);
      git(repository, 'mv', 'src/math.ts', 'src/renamed.ts');

      const weaker = sameFolderTest('bun')
        .replace('./math.ts', './renamed.ts')
        .replace('toBe(-2)', 'toBeNumber()');

      await writeFile(join(repository, 'src/math.test.ts'), weaker);

      const { report, status, stderr } = runCommand(repository, [
        '--same-folder-tests',
        'changed',
        'HEAD',
      ]);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);
      expect(survivorLines(report)).toEqual(['src/renamed.ts:3 UnaryOperator true']);
      expect(stderr).toContain('Pre-existing survivor: src/renamed.ts:1:53 ArithmeticOperator');
    },
    strykerTimeout,
  );

  it(
    `reports only the new survivor after weakening an assertion. ${stryker}`,
    async () => {
      const repository = await trackedProject('math.ts');

      commitAll(repository);

      const weaker = importingTest('math.ts').replace('toBe(-2)', 'toBeTypeOf("number")');

      await writeFile(join(repository, 'src/math.test.ts'), weaker);
      commitAll(repository);

      const { status, report, stderr } = runCommand(repository, ['changed', 'HEAD~1']);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);
      expect(survivorLines(report)).toEqual(['src/math.ts:3 UnaryOperator true']);
      expect(report.status).toBe('survivors');
      expect(report.totals).toMatchObject({ mutants: 1, survived: 1 });
      expect(stderr).toContain('Pre-existing survivor: src/math.ts:1:53 ArithmeticOperator');
    },
    strykerTimeout,
  );

  it(
    `passes an equivalent assertion with a pre-existing survivor. ${stryker}`,
    async () => {
      const repository = await trackedProject('math.ts');

      commitAll(repository);

      const equivalent = importingTest('math.ts').replace('toBe(-2)', 'toEqual(-2)');

      await writeFile(join(repository, 'src/math.test.ts'), equivalent);

      const { status, report, stderr } = runCommand(repository, ['changed', 'HEAD']);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);
      expect(report.status).toBe('pass');
      expect(report.survivors).toEqual([]);
      expect(report.totals).toMatchObject({ mutants: 1, killed: 1 });
      expect(stderr).toContain('Pre-existing survivor: src/math.ts:1:53 ArithmeticOperator');
    },
    strykerTimeout,
  );
});

describe('mutation changed on one tracked file', () => {
  it(
    `reports the base failure and keeps the production survivor. ${stryker}`,
    async () => {
      const invalid = importingTest('math.ts').replace('toBe(-2)', 'toBe(0)');
      const corrected = importingTest('math.ts').replace('toBe(-2)', 'toBeTypeOf("number")');
      const repository = await trackedProject('math.ts', invalid);

      commitAll(repository);

      await writeFiles(repository, {
        'src/math.ts': sources.replace('left + right', 'right + left'),
        'src/math.test.ts': corrected,
      });

      const { status, report } = runCommand(repository, ['changed', 'HEAD']);

      expect(status).toBe(1);
      expect(report.error).toContain('Base comparison failed');
      expect(survivorLines(report)).toEqual(['src/math.ts:1 ArithmeticOperator true']);
    },
    strykerTimeout,
  );

  it(
    `keeps changed production lines and compares shifted survivors after a test edit. ${stryker}`,
    async () => {
      const repository = await trackedProject('math.ts');

      commitAll(repository);

      const inserted = 'export const double = (value: number) => value * 2;\n';
      const weaker = importingTest('math.ts').replace('toBe(-2)', 'toBeTypeOf("number")');

      await writeFiles(repository, {
        'src/math.ts': inserted + sources,
        'src/math.test.ts': weaker,
      });

      const { status, report, stderr } = runCommand(repository, ['changed', 'HEAD']);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);

      expect(survivorLines(report)).toEqual([
        'src/math.ts:1 ArithmeticOperator false',
        'src/math.ts:4 UnaryOperator true',
      ]);

      expect(stderr).toContain('Pre-existing survivor: src/math.ts:2:53 ArithmeticOperator');
    },
    strykerTimeout,
  );

  it(
    `reports the whole survivor record of a changed line. ${stryker}`,
    async () => {
      const repository = await trackedProject('math.ts');

      commitAll(repository);

      await writeFile(
        join(repository, 'src/math.ts'),
        sources.replace('left + right', 'right + left'),
      );

      const { status, report } = runCommand(repository, ['changed', 'HEAD']);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);

      expect(report.survivors).toEqual([
        {
          file: 'src/math.ts',
          line: 1,
          column: 53,
          endLine: 1,
          endColumn: 65,
          mutator: 'ArithmeticOperator',
          group: 'value',
          original: 'right + left',
          replacement: 'right - left',
          covered: true,
        },
      ]);
    },
    strykerTimeout,
  );

  it(
    `runs the mutants of a tracked file whose name holds a backslash. ${stryker}`,
    async () => {
      const repository = await trackedProject('back\\slash.ts', unrelatedTest, {
        vitest: { related: false },
      });

      commitAll(repository);

      await writeFile(
        join(repository, 'src/back\\slash.ts'),
        sources.replace('left + right', 'right + left'),
      );

      const { status, report } = runCommand(repository, ['changed', 'HEAD']);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);
      expect(report.totals).toMatchObject({ mutants: 2, killed: 0, survived: 2, noCoverage: 0 });
      expect(report.unmutated).toEqual([]);
    },
    strykerTimeout,
  );
});

describe('mutation with the incremental file of an earlier run', () => {
  const increment = 'export const increment = (input: number) => input + 1;\n';

  const weakIncrementTest = `import { expect, it } from 'vitest';

import { increment } from './value.ts';

it('returns a number', () => expect(typeof increment(1)).toBe('number'));
`;

  it(
    `reports only the mutants of the current diff. ${stryker}`,
    async () => {
      const repository = await createProject(
        { ...baseConfig, ...runnerConfig.vitest },
        {
          'src/a/value.ts': increment,
          'src/a/value.test.ts': weakIncrementTest,
          'src/b/value.ts': increment,
          'src/b/value.test.ts': weakIncrementTest,
        },
      );

      const changedIncrement = 'export const increment = (input: number) => input + 2;\n';

      commitAll(repository);

      await writeFile(join(repository, 'src/a/value.ts'), changedIncrement);
      await writeFile(join(repository, 'src/b/value.ts'), changedIncrement);

      const first = runCommand(repository, ['changed', 'HEAD']);

      expect(survivorLines(first.report)).toEqual([
        'src/a/value.ts:1 ArithmeticOperator true',
        'src/b/value.ts:1 ArithmeticOperator true',
      ]);

      expect(existsSync(join(repository, '.stryker/incremental.json'))).toBe(true);
      expect(existsSync(join(repository, '.tau'))).toBe(false);

      commitAll(repository);

      await writeFile(
        join(repository, 'src/b/value.ts'),
        'export const increment = (input: number) => input + 3;\n',
      );

      const second = runCommand(repository, ['changed', 'HEAD']);

      expect(second.report.error).toBeUndefined();
      expect(survivorLines(second.report)).toEqual(['src/b/value.ts:1 ArithmeticOperator true']);
    },
    strykerTimeout,
  );
});

// A weak test cannot kill the static arithmetic mutant of `1 + 2`. Without ignoreStatic, Stryker
// runs a static mutant against every test it plans, so a survivor must not read as a load failure.
const staticValue = 'export const value = 1 + 2;\n';

const weakTest = `import { expect, it } from 'vitest';

import { value } from './value.ts';

it('has a number', () => expect(typeof value).toBe('number'));
`;

const staticProject = () =>
  createProject(
    { ...baseConfig, ...runnerConfig.vitest, ignoreStatic: false },
    {
      'src/a/value.ts': staticValue,
      'src/a/value.test.ts': weakTest,
      'src/b/value.ts': staticValue,
      'src/b/value.test.ts': weakTest,
    },
  );

describe('mutation of static mutants without ignoreStatic', () => {
  it.each([
    {
      name: 'a same-folder run over two folders',
      args: ['--same-folder-tests', 'changed', 'HEAD'],
    },
    { name: 'a Vitest run with vitest.related on', args: ['changed', 'HEAD'] },
  ])(
    `reports the survivors of $name (${stryker})`,
    async ({ args }) => {
      const repository = await staticProject();

      commitBase(repository);

      const { status, report } = runCommand(repository, args);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);
      expect(report.status).toBe('survivors');
      expect(report.totals).toMatchObject({ mutants: 2, survived: 2, falseSurvived: 0 });
      expect(report.falseSurvivors).toEqual([]);

      expect(survivorLines(report)).toEqual([
        'src/a/value.ts:1 ArithmeticOperator true',
        'src/b/value.ts:1 ArithmeticOperator true',
      ]);
    },
    strykerTimeout,
  );
});

// A mutant that flips `enabled` makes the second test skip itself, so fewer tests complete than
// the run planned. That is no load failure, and the mutant survives.
const skippingProject = () =>
  createProject(
    { ...baseConfig, ...runnerConfig.vitest, ignoreStatic: false, vitest: { related: false } },
    {
      'src/feature.ts': 'export const enabled = true;\n',
      'src/feature.test.ts': `import { expect, it } from 'vitest';

import { enabled } from './feature.ts';

it('smoke', () => expect(1).toBe(1));
it.skipIf(!enabled)('enabled feature', () => expect(enabled).toBe(true));
`,
    },
  );

// The mutant makes the test file throw while Vitest loads it, so none of its tests run.
const loadFailureProject = () =>
  createProject(
    { ...baseConfig, ...runnerConfig.vitest, ignoreStatic: false, vitest: { related: false } },
    {
      'src/limit.ts': 'export const limit = 1 + 2;\n',
      'src/limit.test.ts': `import { expect, it } from 'vitest';

import { limit } from './limit.ts';

if (limit !== 3) {
  throw new Error('bad limit');
}

it('has a limit', () => expect(limit).toBe(3));
`,
    },
  );

describe('mutation of static mutants that complete fewer tests', () => {
  it.each([
    {
      name: 'a mutant that skips a test',
      project: skippingProject,
      line: 'src/feature.ts:1 BooleanLiteral',
    },
    {
      name: 'a mutant that breaks a test file load',
      project: loadFailureProject,
      line: 'src/limit.ts:1 ArithmeticOperator',
    },
  ])(
    `fails the status for $name (${stryker})`,
    async ({ project, line }) => {
      const repository = await project();

      commitBase(repository);

      const { status, report } = runCommand(repository, ['changed', 'HEAD']);

      expect(report.error).toBeUndefined();
      expect(status).toBe(0);
      expect(report.status).toBe('survivors');
      expect(report.survivors).toEqual([]);
      expect(report.totals).toMatchObject({ mutants: 1, survived: 0, falseSurvived: 1 });

      const lines = report.falseSurvivors.map(
        (entry) => `${entry.file}:${entry.line} ${entry.mutator}`,
      );

      expect(lines).toEqual([line]);
    },
    strykerTimeout,
  );
});

const uncovered = (line: number, column: number, endLine: number, endColumn: number) => ({
  file: 'src/solo/solo.ts',
  line,
  column,
  endLine,
  endColumn,
  covered: false,
});

describe('mutation of a folder with no test', () => {
  const soloSource = `export const half = (value: number) => value / 2;

export const fail = () => {
  throw new Error('boom');
};
`;

  it('reports every mutant as uncovered, not the ignored ones, and starts no Stryker run', async () => {
    const repository = await createProject(
      { ...baseConfig, ...runnerConfig.vitest },
      {
        'src/solo/solo.ts': soloSource,
        'src/checks/solo.test.ts': `import { expect, it } from 'vitest';

import { half } from '../solo/solo.ts';

it('halves', () => expect(half(4)).toBe(2));
`,
      },
    );

    const { status, report } = runCommand(repository, [
      '--same-folder-tests',
      'audit',
      'src/solo/solo.ts',
    ]);

    expect(report.error).toBeUndefined();
    expect(status).toBe(0);
    expect(report.status).toBe('survivors');
    expect(report.totals).toMatchObject({ mutants: 4, killed: 0, survived: 0, noCoverage: 4 });

    expect(report.survivors).toEqual([
      {
        ...uncovered(1, 21, 1, 49),
        mutator: 'ArrowFunction',
        group: 'value',
        original: '(value: number) => value / 2',
        replacement: '() => undefined',
      },
      {
        ...uncovered(1, 40, 1, 49),
        mutator: 'ArithmeticOperator',
        group: 'value',
        original: 'value / 2',
        replacement: 'value * 2',
      },
      {
        ...uncovered(3, 27, 5, 2),
        mutator: 'BlockStatement',
        group: 'controlFlow',
        original: "{ throw new Error('boom'); }",
        replacement: '{}',
      },
      {
        ...uncovered(4, 3, 4, 27),
        mutator: 'CallExpression',
        group: 'value',
        original: "throw new Error('boom');",
        replacement: ';',
      },
    ]);
  });
});

describe('mutation of a file the config ignores', () => {
  it('neither plans, counts, nor reports a changed file under an ignored folder', async () => {
    const repository = await createProject(
      { ...baseConfig, ...runnerConfig.vitest, ignorePatterns: ['generated'] },
      { 'src/generated/math.ts': sources },
    );

    commitBase(repository);

    const { status, report } = runCommand(repository, ['--same-folder-tests', 'changed', 'HEAD']);

    expect(report.error).toBeUndefined();
    expect(status).toBe(0);
    expect(report.status).toBe('nothing');
    expect(report.totals).toMatchObject({ mutants: 0, survived: 0, noCoverage: 0 });
    expect(report.survivors).toEqual([]);
    expect(report.unmutated).toEqual([]);
  });
});

describe('mutation with Vitest projects', () => {
  it.each(['projects', 'workspace'])(
    'refuses test.%s with --same-folder-tests',
    async (setting) => {
      const repository = await createProject(
        { ...baseConfig, ...runnerConfig.vitest },
        {
          'vitest.config.ts': `export default { test: process.env.VITEST ? { ${setting}: [] } : {} };\n`,
          'src/math/math.ts': sources,
          'src/math/math.test.ts': sameFolderTest('vitest'),
        },
      );

      const { status, report } = runCommand(repository, [
        '--same-folder-tests',
        'audit',
        'src/math/math.ts',
      ]);

      expect(status).toBe(1);
      expect(report.status).toBe('error');

      expect(report.error).toBe(
        `vitest.config.ts sets "test.${setting}". --same-folder-tests does not support it.`,
      );
    },
    strykerTimeout,
  );
});

describe('mutation with a refused config', () => {
  it.each([
    { name: 'no mutate list', config: { ...baseConfig, mutate: undefined } },
    { name: 'an empty mutate list', config: { ...baseConfig, mutate: [] } },
  ])('exits 1 with an error report for $name', async ({ config }) => {
    const repository = await createProject(config, { 'src/math/math.ts': sources });

    const { status, report } = runCommand(repository, ['audit', 'src/math/math.ts']);

    expect(status).toBe(1);
    expect(report.status).toBe('error');
    expect(report.error).toContain('stryker.config.json');
    expect(report.survivors).toEqual([]);
  });

  it('reports a usage refusal with its own text', async () => {
    const repository = await createProject(baseConfig, {});

    const { status, report } = runCommand(repository, ['fix']);

    expect(status).toBe(1);

    expect(report.error).toBe(
      'Unknown mode "fix". Usage: mutation [--same-folder-tests] [--max-mutants <n>] [--config <path>] changed <base> | audit <path>...',
    );
  });

  it.each([
    { name: 'a cap', args: ['audit', 'src/math/math.ts', '--max-mutants', '5'] },
    { name: 'the same-folder switch', args: ['--same-folder-tests', 'audit', 'src/math/math.ts'] },
  ])('exits 1 on a custom ignorer with $name, before any Stryker run', async ({ args }) => {
    const repository = await createProject(
      { ...baseConfig, ignorers: ['custom'] },
      { 'src/math/math.ts': sources, 'src/math/math.test.ts': sameFolderTest('vitest') },
    );

    const { status, report } = runCommand(repository, args);

    expect(status).toBe(1);
    expect(report.status).toBe('error');
    expect(report.error).toContain('"custom"');
    expect(report.survivors).toEqual([]);
  });

  it('exits 1 when --same-folder-tests meets a runner it cannot limit', async () => {
    const repository = await createProject(
      { ...baseConfig, testRunner: 'command' },
      { 'src/math/math.ts': sources, 'src/math/math.test.ts': sameFolderTest('vitest') },
    );

    const { status, report } = runCommand(repository, [
      '--same-folder-tests',
      'audit',
      'src/math/math.ts',
    ]);

    expect(status).toBe(1);
    expect(report.status).toBe('error');
    expect(report.error).toContain('"vitest" or "bun"');
  });
});

describe('mutation with an unsupported runner and a folder without tests', () => {
  it('exits 1 with the runner error and no survivors', async () => {
    const repository = await createProject(
      { ...baseConfig, testRunner: 'jest' },
      { 'src/solo/solo.ts': sources },
    );

    const { status, report } = runCommand(repository, [
      '--same-folder-tests',
      'audit',
      'src/solo/solo.ts',
    ]);

    expect(status).toBe(1);
    expect(report.status).toBe('error');

    expect(report.error).toBe(
      '--same-folder-tests needs "testRunner" to be "vitest" or "bun" in the config.',
    );

    expect(report.survivors).toEqual([]);
  });
});
