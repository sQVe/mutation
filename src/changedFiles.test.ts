import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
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
