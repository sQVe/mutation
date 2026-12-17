import { expect, it } from 'vitest';

import { mutantAt, reportOf } from '../tests/strykerProject.ts';
import type { MutantStatus } from './mutationReport.ts';
import { excludeExisting } from './siblingTests.ts';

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

        excludeExisting(report, reportOf({ [path]: previous }));

        const expected = before === 'Killed' ? [now, killed] : [killed];

        expect(report.files[path]?.mutants).toEqual(expected);
      }
    }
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
