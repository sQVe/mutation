import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rm, symlink, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { runGit } from '../tests/gitRepository.ts';
import { createStrykerProject } from '../tests/strykerProject.ts';
import { withChangedFiles } from './changedFiles.ts';

const optionsFor = (root: string) => ({
  root,
  base: 'HEAD',
  sameFolderTests: true,
  isProduction: (path: string) => path === 'src/math.ts',
  isIgnored: (path: string) => path.startsWith('ignored/'),
});

describe('withChangedFiles', () => {
  it('selects the importing test for a helper or snapshot edit', async () => {
    const project = await createStrykerProject(onTestFinished, {
      'src/math.ts': 'export const value = 2;',
      'tests/value.test.ts': "import '../src/math.ts'; import './checks';",
      'tests/checks.ts': 'export const check = () => true;',
      'tests/__snapshots__/value.test.ts.snap': 'old',
    });

    const options = { ...optionsFor(project.root), sameFolderTests: false };
    const select = () => withChangedFiles(options, async ({ scopes }) => scopes);

    await project.write({ 'tests/checks.ts': 'export const check = () => false;' });

    expect(await select()).toEqual([{ path: 'src/math.ts' }]);

    await runGit(project.root, ['restore', 'tests/checks.ts']);
    await project.write({ 'tests/__snapshots__/value.test.ts.snap': 'updated' });

    expect(await select()).toEqual([{ path: 'src/math.ts' }]);
  });

  it('resolves helpers in their own revisions across a rename and a directory replacement', async () => {
    const project = await createStrykerProject(onTestFinished, {
      'src/old/math.ts': 'export const original = 2;',
      'src/other.ts': 'export const other = 3;',
      'tests/helper.tsx': "export * from '../src/old/math.ts';",
      'tests/value.test.ts': "import './helper';",
    });

    await runGit(project.root, ['mv', 'src/old/math.ts', 'src/new.ts']);
    await rm(join(project.root, 'src/old'), { recursive: true, force: true });
    await rm(join(project.root, 'tests/helper.tsx'));

    await project.write({
      'src/old': 'file',
      'tests/helper.ts': "export * from '../src/other.ts';",
      'tests/value.test.ts': "import './helper'; // edit",
    });

    await runGit(project.root, ['add', '.']);
    await runGit(project.root, ['commit', '-qm', 'change']);

    const options = {
      ...optionsFor(project.root),
      base: 'HEAD~1...HEAD',
      sameFolderTests: false,
      isProduction: (path: string) => path.startsWith('src/') && path.endsWith('.ts'),
    };

    const selection = await withChangedFiles(options, async (files) => files);

    expect(selection.scopes).toEqual([{ path: 'src/new.ts' }, { path: 'src/other.ts' }]);
    expect(selection.comparison?.context.basePaths.get('src/new.ts')).toBe('src/old/math.ts');
  });

  it('exposes root and package dependencies as directories in the base', async () => {
    const project = await createStrykerProject(onTestFinished, {
      'src/math.ts': 'export const value = 2;',
      'src/math.test.ts': "import './math.ts';",
      'packages/lib/package.json': '{}',
    });

    await mkdir(join(project.root, 'packages/lib/node_modules'));
    await project.write({ 'src/math.test.ts': "import './math.ts'; // edited" });

    const directories = await withChangedFiles(optionsFor(project.root), async ({ comparison }) => {
      const root = comparison?.root ?? '';
      const paths = ['node_modules', 'packages/lib/node_modules'];

      return Promise.all(
        paths.map(async (path) => {
          const status = await lstat(join(root, path)).catch(() => undefined);

          return status?.isDirectory();
        }),
      );
    });

    expect(directories).toEqual([true, true]);
  });

  it('maps a deleted test from the base and preserves staged edits after a failed run', async () => {
    const test = 'tests/behavior.test.ts';
    const original = "import '../src/math.ts';";

    const project = await createStrykerProject(onTestFinished, {
      'src/math.ts': 'export const value = 2;',
      [test]: original,
    });

    await rm(join(project.root, test));
    await runGit(project.root, ['add', test]);
    await project.write({ 'src/math.ts': 'export const value = 3;' });

    const status = () => runGit(project.root, ['status', '--porcelain']);
    const before = await status();
    const options = { ...optionsFor(project.root), sameFolderTests: false };
    let snapshot = '';
    let baseSource = '';
    let selected: string[] = [];

    const run = withChangedFiles(options, async ({ comparison, scopes }) => {
      selected = scopes.map(({ path }) => path);
      snapshot = comparison?.root ?? '';
      baseSource = await readFile(join(snapshot, test), 'utf8');

      throw new Error('test run failed');
    });

    await expect(run).rejects.toThrow('test run failed');
    expect(selected).toEqual(['src/math.ts']);
    expect(baseSource).toBe(original);
    expect(existsSync(snapshot)).toBe(false);
    expect(await status()).toEqual(before);

    expect(await readFile(join(project.root, 'src/math.ts'), 'utf8')).toBe(
      'export const value = 3;',
    );
  });

  it('leaves out tests the same-folder runner excludes', async () => {
    const project = await createStrykerProject(onTestFinished, {
      'src/math.ts': 'export const value = 2;',
    });

    await project.write({ 'src/math.spec.ts': "import './math.ts';" });

    const selection = await withChangedFiles(optionsFor(project.root), async (files) => files);

    expect(selection).toEqual({ scopes: [] });
  });
});

const testProject = () =>
  createStrykerProject(onTestFinished, {
    'src/math.ts': 'export const value = 2;',
    'src/math.test.ts': "import './math.ts';",
  });

describe('base snapshot', () => {
  it('uses an isolated checkout with the original index locked', async () => {
    const project = await testProject();

    await project.write({ 'src/math.test.ts': "import './math.ts'; // edited" });
    await writeFile(join(project.root, '.git/index.lock'), '');

    const run = withChangedFiles(
      optionsFor(project.root),
      async ({ comparison }) =>
        comparison !== undefined && existsSync(join(comparison.root, '.git')),
    );

    await expect(run).resolves.toBe(true);
  });

  it('reads the base workspace dependency through a linked install', async () => {
    const project = await testProject();
    const modules = join(project.root, 'node_modules');

    await project.write({ 'packages/lib/index.ts': 'old' });
    await runGit(project.root, ['add', 'packages']);
    await runGit(project.root, ['commit', '-qm', 'package']);
    await rename(modules, join(project.root, 'installed'));
    await symlink('installed', modules, 'junction');
    await symlink(join(project.root, 'packages/lib'), join(modules, 'lib'), 'junction');

    await project.write({
      'src/math.test.ts': "import './math.ts'; // edited",
      'packages/lib/index.ts': 'new',
    });

    const value = await withChangedFiles(optionsFor(project.root), async ({ comparison }) => {
      const file = join(comparison?.root ?? '', 'node_modules/lib/index.ts');

      return readFile(file, 'utf8').catch(() => undefined);
    });

    expect(value).toBe('old');
  });

  it('uses the explicit endpoint even after a later worktree edit', async () => {
    const project = await testProject();
    const changed = "import './math.ts'; // endpoint";

    await project.write({ 'src/math.test.ts': changed });
    await runGit(project.root, ['commit', '-qam', 'endpoint']);
    await project.write({ 'src/math.test.ts': '// local' });

    const select = (base: string) =>
      withChangedFiles({ ...optionsFor(project.root), base }, async (selection) =>
        readFile(join(selection.root ?? project.root, 'src/math.test.ts'), 'utf8'),
      );

    expect(await select('HEAD~1..HEAD')).toEqual(changed);
    expect(await select('HEAD^!')).toEqual(changed);
    expect(await select('..HEAD~1')).toEqual("import './math.ts';");
  });

  it('keeps an untracked whole file out of comparison', async () => {
    const project = await testProject();

    await runGit(project.root, ['rm', '--cached', 'src/math.ts']);
    await project.write({ 'src/math.test.ts': "import './math.ts'; // edit" });

    const result = await withChangedFiles(optionsFor(project.root), async (selection) => selection);

    expect(result.scopes).toEqual([{ path: 'src/math.ts' }]);
    expect(result.comparison).toBeUndefined();
  });

  it('handles an untracked directory replacement while the index still lists the child', async () => {
    const project = await createStrykerProject(onTestFinished, {
      'src/math.ts': 'export const value = 2;',
      'src/math.test.ts': "import './math.ts';",
      'old/other.ts': 'export const other = 2;',
    });

    await rm(join(project.root, 'old'), { recursive: true });
    await project.write({ old: 'file', 'src/math.test.ts': "import './math.ts'; // edit" });

    const selection = await withChangedFiles(
      optionsFor(project.root),
      async ({ scopes }) => scopes,
    );

    expect(selection).toEqual([{ path: 'src/math.ts' }]);
  });
});

describe('additional test inputs', () => {
  it.each(['src/__tests__/assert.ts', 'src/data.json', 'src/install.ts'])(
    'selects indirect test input %s',
    async (path) => {
      const project = await createStrykerProject(onTestFinished, {
        'src/math.ts': 'export const value = 2;',
        'src/math.test.ts':
          "import './math.ts'; import './__tests__/assert.ts'; import './data.json';",
        'src/__tests__/assert.ts': "import 'vitest';",
        'src/install.ts': "import 'vitest';",
        'src/data.json': '{}',
        'vitest.config.ts': "export default {test:{setupFiles:['./src/install.ts']}};",
      });

      await project.write({ [path]: '{} ' });

      const selected = await withChangedFiles(
        optionsFor(project.root),
        async ({ scopes }) => scopes,
      );

      expect(selected).toEqual([{ path: 'src/math.ts' }]);
    },
  );
});
