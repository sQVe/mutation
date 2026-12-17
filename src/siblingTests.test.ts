import { symlink } from 'node:fs/promises';
import { join } from 'node:path';

import { expect, it, onTestFinished, vi } from 'vitest';

import { commitAll, createStrykerProject, mutantAt, reportOf } from '../tests/strykerProject.ts';
import { readBaseTests } from './mutationGit.ts';
import type { MutantStatus } from './mutationReport.ts';
import { excludeExisting, siblingScope } from './siblingTests.ts';

const path = 'src/math.ts';

it('compares by exact replacement regardless of order or current coverage', () => {
  const statuses: MutantStatus[] = ['Killed', 'NoCoverage', 'Ignored', 'Survived'];

  for (const before of statuses) {
    for (const after of ['Survived', 'NoCoverage'] as const) {
      const first = mutantAt(1, before);
      const other = { ...mutantAt(1), replacement: '+' };
      const killed = mutantAt(2, 'Killed');
      const now = mutantAt(1, after);

      for (const previous of [
        [first, other],
        [other, first],
      ]) {
        const report = reportOf({ [path]: [now, other, killed] });

        const { existing, report: filtered } = excludeExisting(
          report,
          reportOf({ [path]: previous }),
        );

        expect(existing).toContain('src/math.ts:1:1 ArithmeticOperator "+"');
        const shared = before === 'Survived' || before === 'NoCoverage';

        const expectedCount = shared ? 2 : 1;

        expect(existing).toHaveLength(expectedCount);

        const expected = before === 'Killed' ? [now, killed] : [killed];

        expect(filtered.files[path]?.mutants).toEqual(expected);
        expect(report.files[path]?.mutants).toEqual([now, other, killed]);
      }
    }
  }
});

const collectionReport = (sandbox: string, diagnostic: string) => ({
  ...reportOf({
    [path]: [
      {
        ...mutantAt(1, 'RuntimeError'),
        static: true,
        statusReason: `An error occurred outside of a test run: /${sandbox}/src/${diagnostic}`,
      },
    ],
  }),
  config: { testRunner: 'vitest' },
  testFiles: { 'src/math.test.ts': { tests: [] }, 'src/other.test.ts': { tests: [] } },
});

it('compares collection failures by test path and message across sandboxes', () => {
  const report = collectionReport('sandbox-now', 'math.test.ts: failed');
  const previous = collectionReport('sandbox-old', 'math.test.ts: failed');

  expect(excludeExisting(report, previous).existing).toHaveLength(1);

  for (const diagnostic of ['other.test.ts: failed', 'math.test.ts: different']) {
    const base = collectionReport('sandbox-old', diagnostic);
    expect(() => excludeExisting(report, base)).toThrow('Inconclusive base result');
    expect(report.files[path]?.mutants).toHaveLength(1);
  }
});

it('rejects a timeout instead of claiming the old assertion killed the mutant', () => {
  const report = reportOf({ [path]: [mutantAt(1)] });
  const base = reportOf({ [path]: [mutantAt(1, 'Timeout')] });

  expect(() => {
    excludeExisting(report, base);
  }).toThrow('Timeout');

  expect(report.files[path]?.mutants).toEqual([mutantAt(1)]);
});

it('rejects a missing base result without dropping the survivor', () => {
  const report = reportOf({ [path]: [mutantAt(1)] });
  const base = reportOf({ [path]: [mutantAt(2, 'Killed')] });

  expect(() => {
    excludeExisting(report, base);
  }).toThrow('missing');

  expect(report.files[path]?.mutants).toEqual([mutantAt(1)]);
});

it('selects only unique eligible siblings and warns for missing or ambiguous ones', async () => {
  const project = await createStrykerProject(onTestFinished, {
    'src/math.ts': '',
    'src/math.tsx': '',
    'src/view.tsx': '',
    'src/foo.test.ts/a.ts': '',
    'src/ignored.ts': '',
  });

  const errors = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

  onTestFinished(() => {
    errors.mockRestore();
  });

  const tests = [
    'src/math.test.ts',
    'src/view.test.tsx',
    'src/missing.test.ts',
    'src/foo.test.ts/a.test.ts',
  ];

  const paths = [...tests, 'src/ignored.test.ts', 'src/view.spec.ts', 'README.md'];
  const result = siblingScope(project.root, paths, () => true, ['src/ignored.test.ts']);

  expect(result.tests).toEqual(['src/view.test.tsx', 'src/foo.test.ts/a.test.ts']);
  expect(result.scopes).toEqual([{ path: 'src/foo.test.ts/a.ts' }, { path: 'src/view.tsx' }]);

  expect(errors.mock.calls.map(([text]) => text)).toEqual([
    'No unique production sibling for src/math.test.ts. Skipping this test.\n',
    'No unique production sibling for src/missing.test.ts. Skipping this test.\n',
  ]);
});

it('treats a base directory at the test path as an absent test', async () => {
  const project = await createStrykerProject(onTestFinished, {
    'src/math.test.ts/README.md': 'retained',
    'src/view.test.ts': 'original',
  });

  const tests = ['src/math.test.ts', 'src/view.test.ts'];

  expect([...readBaseTests(project.root, 'HEAD', tests)]).toEqual([
    ['src/math.test.ts', null],
    ['src/view.test.ts', 'original'],
  ]);
});

it('reads exact tracked test paths and marks absent ones without following symlinks', async () => {
  const test = 'src/[a] file.test.ts';
  const added = 'src/new.test.tsx';

  const project = await createStrykerProject(onTestFinished, {
    [test]: 'base',
    'src/a file.test.ts': 'other',
  });

  await project.write({ [test]: 'local', [added]: 'added' });

  const result = readBaseTests(project.root, 'HEAD', [test, added]);

  expect([...result]).toEqual([
    [test, 'base'],
    [added, null],
  ]);

  const link = 'src/linked.test.ts';
  await symlink('[a] file.test.ts', join(project.root, link));
  await commitAll(project.root);

  expect(() => readBaseTests(project.root, 'HEAD', [link])).toThrow('Expected a regular test file');
  const latest = readBaseTests(project.root, 'HEAD', [test]);

  expect(latest.get(test)).toBe('local');
});

it('requires a result for each surviving file even if a different file has the same mutant', () => {
  const report = reportOf({ [path]: [mutantAt(1)] });
  const base = reportOf({ 'src/other.ts': [mutantAt(1, 'Killed')] });

  expect(() => excludeExisting(report, base)).toThrow(
    'Inconclusive base result for src/math.ts:1:1 ArithmeticOperator: missing',
  );

  expect(report.files[path]?.mutants).toEqual([mutantAt(1)]);
});

it('skips non-file siblings and tests under a replaced directory', async () => {
  const project = await createStrykerProject(onTestFinished, {
    'src/old': '',
    'src/folder.ts/index.ts': '',
  });

  await symlink('old', join(project.root, 'src/link.ts'));

  const tests = ['src/old/math.test.ts', 'src/folder.test.ts', 'src/link.test.ts'];
  const result = siblingScope(project.root, tests, () => true, []);

  expect(result).toEqual({ scopes: [], tests: [] });
});
