import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { commitAll, createStrykerProject, mutantAt, reportOf } from '../tests/strykerProject.ts';
import type { StrykerResponse } from '../tests/strykerProject.ts';
import type { Command } from './commandParser.ts';
import { instrumentScope, mutate } from './mutation.ts';

type ChangedCommand = Extract<Command, { mode: 'changed' }>;
type AuditCommand = Extract<Command, { mode: 'audit' }>;

const projectWith = async (path: string, content: string) => {
  const directory = await mkdtemp(join(tmpdir(), 'mutation-instrument-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  await writeFile(join(directory, path), content);

  return directory;
};

describe('instrumentScope', () => {
  it('parses with the Babel plugins the config sets', async () => {
    const root = await projectWith(
      'flow.js',
      'export const next = (value: number) => value + 1;\n',
    );

    const mutants = await instrumentScope(
      root,
      { path: 'flow.js' },
      { mutate: ['flow.js'], mutator: { plugins: ['flow'] } },
    );

    expect(mutants.map(({ mutatorName }) => mutatorName)).toContain('ArithmeticOperator');
  });
});

const math = `export const add = (left: number, right: number) => left + right;

export const negate = (value: number) => -value;
`;

const label = "export const label = (count: number) => (count > 1 ? 'items' : 'item');\n";

const strykerConfig = {
  testRunner: 'bun',
  mutate: ['src/**/*.ts', '!src/**/*.test.ts'],
  ignorePatterns: ['src/generated'],
};

const withConfig = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ ...strykerConfig, ...overrides });

const strykerProjectWith = (
  files: Record<string, string> = {},
  responses: StrykerResponse[] = [{ report: reportOf({ 'src/math.ts': [mutantAt(3)] }) }],
  config: Record<string, unknown> = {},
) =>
  createStrykerProject(
    onTestFinished,
    {
      'stryker.config.json': withConfig(config),
      'src/math.ts': math,
      'src/math.test.ts': '',
      ...files,
    },
    responses,
  );

const changed = (overrides: Partial<ChangedCommand> = {}): ChangedCommand => ({
  mode: 'changed',
  base: 'HEAD',
  sameFolderTests: false,
  ...overrides,
});

const audit = (paths: string[], overrides: Partial<AuditCommand> = {}): AuditCommand => ({
  mode: 'audit',
  paths,
  sameFolderTests: false,
  ...overrides,
});

const editMath = (root: string) =>
  writeFile(
    join(root, 'src/math.ts'),
    `${math}// edit\n\nexport const twice = (value: number) => value * 2;\n`,
  );

describe('mutate in changed mode', () => {
  it('rejects a baseline that ran fewer tests for a static survivor', async () => {
    const current = reportOf({ 'src/math.ts': [mutantAt(3)] });
    const incomplete = { ...mutantAt(3), static: true, testsCompleted: 0 };

    const previous = {
      ...reportOf({ 'src/math.ts': [incomplete] }),
      config: { testRunner: 'vitest' },
      testFiles: { 'src/math.test.ts': { tests: [{ id: '1', name: 'negates' }] } },
    };

    const project = await strykerProjectWith({}, [{ report: current }, { report: previous }]);

    await project.write({ 'src/math.test.ts': 'changed' });

    await expect(mutate(changed(), project.root)).rejects.toThrow('Inconclusive base result');
    expect(await project.calls()).toHaveLength(2);
  });

  it('excludes a static collection failure that already happened at the base', async () => {
    const failure = {
      ...mutantAt(3, 'RuntimeError'),
      static: true,
      statusReason: 'An error occurred outside of a test run: /src/math.test.ts: failed',
    };

    const report = {
      ...reportOf({ 'src/math.ts': [failure] }),
      config: { testRunner: 'vitest' },
      testFiles: { 'src/math.test.ts': { tests: [] } },
    };

    const project = await strykerProjectWith({}, [{ report }]);

    await project.write({ 'src/math.test.ts': 'changed' });
    const result = await mutate(changed(), project.root);

    expect(result.report.falseSurvivors).toEqual([]);
    expect(result.report.status).toBe('nothing');
    expect(await project.calls()).toHaveLength(2);
  });

  it('does not call the whole run invalid after removing an old survivor', async () => {
    const report = reportOf({ 'src/math.ts': [mutantAt(1, 'CompileError'), mutantAt(3)] });
    const project = await strykerProjectWith({}, [{ report }]);

    await project.write({ 'src/math.test.ts': 'changed' });
    const result = await mutate(changed(), project.root);

    expect(result.exitCode).toBe(0);
    expect(result.report.totals).toMatchObject({ mutants: 1, invalid: 1 });
    expect(result.report.survivors).toEqual([]);
  });

  it('refuses to pass when neither revision discovers any tests', async () => {
    const project = await strykerProjectWith({}, [{ emptySuite: true }]);

    await project.write({ 'src/math.test.ts': 'changed' });

    await expect(mutate(changed(), project.root)).rejects.toThrow('No tests discovered');
    expect(await project.calls()).toHaveLength(2);
  });

  it('preserves empty discovery when merging folder reports', async () => {
    const project = await strykerProjectWith({}, [{ emptySuite: true }]);

    await project.write({ 'src/math.test.ts': 'changed' });
    const command = changed({ sameFolderTests: true });

    await expect(mutate(command, project.root)).rejects.toThrow('No tests discovered');
    expect(await project.calls()).toHaveLength(2);
  });

  it('rejects legacy files selection before running either suite', async () => {
    const project = await strykerProjectWith({}, undefined, { files: ['src/math.ts'] });

    await project.write({ 'src/math.test.ts': 'changed' });

    await expect(mutate(changed(), project.root)).rejects.toThrow('ignorePatterns');
    expect(await project.calls()).toEqual([]);
  });

  it('refuses preselected test files before either comparison run', async () => {
    const project = await strykerProjectWith({}, undefined, { testFiles: ['src/*.test.ts'] });

    await project.write({ 'src/math.test.ts': 'changed' });

    await expect(mutate(changed(), project.root)).rejects.toThrow('testFiles');
    expect(await project.calls()).toEqual([]);
  });

  it('refuses in-place comparisons without touching the test', async () => {
    const project = await strykerProjectWith({}, undefined, { inPlace: true });
    const path = 'src/math.test.ts';

    await project.write({ [path]: 'changed' });

    await expect(mutate(changed(), project.root)).rejects.toThrow('inPlace');
    expect(await project.calls()).toEqual([]);
    expect(await readFile(join(project.root, path), 'utf8')).toBe('changed');
  });

  it('preserves a configured build command by refusing test comparisons', async () => {
    const project = await strykerProjectWith({}, undefined, { buildCommand: 'tsc' });

    await project.write({ 'src/math.test.ts': 'changed' });

    await expect(mutate(changed(), project.root)).rejects.toThrow('buildCommand');
    expect(await project.calls()).toEqual([]);
  });

  it('charges the cap once and avoids incremental reuse on both sides', async () => {
    const path = 'src/math.ts';

    const project = await strykerProjectWith({}, [
      { report: reportOf({ [path]: [mutantAt(3)] }) },
      { report: reportOf({ [path]: [mutantAt(3, 'Killed')] }) },
    ]);

    await project.write({ 'src/math.test.ts': 'changed', 'src/math.test.tsx': 'new' });
    const capped = await mutate(changed({ maxMutants: 1 }), project.root);

    expect(capped.exitCode).toBe(1);
    expect(capped.report.unmutated).toEqual([path]);
    expect(await project.calls()).toEqual([]);

    const result = await mutate(changed({ maxMutants: 4 }), project.root);
    const calls = await project.calls();

    expect(result.report.status).toBe('survivors');
    expect(calls.map(({ config }) => config.mutate)).toEqual([[path], [path]]);
    expect(calls.map(({ config }) => config['incremental'])).toEqual([false, false]);
    expect(calls.map(({ config }) => config['inPlace'])).toEqual([false, false]);
    expect(calls[0]?.config['buildCommand']).toBeUndefined();

    expect(calls[1]?.config['buildCommand']).toMatch(
      /^node .+testOverlay\.(?:ts|js) .+base\.json$/,
    );
  });

  it('keeps production lines scoped when a test changes too', async () => {
    const project = await strykerProjectWith();

    await editMath(project.root);
    await project.write({ 'src/math.test.ts': 'changed' });

    await mutate(changed(), project.root);

    const calls = await project.calls();

    expect(calls.map(({ config }) => config.mutate)).toEqual([['src/math.ts:4-6']]);
    expect(calls[0]?.config['incremental']).toBe(true);
  });

  it('skips comparison if the production edit only removes lines', async () => {
    const project = await strykerProjectWith();

    await project.write({
      'src/math.ts': math.split('\n')[0] + '\n',
      'src/math.test.ts': 'changed',
    });

    const { report } = await mutate(changed(), project.root);

    expect(report.status).toBe('nothing');
    expect(await project.calls()).toEqual([]);
  });

  it('does not request a baseline when the current tests kill every mutant', async () => {
    const report = reportOf({ 'src/math.ts': [mutantAt(3, 'Killed')] });
    const project = await strykerProjectWith({}, [{ report }, { status: 1 }]);

    await project.write({ 'src/math.test.ts': 'changed' });
    const result = await mutate(changed(), project.root);

    expect(result.report.status).toBe('pass');
    expect(await project.calls()).toHaveLength(1);
  });

  it('checks a shared survivor even when the other file and mutant were killed', async () => {
    const killed = mutantAt(1, 'Killed');
    const report = reportOf({ 'src/math.ts': [killed, mutantAt(3)], 'src/label.ts': [killed] });
    const project = await strykerProjectWith({ 'src/label.ts': label }, [{ report }]);
    const errors = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    onTestFinished(() => {
      errors.mockRestore();
    });

    await project.write({ 'src/math.test.ts': 'changed', 'src/label.test.ts': 'new' });
    const result = await mutate(changed(), project.root);

    expect(result.report.status).toBe('pass');
    expect(result.report.totals).toMatchObject({ killed: 2, mutants: 2 });

    expect(errors).toHaveBeenCalledWith(
      'Pre-existing survivor: src/math.ts:3:1 ArithmeticOperator "-"\n',
    );
  });

  it('compares against a commit selected by its message', async () => {
    const path = 'src/math.ts';

    const project = await strykerProjectWith({}, [
      { report: reportOf({ [path]: [mutantAt(3)] }) },
      { report: reportOf({ [path]: [mutantAt(3, 'Killed')] }) },
    ]);

    await project.write({ 'src/math.test.ts': 'weaker' });
    const result = await mutate(changed({ base: ':/base' }), project.root);

    expect(result.report.status).toBe('survivors');
    expect(result.report.survivors).toHaveLength(1);
  });

  it('keeps the original base tree if the ref disappears while instrumenting', async () => {
    const project = await strykerProjectWith();
    const cwd = project.root;

    await project.write({ 'src/math.test.ts': 'changed' });
    execFileSync('git', ['branch', 'moving'], { cwd });
    const result = mutate(changed({ base: 'moving' }), cwd);
    execFileSync('git', ['branch', '-d', 'moving'], { cwd });

    await expect(result).resolves.toMatchObject({ exitCode: 0, report: { status: 'nothing' } });
    expect(await project.calls()).toHaveLength(2);
  });

  it('leaves explicit revision ranges on the production path', async () => {
    const project = await strykerProjectWith();

    await project.write({ 'src/math.test.ts': 'changed' });
    await commitAll(project.root);

    for (const base of ['HEAD^-', 'HEAD^-1', 'HEAD^@', 'HEAD^!', 'HEAD~1..HEAD', 'HEAD~1...HEAD']) {
      const result = await mutate(changed({ base }), project.root);
      expect(result.report.status).toBe('nothing');
    }

    expect(await project.calls()).toEqual([]);
  });

  it('skips ignored sibling tests before checking comparison settings', async () => {
    const project = await strykerProjectWith({}, undefined, {
      ignorePatterns: ['src/math.test.ts'],
      inPlace: true,
    });

    await project.write({ 'src/math.test.ts': 'changed' });
    const result = await mutate(changed(), project.root);

    expect(result.report.status).toBe('nothing');
    expect(await project.calls()).toEqual([]);
  });

  it('refuses explicit Bun test files before starting comparisons', async () => {
    const project = await strykerProjectWith({}, undefined, {
      bun: { testFiles: ['src/math.test.ts'] },
    });

    await project.write({ 'src/math.test.ts': 'changed' });

    await expect(mutate(changed(), project.root)).rejects.toThrow('testFiles');
    expect(await project.calls()).toEqual([]);
  });

  it('runs no Stryker and reports nothing when nothing changed', async () => {
    const project = await strykerProjectWith();

    const { report, exitCode } = await mutate(changed(), project.root);

    expect(await project.calls()).toEqual([]);
    expect(report).toMatchObject({ mode: 'changed', status: 'nothing', survivors: [] });
    expect(exitCode).toBe(0);
  });

  it('mutates only the changed lines of a tracked file and reports the survivors', async () => {
    const project = await strykerProjectWith();

    await writeFile(join(project.root, 'src/math.ts'), math.replace('-value', '0 - value'));

    const { report, exitCode } = await mutate(changed(), project.root);
    const calls = await project.calls();

    expect(calls.map(({ config }) => config.mutate)).toEqual([['src/math.ts:3-3']]);
    expect(report.status).toBe('survivors');
    expect(report.survivors.map(({ file, line }) => `${file}:${line}`)).toEqual(['src/math.ts:3']);
    expect(report.survivors[0]?.original).toBe('expo');
    expect(exitCode).toBe(0);
  });

  it('mutates the whole of an untracked file', async () => {
    const project = await strykerProjectWith({}, [
      { report: reportOf({ 'src/label.ts': [mutantAt(1)] }) },
    ]);

    await project.write({ 'src/label.ts': label });

    const { report } = await mutate(changed(), project.root);
    const calls = await project.calls();

    expect(calls.map(({ config }) => config.mutate)).toEqual([['src/label.ts']]);
    expect(report.survivors.map(({ file }) => file)).toEqual(['src/label.ts']);
  });

  it('diffs against HEAD by default and against the base when given', async () => {
    const project = await strykerProjectWith({}, [
      { report: reportOf({ 'src/math.ts': [mutantAt(6)] }) },
    ]);

    await editMath(project.root);
    await commitAll(project.root, 'edit');

    const head = await mutate(changed(), project.root);
    const sinceBase = await mutate(changed({ base: 'HEAD~1' }), project.root);
    const calls = await project.calls();

    expect(head.report.status).toBe('nothing');
    expect(calls.map(({ config }) => config.mutate)).toEqual([['src/math.ts:4-6']]);
    expect(sinceBase.report.status).toBe('survivors');
  });

  it('fails on a base that does not exist', async () => {
    const project = await strykerProjectWith();

    await expect(mutate(changed({ base: 'no-such-ref' }), project.root)).rejects.toThrow(
      /no-such-ref/,
    );
  });

  it('skips changed files that are not production code', async () => {
    const project = await strykerProjectWith();

    await project.write({
      'src/other.test.ts': 'export const changed = 1;\n',
      'src/generated/output.ts': label,
      'README.md': 'changed\n',
      'lib/other.ts': label,
    });

    const { report } = await mutate(changed(), project.root);

    expect(await project.calls()).toEqual([]);
    expect(report.status).toBe('nothing');
  });

  it('drops the mutants of a file in scope that fall outside the changed lines', async () => {
    const spread = Array.from(
      { length: 12 },
      (_, index) => `export const v${index + 1} = (input: number) => input + ${index + 1};\n`,
    ).join('');

    const project = await strykerProjectWith({ 'src/math.ts': spread }, [
      {
        report: reportOf({ 'src/math.ts': [mutantAt(1), mutantAt(3), mutantAt(9), mutantAt(12)] }),
      },
    ]);

    const updatedSpread = spread
      .replace('input + 3;', 'input + 30;')
      .replace('input + 9;', 'input + 90;');

    await writeFile(join(project.root, 'src/math.ts'), updatedSpread);

    const { report } = await mutate(changed(), project.root);

    expect(report.survivors.map(({ file, line }) => `${file}:${line}`)).toEqual([
      'src/math.ts:3',
      'src/math.ts:9',
    ]);
  });

  it('finds the repository and its config from a folder inside it', async () => {
    const project = await strykerProjectWith({}, [
      { report: reportOf({ 'src/math.ts': [mutantAt(6)] }) },
    ]);

    await editMath(project.root);

    const { report } = await mutate(changed(), join(project.root, 'src'));

    expect(report.survivors.map(({ file }) => file)).toEqual(['src/math.ts']);
  });

  it('fails outside a Git repository', async () => {
    const project = await strykerProjectWith();

    await expect(mutate(changed(), join(project.root, '..'))).rejects.toThrow(
      /not a git repository/i,
    );
  });
});

describe('mutate with a config', () => {
  it('reads stryker.config.json from the repository root by default', async () => {
    const project = await strykerProjectWith({ 'src/label.ts': label });

    const { report } = await mutate(audit(['src/math.ts']), project.root);

    expect(report.mode).toBe('audit');
    expect(await project.calls()).toHaveLength(1);
  });

  it('reads the config that configPath names, relative to the repository root', async () => {
    const project = await strykerProjectWith({
      'config/own.json': withConfig({ mutate: ['src/label.ts'] }),
      'src/label.ts': label,
    });

    await expect(
      mutate(audit(['src/math.ts'], { configPath: 'config/own.json' }), project.root),
    ).rejects.toThrow(/src\/math\.ts/);

    await mutate(audit(['src/label.ts'], { configPath: 'config/own.json' }), project.root);

    expect(await project.calls()).toHaveLength(1);
  });

  it('fails when the config file is missing', async () => {
    const project = await strykerProjectWith();

    await expect(
      mutate(audit(['src/math.ts'], { configPath: 'missing.json' }), project.root),
    ).rejects.toThrow(/missing\.json/);
  });

  it.each([
    { name: 'has no mutate list', content: '{}' },
    { name: 'has a mutate list of non-strings', content: '{ "mutate": [1] }' },
    { name: 'has an empty mutate list', content: '{ "mutate": [] }' },
    { name: 'has only negated mutate globs', content: '{ "mutate": ["!src/**"] }' },
  ])('fails when the config $name and runs no Stryker', async ({ content }) => {
    const project = await strykerProjectWith({ 'bad.json': content });

    await expect(
      mutate(audit(['src/math.ts'], { configPath: 'bad.json' }), project.root),
    ).rejects.toThrow(/bad\.json/);

    expect(await project.calls()).toEqual([]);
  });

  it('fails when the config is not JSON', async () => {
    const project = await strykerProjectWith({ 'bad.json': 'not json' });

    await expect(
      mutate(audit(['src/math.ts'], { configPath: 'bad.json' }), project.root),
    ).rejects.toThrow(/JSON/);

    expect(await project.calls()).toEqual([]);
  });

  it('names the config file in the error for an unusable config', async () => {
    const project = await strykerProjectWith({ 'bad.json': '{ "mutate": [1] }' });

    await expect(
      mutate(audit(['src/math.ts'], { configPath: 'bad.json' }), project.root),
    ).rejects.toThrow(/bad\.json/);
  });

  it.each([
    { name: 'maxMutants', overrides: { maxMutants: 10 } },
    { name: 'sameFolderTests', overrides: { sameFolderTests: true } },
  ])('refuses an ignorer other than the built-in one with $name', async ({ overrides }) => {
    const project = await strykerProjectWith({}, undefined, { ignorers: ['customIgnorer'] });

    await expect(mutate(audit(['src/math.ts'], overrides), project.root)).rejects.toThrow(
      /customIgnorer/,
    );

    expect(await project.calls()).toEqual([]);
  });

  it('accepts another ignorer when neither option needs the instrumented mutants', async () => {
    const project = await strykerProjectWith({}, undefined, { ignorers: ['customIgnorer'] });

    await mutate(audit(['src/math.ts']), project.root);

    expect(await project.calls()).toHaveLength(1);
  });

  it('hands the shared defaults and the scope to Stryker', async () => {
    const project = await strykerProjectWith();

    await mutate(audit(['src/math.ts']), project.root);

    const [call] = await project.calls();

    expect(call?.config).toMatchObject({
      mutate: ['src/math.ts'],
      testRunner: 'bun',
      ignoreStatic: true,
      disableBail: true,
    });

    expect(call?.config['ignorers']).toContain('tauMessageIgnorer');
  });
});

describe('mutate in changed mode with a mutant cap', () => {
  it('counts only the mutants on the changed lines', async () => {
    const project = await strykerProjectWith({}, [
      { report: reportOf({ 'src/math.ts': [mutantAt(1)] }) },
    ]);

    await writeFile(
      join(project.root, 'src/math.ts'),
      math.replace('left + right', 'right + left'),
    );

    const { report } = await mutate(changed({ maxMutants: 2 }), project.root);

    expect(report.unmutated).toEqual([]);
    expect(await project.calls()).toHaveLength(1);
  });
});

describe('mutate with a mutate glob that matches every path', () => {
  it('ignores the empty entry that follows the last untracked file', async () => {
    const project = await strykerProjectWith({}, undefined, { mutate: ['**'] });

    await project.write({ 'src/label.ts': label });

    await expect(mutate(changed(), project.root)).resolves.toBeDefined();
  });
});

describe('mutate in audit mode', () => {
  it('mutates whole files and exits 0 with survivors', async () => {
    const project = await strykerProjectWith();

    const { report, exitCode } = await mutate(audit(['src/math.ts']), project.root);
    const calls = await project.calls();

    expect(calls.map(({ config }) => config.mutate)).toEqual([['src/math.ts']]);
    expect(report).toMatchObject({ mode: 'audit', status: 'survivors' });
    expect(exitCode).toBe(0);
  });

  it('resolves the paths from the given working directory', async () => {
    const project = await strykerProjectWith();

    await mutate(audit(['math.ts']), join(project.root, 'src'));

    const [call] = await project.calls();

    expect(call?.config.mutate).toEqual(['src/math.ts']);
  });

  it('mutates a path once however often it is named', async () => {
    const project = await strykerProjectWith();

    await mutate(audit(['src/math.ts', './src/math.ts']), project.root);

    const [call] = await project.calls();

    expect(call?.config.mutate).toEqual(['src/math.ts']);
  });

  it.each([
    { name: 'a test file', path: 'src/math.test.ts' },
    { name: 'a file outside the mutate globs', path: 'README.md' },
    { name: 'an ignored file', path: 'src/generated/output.ts' },
    { name: 'a file outside the repository', path: '../outside.ts' },
  ])('rejects $name and names it', async ({ path }) => {
    const project = await strykerProjectWith();

    await expect(mutate(audit(['src/math.ts', path]), project.root)).rejects.toThrow(path);

    expect(await project.calls()).toEqual([]);
  });

  it('reports a pass when Stryker kills every mutant', async () => {
    const project = await strykerProjectWith({}, [
      { report: reportOf({ 'src/math.ts': [mutantAt(1, 'Killed')] }) },
    ]);

    const { report, exitCode } = await mutate(audit(['src/math.ts']), project.root);

    expect(report.status).toBe('pass');
    expect(report.totals).toMatchObject({ mutants: 1, killed: 1 });
    expect(exitCode).toBe(0);
  });

  it('fails when Stryker fails', async () => {
    const project = await strykerProjectWith({}, [{ status: 2 }]);

    await expect(mutate(audit(['src/math.ts']), project.root)).rejects.toThrow(/status 2/);
  });
});

describe('mutate with a mutant cap', () => {
  const twoFiles = { 'src/label.ts': label };

  const bothReported = [
    {
      report: reportOf({ 'src/math.ts': [mutantAt(1)], 'src/label.ts': [mutantAt(1)] }),
    },
  ];

  it('runs every file that fits and lists the others as unmutated', async () => {
    const project = await strykerProjectWith(twoFiles, bothReported);

    const { report, exitCode } = await mutate(
      audit(['src/label.ts', 'src/math.ts'], { maxMutants: 5 }),
      project.root,
    );

    const [call] = await project.calls();

    expect(call?.config.mutate).toEqual(['src/math.ts']);
    expect(report.unmutated).toEqual(['src/label.ts']);
    expect(report.status).toBe('error');
    expect(exitCode).toBe(1);
  });

  it('runs a later file that fits after an earlier one that does not', async () => {
    const project = await strykerProjectWith(twoFiles, bothReported);

    const { report } = await mutate(
      audit(['src/label.ts', 'src/math.ts'], { maxMutants: 6 }),
      project.root,
    );

    const [call] = await project.calls();

    expect(call?.config.mutate).toEqual(['src/math.ts']);
    expect(report.unmutated).toEqual(['src/label.ts']);
  });

  it('runs all files when the cap equals their mutants', async () => {
    const project = await strykerProjectWith(twoFiles, bothReported);

    const { report } = await mutate(
      audit(['src/label.ts', 'src/math.ts'], { maxMutants: 11 }),
      project.root,
    );

    const [call] = await project.calls();

    expect(call?.config.mutate).toEqual(['src/label.ts', 'src/math.ts']);
    expect(report.unmutated).toEqual([]);
  });

  it('runs no Stryker when no file fits', async () => {
    const project = await strykerProjectWith(twoFiles);

    const { report } = await mutate(
      audit(['src/label.ts', 'src/math.ts'], { maxMutants: 1 }),
      project.root,
    );

    expect(await project.calls()).toEqual([]);
    expect(report.unmutated).toEqual(['src/label.ts', 'src/math.ts']);
  });

  it('lists the unmutated files in sorted order', async () => {
    const project = await strykerProjectWith({ ...twoFiles, 'src/a.ts': label });

    const { report } = await mutate(
      audit(['src/math.ts', 'src/label.ts', 'src/a.ts'], { maxMutants: 1 }),
      project.root,
    );

    expect(report.unmutated).toEqual(['src/a.ts', 'src/label.ts', 'src/math.ts']);
  });

  it('does not count mutants that the config excludes', async () => {
    const project = await strykerProjectWith({}, undefined, {
      mutator: { excludedMutations: ['ArrowFunction'] },
    });

    const { report } = await mutate(audit(['src/math.ts'], { maxMutants: 2 }), project.root);

    expect(report.unmutated).toEqual([]);
    expect(await project.calls()).toHaveLength(1);
  });

  it('does not count mutants that the built-in ignorer skips', async () => {
    const project = await strykerProjectWith(
      {
        'src/fail.ts': "export const fail = (x: Error) => {\n  throw x ?? new Error('nope');\n};\n",
      },
      [{ report: reportOf({ 'src/fail.ts': [mutantAt(1)] }) }],
    );

    const { report } = await mutate(audit(['src/fail.ts'], { maxMutants: 2 }), project.root);

    expect(report.unmutated).toEqual([]);
  });
});

describe('mutate with files that have no mutants', () => {
  it('runs no Stryker for a file with no mutants', async () => {
    const project = await strykerProjectWith({ 'src/type.ts': 'export type Name = string;\n' });

    const { report, exitCode } = await mutate(audit(['src/type.ts']), project.root);

    expect(await project.calls()).toEqual([]);
    expect(report).toMatchObject({ status: 'nothing', unmutated: [] });
    expect(exitCode).toBe(0);
  });

  it('lists a file with mutants that the Stryker report leaves out', async () => {
    const project = await strykerProjectWith({ 'src/label.ts': label });

    const { report, exitCode } = await mutate(audit(['src/math.ts', 'src/label.ts']), project.root);

    expect(report.unmutated).toEqual(['src/label.ts']);
    expect(report.status).toBe('error');
    expect(exitCode).toBe(1);
  });

  it('lists a file that the Stryker report names with no mutant', async () => {
    const project = await strykerProjectWith({}, [{ report: reportOf({ 'src/math.ts': [] }) }]);

    const { report } = await mutate(audit(['src/math.ts']), project.root);

    expect(report.unmutated).toEqual(['src/math.ts']);
  });
});

describe('mutate with a backslash in a file name', () => {
  it('maps the report key back to the tracked path', async () => {
    const project = await strykerProjectWith({ 'src/we\\ird.ts': math }, [
      { report: reportOf({ 'src/we/ird.ts': [mutantAt(3)] }) },
    ]);

    const { report } = await mutate(audit(['src/we\\ird.ts']), project.root);

    expect(report.survivors.map(({ file }) => file)).toEqual(['src/we\\ird.ts']);
  });
});

describe('mutate with sameFolderTests', () => {
  it('runs a folder with unit tests alone and gives other folders uncovered mutants', async () => {
    const project = await strykerProjectWith({ 'src/label.ts': label, 'src/deep/deep.ts': label }, [
      { report: reportOf({ 'src/math.ts': [mutantAt(1, 'Killed')] }) },
    ]);

    const { report } = await mutate(
      audit(['src/math.ts', 'src/deep/deep.ts'], { sameFolderTests: true }),
      project.root,
    );

    const calls = await project.calls();

    expect(calls.map(({ config }) => config.mutate)).toEqual([['src/math.ts']]);
    expect(calls.map(({ config }) => config.bun?.testFiles)).toEqual([['src/math.test.ts']]);
    expect(report.survivors).toHaveLength(7);

    expect(
      report.survivors.every(({ file, covered }) => file === 'src/deep/deep.ts' && !covered),
    ).toBe(true);

    expect(report.survivors.map(({ line }) => line)).toEqual([1, 1, 1, 1, 1, 1, 1]);
  });
});

describe('mutate with a config that sets no ignorePatterns', () => {
  it('reports the mutants of a production file in any folder', async () => {
    const project = await strykerProjectWith(
      { 'src/Stryker was here/math.ts': math },
      [{ report: reportOf({ 'src/Stryker was here/math.ts': [mutantAt(3)] }) }],
      { ignorePatterns: undefined },
    );

    const { report } = await mutate(audit(['src/Stryker was here/math.ts']), project.root);

    expect(report.survivors.map(({ file }) => file)).toEqual(['src/Stryker was here/math.ts']);
  });
});
