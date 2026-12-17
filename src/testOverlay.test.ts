import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it, onTestFinished } from 'vitest';

import { applyTestOverlay } from './testOverlay.ts';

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

  for (const file of ['linked/math.test.ts', 'target.test.ts', '../../math.test.ts', outside]) {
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
