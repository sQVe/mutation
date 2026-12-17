import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it, onTestFinished } from 'vitest';

import { applyTestOverlay, prepareOverlay } from './testOverlay.ts';

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'mutation-overlay-'));

  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const parent = join(root, 'temp');
  const sandbox = join(parent, 'sandbox-fixture');
  const outside = join(root, 'math.test.ts');

  mkdirSync(sandbox, { recursive: true });
  writeFileSync(outside, 'original');

  return { root, parent, sandbox, outside };
};

it('rejects links at any component before changing a test or its target', () => {
  const { root, parent, sandbox, outside } = fixture();

  symlinkSync(root, join(sandbox, 'linked'), 'dir');
  symlinkSync(outside, join(sandbox, 'target.test.ts'));

  for (const file of [
    'linked/math.test.ts',
    'target.test.ts',
    '../../math.test.ts',
    outside,
    '.',
  ]) {
    for (const contents of ['old', null]) {
      expect(() => {
        applyTestOverlay(sandbox, {
          root,
          parent,
          folders: [],
          tests: [
            ['safe.test.ts', 'old'],
            [file, contents],
          ],
        });
      }).toThrow('Unsafe');

      expect(readFileSync(outside, 'utf8')).toBe('original');
      expect(existsSync(join(sandbox, 'safe.test.ts'))).toBe(false);
    }
  }
});

it('rejects a sandbox name outside the configured temporary directory', () => {
  const { root, parent } = fixture();
  const fake = join(root, 'sandbox-other');

  mkdirSync(fake);

  expect(() => {
    applyTestOverlay(fake, { root, parent, folders: ['.'], tests: [['math.test.ts', 'old']] });
  }).toThrow('Expected a disposable');

  expect(existsSync(join(fake, 'math.test.ts'))).toBe(false);
});

it('restores a test in place of a directory and removes only new tests', () => {
  const { root, parent, sandbox, outside } = fixture();
  const replaced = join(sandbox, 'math.test.ts');
  const added = join(sandbox, 'new.test.ts');

  mkdirSync(replaced);
  writeFileSync(join(replaced, 'nested.test.ts'), 'nested');
  writeFileSync(added, 'new');

  applyTestOverlay(sandbox, {
    root,
    parent,
    folders: [],
    tests: [
      ['math.test.ts', 'base'],
      ['new.test.ts', null],
      ['missing.test.ts', null],
    ],
  });

  expect(readFileSync(replaced, 'utf8')).toBe('base');
  expect(existsSync(added)).toBe(false);
  expect(existsSync(join(sandbox, 'missing.test.ts'))).toBe(false);
  expect(readFileSync(outside, 'utf8')).toBe('original');
});

it('rejects the project root and unrelated folders inside the temporary directory', () => {
  const { root, parent, sandbox } = fixture();
  const unrelated = join(parent, 'other');

  mkdirSync(unrelated);

  for (const directory of [sandbox, unrelated]) {
    const project = directory === sandbox ? sandbox : root;

    expect(() => {
      applyTestOverlay(directory, { root: project, parent, folders: ['.'], tests: [] });
    }).toThrow('Expected a disposable');

    expect(readdirSync(directory)).toEqual([]);
  }
});

it('writes an empty Bun module beside the missing test', () => {
  const { root, parent, sandbox } = fixture();
  const folder = join(sandbox, 'src');

  mkdirSync(folder);
  applyTestOverlay(sandbox, { root, parent, folders: ['src'], tests: [] });

  const files = readdirSync(folder);

  expect(files).toEqual([expect.stringMatching(/\.test\.ts$/u)]);
  expect(readFileSync(join(folder, files[0] ?? ''), 'utf8')).toBe('export {};');
});

it('keeps test contents in a separate manifest and refuses to replace it', () => {
  const { root, parent, sandbox } = fixture();
  const directory = join(root, "runner's files");
  const manifest = join(directory, 'base.json');
  const contents = 'const text = "quoted"\n';

  mkdirSync(directory);

  const command = prepareOverlay(directory, {
    root,
    parent,
    folders: [],
    tests: [['math.test.ts', contents]],
  });

  expect(command).toContain("runner's\\ files");
  expect(command).not.toContain(contents);

  expect(() => prepareOverlay(directory, { root, parent, folders: [], tests: [] })).toThrow(
    'EEXIST',
  );

  const data = readFileSync(manifest, 'utf8');

  applyTestOverlay(sandbox, JSON.parse(data));

  expect(readFileSync(join(sandbox, 'math.test.ts'), 'utf8')).toBe(contents);
});

it('rejects invalid manifest entries before changing any files', () => {
  const { root, parent, sandbox } = fixture();

  const data = JSON.stringify({
    root,
    parent,
    folders: [],
    tests: [['safe.test.ts', 'original'], ['incomplete.test.ts']],
  });

  expect(() => {
    applyTestOverlay(sandbox, JSON.parse(data));
  }).toThrow('tests');

  expect(readdirSync(sandbox)).toEqual([]);
});
