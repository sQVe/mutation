import { describe, expect, it } from 'vitest';

import {
  affectedProductionFiles,
  changedTestFiles,
  extractImportSpecifiers,
  isTestFile,
  resolveRelativeSpecifier,
} from './testScope.ts';

describe('isTestFile', () => {
  it.each([
    { path: 'src/math.test.ts', expected: true },
    { path: 'src/math.test.tsx', expected: true },
    { path: 'src/math.spec.mts', expected: true },
    { path: 'tests/math.spec.cts', expected: true },
    { path: 'src/math.test.js', expected: true },
    { path: 'src/math.spec.jsx', expected: true },
    { path: 'src/math.test.mjs', expected: true },
    { path: 'src/math.spec.cjs', expected: true },
    { path: 'src/math.ts', expected: false },
    { path: 'src/test.ts', expected: false },
    { path: 'src/math.test.ts.bak', expected: false },
    { path: 'tests/helper.ts', expected: false },
  ])('gives $expected for $path', ({ path, expected }) => {
    expect(isTestFile(path)).toBe(expected);
  });
});

const isProduction = (path: string) =>
  path.startsWith('src/') && !isTestFile(path) && !path.includes('/fixtures/');

const isIgnored = (path: string) => path.startsWith('src/generated/');

describe('changedTestFiles', () => {
  it('keeps non-production, non-ignored test files sorted and deduplicated', () => {
    const paths = [
      'src/b.test.ts',
      'src/a.ts',
      'src/generated/c.test.ts',
      'tests/a.spec.ts',
      'src/b.test.ts',
      'README.md',
    ];

    expect(changedTestFiles(paths, isProduction, isIgnored)).toEqual([
      'src/b.test.ts',
      'tests/a.spec.ts',
    ]);
  });
});

describe('extractImportSpecifiers', () => {
  it('finds runtime imports after a regular expression containing a quote', () => {
    expect(extractImportSpecifiers("const quote = /'/; require('./real');")).toEqual(['./real']);
  });

  it('extracts static, re-export, dynamic, and require specifiers while skipping type-only imports and comments', () => {
    const source = `
// import { skippedLine } from './commentedLine.ts';
/* import { skippedBlock } from './commentedBlock.ts'; */
import { add } from './math.ts';
import defaultExport from '../lib/default.js';
import * as utils from './utils';
import './sideEffect.ts';
import type { OnlyType } from './onlyType.ts';
import type DefaultType from './defaultType.ts';
import type * as NamespaceType from './namespaceType.ts';
import { type InlineOnly, type Another } from './inlineOnly.ts';
import { type MixedType, realValue } from './mixed.ts';
import type from './namedType.ts';
export { helper } from './reexport.ts';
export * from './starReexport.ts';
export type { ExportedType } from './exportedType.ts';
const url = 'https://example.com/not-a-comment';
const fake = "import { fake } from './fakeString.ts'";
const template = \`import { nope } from './fakeTemplate.ts'\`;
const dynamicMod = await import('./dynamic.ts');
const commonJs = require('./commonjs.cjs');
`;

    expect(extractImportSpecifiers(source)).toEqual([
      './math.ts',
      '../lib/default.js',
      './utils',
      './sideEffect.ts',
      './mixed.ts',
      './namedType.ts',
      './reexport.ts',
      './starReexport.ts',
      './dynamic.ts',
      './commonjs.cjs',
    ]);
  });
});

describe('resolveRelativeSpecifier', () => {
  const knownFiles = new Set([
    'src/math.ts',
    'src/view.tsx',
    'src/esm.mts',
    'src/cjs.cts',
    'src/dir/index.ts',
    'src/other/helper.ts',
  ]);

  it.each([
    { from: 'src/math.test.ts', specifier: './math.ts', expected: 'src/math.ts' },
    { from: 'src/math.test.ts', specifier: './math.js', expected: 'src/math.ts' },
    { from: 'src/math.test.ts', specifier: './view.jsx', expected: 'src/view.tsx' },
    { from: 'src/math.test.ts', specifier: './esm.mjs', expected: 'src/esm.mts' },
    { from: 'src/math.test.ts', specifier: './cjs.cjs', expected: 'src/cjs.cts' },
    { from: 'src/math.test.ts', specifier: './math', expected: 'src/math.ts' },
    { from: 'src/math.test.ts', specifier: './dir', expected: 'src/dir/index.ts' },
    { from: 'src/math.test.ts', specifier: './math.ts?raw', expected: 'src/math.ts' },
    {
      from: 'tests/math.test.ts',
      specifier: '../src/other/helper',
      expected: 'src/other/helper.ts',
    },
    { from: 'src/math.test.ts', specifier: 'vitest', expected: undefined },
    { from: 'src/math.test.ts', specifier: '@math', expected: undefined },
    { from: 'src/math.test.ts', specifier: '../../outside.ts', expected: undefined },
    { from: 'src/math.test.ts', specifier: './missing.ts', expected: undefined },
  ])('resolves $specifier from $from to $expected', ({ from, specifier, expected }) => {
    expect(resolveRelativeSpecifier(from, specifier, knownFiles)).toBe(expected);
  });
});

describe('affectedProductionFiles', () => {
  it('maps direct, transitive-helper, and deleted-import production files without following unused production imports', () => {
    const files: Record<string, string[]> = {
      'tests/math.test.ts': [
        "import { helper } from './helper.ts';\nimport { deleted } from '../src/fromBase.ts';",
        "import { helper } from './helper.ts';",
      ],
      'tests/helper.ts': ["import { add } from '../src/math.ts';\nimport './cycle.ts';"],
      'tests/cycle.ts': ["import './helper.ts';"],
      'src/math.ts': ["import { deep } from './deep.ts';"],
      'src/deep.ts': ['export const deep = 1;'],
      'src/fromBase.ts': ['export const deleted = 1;'],
    };

    const known = new Set(Object.keys(files));
    const existing = new Set(['src/math.ts', 'src/deep.ts', 'src/fromBase.ts']);

    const affected = affectedProductionFiles({
      changedPaths: known,
      changedTests: ['tests/math.test.ts'],
      readFileVersions: (path) => files[path] ?? [],
      knownFiles: known,
      existingProductionFiles: existing,
      isProduction,
      sameFolderTests: false,
    });

    expect(affected).toEqual(['src/fromBase.ts', 'src/math.ts']);
  });

  it('maps co-located sibling and behavior-suffix test files when aliases hide static imports', () => {
    const files: Record<string, string[]> = {
      'src/math/math.test.ts': ["import { add } from '@math';"],
      'src/scope/mutationScopeExtra.test.ts': ["import { scope } from '@scope';"],
      'src/math/math.ts': ['export const add = 1;'],
      'src/scope/mutationScope.ts': ['export const scope = 1;'],
      'src/scope/other.ts': ['export const other = 1;'],
    };

    const known = new Set(Object.keys(files));

    const existing = new Set([
      'src/math/math.ts',
      'src/scope/mutationScope.ts',
      'src/scope/other.ts',
    ]);

    const affected = affectedProductionFiles({
      changedPaths: known,
      changedTests: ['src/math/math.test.ts', 'src/scope/mutationScopeExtra.test.ts'],
      readFileVersions: (path) => files[path] ?? [],
      knownFiles: known,
      existingProductionFiles: existing,
      isProduction,
      sameFolderTests: false,
    });

    expect(affected).toEqual(['src/math/math.ts', 'src/scope/mutationScope.ts']);
  });

  it('keeps only same-folder production files when sameFolderTests is true', () => {
    const files: Record<string, string[]> = {
      'src/checks/math.test.ts': ["import { add } from '../math/math.ts';"],
      'src/math/math.test.ts': [
        "import { add } from './math.ts';\nimport { other } from '../other/other.ts';",
      ],
      'src/math/math.ts': ['export const add = 1;'],
      'src/other/other.ts': ['export const other = 1;'],
    };

    const known = new Set(Object.keys(files));
    const existing = new Set(['src/math/math.ts', 'src/other/other.ts']);

    const affected = affectedProductionFiles({
      changedPaths: known,
      changedTests: ['src/checks/math.test.ts', 'src/math/math.test.ts'],
      readFileVersions: (path) => files[path] ?? [],
      knownFiles: known,
      existingProductionFiles: existing,
      isProduction,
      sameFolderTests: true,
    });

    expect(affected).toEqual(['src/math/math.ts']);
  });

  it('excludes production files that do not exist in both base and current trees', () => {
    const files: Record<string, string[]> = {
      'src/a.test.ts': ["import './newFile.ts';\nimport './deletedFile.ts';\nimport './kept.ts';"],
      'src/newFile.ts': ['export const n = 1;'],
      'src/deletedFile.ts': ['export const d = 1;'],
      'src/kept.ts': ['export const k = 1;'],
    };

    const known = new Set(Object.keys(files));
    const existing = new Set(['src/kept.ts']);

    const affected = affectedProductionFiles({
      changedPaths: known,
      changedTests: ['src/a.test.ts'],
      readFileVersions: (path) => files[path] ?? [],
      knownFiles: known,
      existingProductionFiles: existing,
      isProduction,
      sameFolderTests: false,
    });

    expect(affected).toEqual(['src/kept.ts']);
  });
});

const fromTest = (files: Record<string, string>, test: string) => {
  const production = Object.keys(files).filter(isProduction);

  return affectedProductionFiles({
    changedPaths: new Set([test]),
    changedTests: [test],
    readFileVersions: (path) => [files[path] ?? ''],
    knownFiles: new Set(Object.keys(files)),
    existingProductionFiles: new Set(production),
    isProduction,
    sameFolderTests: false,
  });
};

describe('additional module entry points', () => {
  it('follows re-exports through a production index and TypeScript import assignments', () => {
    expect(
      fromTest(
        {
          'tests/value.test.cts': "import math = require('../src/index.cjs');",
          'src/index.cts': "export * from './math';",
          'src/math.ts': 'export const value = 2;',
        },
        'tests/value.test.cts',
      ),
    ).toEqual(['src/index.cts', 'src/math.ts']);
  });

  it('recognizes Bun tests and files inside __tests__', () => {
    expect(
      changedTestFiles(['lib/add_test.ts', 'lib/__tests__/add.ts'], isProduction, isIgnored),
    ).toEqual(['lib/__tests__/add.ts', 'lib/add_test.ts']);
  });

  it('resolves directory imports to the index in the target directory', () => {
    const known = new Set(['index.ts', 'src/index.ts', 'src/lib/index.ts']);

    const paths = ['.', './', '..', '../', '../..'].map((specifier) =>
      resolveRelativeSpecifier('src/lib/a.test.ts', specifier, known),
    );

    expect(paths).toEqual([
      'src/lib/index.ts',
      'src/lib/index.ts',
      'src/index.ts',
      'src/index.ts',
      'index.ts',
    ]);
  });

  it('selects siblings for a computed import without other imports', () => {
    expect(
      fromTest(
        {
          'src/math.test.ts': 'test("adds", async () => await import(name))',
          'src/math.ts': 'export const value = 2;',
        },
        'src/math.test.ts',
      ),
    ).toEqual(['src/math.ts']);
  });

  it('falls back on unsupported syntax without losing production coverage', () => {
    expect(
      fromTest(
        {
          'tests/math.test.ts': "import {value} from '../src/math'; value |> check;",
          'src/math.ts': 'export const value = 2;',
        },
        'tests/math.test.ts',
      ),
    ).toEqual(['src/math.ts']);
  });
});

describe('transitive dependencies', () => {
  it('follows production imports used by exported functions and CommonJS', () => {
    const files = {
      'tests/value.test.ts': "import '../src/index';",
      'src/index.ts': "module.exports = require('./facade');",
      'src/facade.ts': "import {compute} from './engine'; export const value = () => compute();",
      'src/engine.ts': 'export const compute = () => 1;',
    };

    expect(fromTest(files, 'tests/value.test.ts')).toEqual([
      'src/engine.ts',
      'src/facade.ts',
      'src/index.ts',
    ]);
  });

  it('includes changed helpers behind an unparsed importer', () => {
    const files = ['tests/value.test.ts', 'tests/helper.ts', 'src/math.ts'];

    const result = affectedProductionFiles({
      changedTests: [files[0] ?? ''],
      changedPaths: new Set(['tests/helper.ts']),
      knownFiles: new Set(files),
      existingProductionFiles: new Set(['src/math.ts']),
      isProduction,
      sameFolderTests: false,
      readFileVersions: () => ["import './helper'; value |> check;"],
    });

    expect(result).toEqual(['src/math.ts']);
  });
});
