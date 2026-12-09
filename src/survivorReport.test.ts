import { readFileSync } from 'node:fs';

import { describe, expect, expectTypeOf, it } from 'vitest';

import versionTwoReport from '../tests/fixtures/report-v2.json' with { type: 'json' };
import type { MutationOutcome } from './mutationReport.ts';
import { parseSurvivorReport, rankSurvivors } from './survivorReport.ts';
import type { SharedSurvivor, SharedSurvivorReport, SurvivorEntry } from './survivorReport.ts';

const readFixture = (file: string) =>
  readFileSync(new URL(`../tests/fixtures/${file}`, import.meta.url), 'utf8');

const emptyVersionTwoTotals = {
  mutants: 0,
  killed: 0,
  survived: 0,
  noCoverage: 0,
  timeout: 0,
  invalid: 0,
  falseSurvived: 0,
};

const fixtureReport = () => {
  const result = parseSurvivorReport(readFixture('koja-pr27-report.json'));

  if (result.kind !== 'report') {
    throw new Error('The Koja fixture did not parse.');
  }

  return result.report;
};

const survivor = (fields: Partial<SharedSurvivor>): SharedSurvivor => ({
  file: 'src/a.ts',
  line: 1,
  column: 1,
  endLine: 1,
  endColumn: 2,
  mutator: 'StringLiteral',
  group: 'literal',
  original: 'x',
  replacement: 'y',
  covered: true,
  ...fields,
});

const reportOf = (
  fields: Partial<Pick<SharedSurvivorReport, 'survivors' | 'falseSurvivors'>> = {},
) => ({
  version: 2 as const,
  mode: 'changed' as const,
  status: 'survivors' as const,
  survivors: [survivor({})],
  falseSurvivors: [],
  unmutated: [],
  totals: { ...emptyVersionTwoTotals, mutants: 1, survived: 1 },
  ...fields,
});

const lowCountsOf = (entries: SurvivorEntry[]) => {
  const counts = new Map<string, number>();

  for (const entry of entries) {
    counts.set(entry.file, (counts.get(entry.file) ?? 0) + entry.survivors.length);
  }

  return Object.fromEntries(counts);
};

describe('parseSurvivorReport', () => {
  it('accepts the report that @sqve/mutation writes', () => {
    expectTypeOf<MutationOutcome>().toExtend<SharedSurvivorReport>();
  });

  it('accepts covered null and an optional function', () => {
    const report = reportOf({ survivors: [survivor({ covered: null, function: 'isEven' })] });

    expect(parseSurvivorReport(JSON.stringify(report))).toEqual({ kind: 'report', report });
  });

  it('rejects a report whose survivor has no group', () => {
    const { group: _group, ...withoutGroup } = survivor({});
    const report = { ...reportOf(), survivors: [withoutGroup] };

    const result = parseSurvivorReport(JSON.stringify(report));

    expect(result.kind).toBe('badShape');

    expect(result).toHaveProperty(
      'cause.issues',
      expect.arrayContaining([expect.objectContaining({ path: ['survivors', 0, 'group'] })]),
    );
  });

  it('rejects a report whose falseSurvivors is not a list of survivors', () => {
    const report = { ...reportOf(), falseSurvivors: [{ file: 'src/a.ts' }] };

    const result = parseSurvivorReport(JSON.stringify(report));

    expect(result.kind).toBe('badShape');

    expect(result).toHaveProperty(
      'cause.issues',
      expect.arrayContaining([expect.objectContaining({ path: ['falseSurvivors', 0, 'group'] })]),
    );
  });

  it.each(['\nsrc/a.ts', 'src/a.ts\n', 'src/a.ts\r', ''])(
    'rejects the survivor file %j',
    (file) => {
      const report = reportOf({ survivors: [survivor({ file })] });
      const result = parseSurvivorReport(JSON.stringify(report));

      expect(result.kind).toBe('badShape');

      expect(result).toHaveProperty('cause.issues', [
        expect.objectContaining({
          path: ['survivors', 0, 'file'],
          message: 'needs a non-empty path without line breaks',
        }),
      ]);
    },
  );

  it('accepts a survivor file path of several characters', () => {
    const report = reportOf({ survivors: [survivor({ file: 'src/a.ts' })] });

    expect(parseSurvivorReport(JSON.stringify(report))).toEqual({ kind: 'report', report });
  });

  it('rejects invalid JSON with the parser message', () => {
    const result = parseSurvivorReport(readFixture('report-bad-json.txt'));

    expect(result.kind).toBe('badJson');
    expect(result).toHaveProperty('cause', expect.any(SyntaxError));
  });

  it('reports an unsupported version before checking the rest of the report', () => {
    const text = readFixture('report-unknown-version.json');

    expect(parseSurvivorReport(text)).toEqual({ kind: 'unknownVersion', version: 3 });
  });

  it('reports a nonnumeric version as a malformed header', () => {
    const text = JSON.stringify({ ...versionTwoReport, version: '2' });
    const result = parseSurvivorReport(text);

    expect(result.kind).toBe('badShape');
    expect(result).toHaveProperty('cause.issues', [expect.objectContaining({ path: ['version'] })]);
  });

  it.each([-1, 0, 2.5, Number.MAX_SAFE_INTEGER + 1])(
    'reports invalid numeric version %s as a malformed header',
    (version) => {
      const text = JSON.stringify({ ...versionTwoReport, version });
      const result = parseSurvivorReport(text);

      expect(result.kind).toBe('badShape');

      expect(result).toHaveProperty('cause.issues', [
        expect.objectContaining({ path: ['version'] }),
      ]);
    },
  );

  it('preserves every saved field of a version 2 audit report', () => {
    const text = readFixture('report-v2.json');

    expect(parseSurvivorReport(text)).toEqual({ kind: 'report', report: versionTwoReport });
  });

  it('requires both end coordinates for version 2 survivors and audit kills', () => {
    const text = JSON.stringify(versionTwoReport, (key, value: unknown) => {
      if (key === 'endLine' || key === 'endColumn') {
        return undefined;
      }

      return value;
    });

    const result = parseSurvivorReport(text);

    const paths = [
      ['survivors', 0],
      ['falseSurvivors', 0],
      ['testsWithNoUniqueKill', 0, 'kills', 0],
    ];

    expect(result.kind).toBe('badShape');

    for (const path of paths) {
      expect(result).toHaveProperty(
        'cause.issues',
        expect.arrayContaining([
          expect.objectContaining({ path: [...path, 'endLine'] }),
          expect.objectContaining({ path: [...path, 'endColumn'] }),
        ]),
      );
    }
  });

  it('refuses version 1 survivors without end coordinates as an unsupported version', () => {
    const { endLine: _endLine, endColumn: _endColumn, ...withoutEnd } = survivor({});
    const report = { ...reportOf(), version: 1, survivors: [withoutEnd] };

    expect(parseSurvivorReport(JSON.stringify(report))).toEqual({
      kind: 'unknownVersion',
      version: 1,
    });
  });

  it('rejects unknown keys at every level of a version 2 report', () => {
    const text = readFixture('report-v2-bad-shape.json');
    const result = parseSurvivorReport(text);

    const paths = [
      [],
      ['survivors', 0],
      ['falseSurvivors', 0],
      ['totals'],
      ['testsWithNoUniqueKill', 0],
      ['testsWithNoUniqueKill', 0, 'kills', 0],
    ];

    expect(result.kind).toBe('badShape');

    for (const path of paths) {
      expect(result).toHaveProperty(
        'cause.issues',
        expect.arrayContaining([expect.objectContaining({ code: 'unrecognized_keys', path })]),
      );
    }
  });

  it('rejects negative and fractional version 2 totals', () => {
    const text = readFixture('report-v2-bad-shape.json');
    const result = parseSurvivorReport(text);

    expect(result.kind).toBe('badShape');

    expect(result).toHaveProperty(
      'cause.issues',
      expect.arrayContaining([
        expect.objectContaining({ code: 'too_small', path: ['totals', 'killed'] }),
        expect.objectContaining({ code: 'invalid_type', path: ['totals', 'survived'] }),
      ]),
    );
  });

  it.each([
    { scenario: 'zero mutants', totals: emptyVersionTwoTotals, path: ['totals', 'mutants'] },
    {
      scenario: 'only invalid mutants',
      totals: { ...emptyVersionTwoTotals, mutants: 1, invalid: 1 },
      path: ['totals', 'mutants'],
    },
    {
      scenario: 'more kills than mutants',
      totals: { ...versionTwoReport.totals, killed: 4 },
      path: ['totals'],
    },
  ])('rejects a version 2 survivors report with $scenario', ({ totals, path }) => {
    const { error: _error, ...fields } = versionTwoReport;
    const report = { ...fields, status: 'survivors', unmutated: [], totals };
    const result = parseSurvivorReport(JSON.stringify(report));

    expect(result.kind).toBe('badShape');
    expect(result).toHaveProperty('cause.issues', [expect.objectContaining({ path })]);
  });

  it('rejects an error message on a successful version 2 report', () => {
    const text = JSON.stringify({ ...versionTwoReport, status: 'survivors', unmutated: [] });

    expect(parseSurvivorReport(text)).toMatchObject({ kind: 'badShape' });
  });

  it('requires an error message when a version 2 report has error status', () => {
    const { error: _error, ...withoutError } = versionTwoReport;
    const text = JSON.stringify(withoutError);

    expect(parseSurvivorReport(text)).toMatchObject({ kind: 'badShape' });
  });

  it('requires the version 2 audit report to list tests with no unique kill', () => {
    const { testsWithNoUniqueKill: _tests, ...withoutTests } = versionTwoReport;
    const text = JSON.stringify(withoutTests);

    expect(parseSurvivorReport(text)).toMatchObject({ kind: 'badShape' });
  });

  it('rejects tests with no unique kill outside version 2 audit mode', () => {
    const text = JSON.stringify({ ...versionTwoReport, mode: 'changed' });

    expect(parseSurvivorReport(text)).toMatchObject({ kind: 'badShape' });
  });

  it('reads the empty file key Stryker uses for aggregate tests', () => {
    const report = {
      ...versionTwoReport,
      testsWithNoUniqueKill: [{ file: '', test: 'All tests', kills: [] }],
    };

    expect(parseSurvivorReport(JSON.stringify(report))).toEqual({ kind: 'report', report });
  });

  it.each([
    { status: 'survivors', overrides: {}, path: ['survivors'] },
    { status: 'nothing', overrides: {}, path: ['totals', 'mutants'] },
    {
      status: 'error',
      overrides: { mode: null, error: 'Unknown mode', survivors: versionTwoReport.survivors },
      path: ['mode'],
    },
  ])('rejects an inconsistent version 2 $status outcome', ({ status, overrides, path }) => {
    const { error: _error, testsWithNoUniqueKill: _tests, ...fields } = versionTwoReport;

    const report = {
      ...fields,
      mode: 'changed',
      status,
      survivors: [],
      falseSurvivors: [],
      unmutated: [],
      ...overrides,
    };

    const result = parseSurvivorReport(JSON.stringify(report));

    expect(result.kind).toBe('badShape');
    expect(result).toHaveProperty('cause.issues', [expect.objectContaining({ path })]);
  });

  it.each(['pass', 'survivors', 'nothing'] as const)(
    'reads a version 2 changed report with status %s',
    (status) => {
      const { error: _error, testsWithNoUniqueKill: _tests, ...fields } = versionTwoReport;
      const hasSurvivors = status === 'survivors';
      const survivors = hasSurvivors ? fields.survivors : [];
      const falseSurvivors = hasSurvivors ? fields.falseSurvivors : [];

      const totalsByStatus = {
        pass: { ...emptyVersionTwoTotals, mutants: 3, killed: 3 },
        survivors: fields.totals,
        nothing: emptyVersionTwoTotals,
      };

      const report = {
        ...fields,
        mode: 'changed',
        status,
        survivors,
        falseSurvivors,
        unmutated: [],
        totals: totalsByStatus[status],
      };

      expect(parseSurvivorReport(JSON.stringify(report))).toEqual({ kind: 'report', report });
    },
  );

  it.each(['survivors', 'falseSurvivors'] as const)(
    'reads a version 2 survivors report with only %s',
    (list) => {
      const { error: _error, ...fields } = versionTwoReport;

      const report = {
        ...fields,
        status: 'survivors',
        survivors: [],
        falseSurvivors: [],
        unmutated: [],
        [list]: fields[list],
      };

      expect(parseSurvivorReport(JSON.stringify(report))).toEqual({ kind: 'report', report });
    },
  );

  it('reads a version 2 error before the mode is known', () => {
    const { testsWithNoUniqueKill: _tests, ...fields } = versionTwoReport;

    const report = {
      ...fields,
      mode: null,
      survivors: [],
      falseSurvivors: [],
      unmutated: [],
      totals: emptyVersionTwoTotals,
    };

    expect(parseSurvivorReport(JSON.stringify(report))).toEqual({ kind: 'report', report });
  });

  it('rejects a version 2 pass report with no mode', () => {
    const { error: _error, testsWithNoUniqueKill: _tests, ...fields } = versionTwoReport;

    const text = JSON.stringify({
      ...fields,
      mode: null,
      status: 'pass',
      survivors: [],
      falseSurvivors: [],
      unmutated: [],
    });

    const result = parseSurvivorReport(text);

    expect(result.kind).toBe('badShape');
    expect(result).toHaveProperty('cause.issues', [expect.objectContaining({ path: ['mode'] })]);
  });
});

describe('rankSurvivors', () => {
  it('ranks the Koja fixture into High and Medium entries and Low per-file counts', () => {
    const ranked = rankSurvivors(fixtureReport(), []);

    expect(ranked.high.map(({ file, line }) => `${file}:${line}`)).toEqual([
      'src/kit/askPlan.ts:38',
      'src/kit/askPlan.ts:40',
      'src/kit/askPlan.ts:130',
      'src/kit/askPlan.ts:136',
    ]);

    expect(ranked.medium.map(({ file, line }) => `${file}:${line}`)).toEqual([
      'src/kit/askPlan.ts:94',
      'src/kit/askPlan.ts:116',
    ]);

    expect(lowCountsOf(ranked.low)).toEqual({
      'src/kit/askPlan.ts': 2,
      'src/kit/dialog.ts': 14,
      'src/kit/dialogPayload.ts': 1,
      'src/mods/koja-gallery/dialogs.ts': 40,
    });
  });

  it('keeps the covered and uncovered survivors of one line in one High entry', () => {
    const ranked = rankSurvivors(fixtureReport(), []);

    const mutatorsOfLine130 = ranked.high
      .find(({ line }) => line === 130)
      ?.survivors.map(({ mutator }) => mutator);

    const coveredOfLine136 = ranked.high
      .find(({ line }) => line === 136)
      ?.survivors.map(({ covered }) => covered);

    expect(mutatorsOfLine130).toEqual(['ConditionalExpression', 'BlockStatement']);
    expect(coveredOfLine136).toEqual([true, false]);
  });

  it('moves a low-weight literal to Low and a low-weight control-flow mutant from High to Medium', () => {
    const ranked = rankSurvivors(
      reportOf({
        survivors: [
          survivor({ file: 'low/a.ts', line: 1, mutator: 'StringLiteral', group: 'literal' }),
          survivor({
            file: 'low/b.ts',
            line: 2,
            mutator: 'ConditionalExpression',
            group: 'controlFlow',
          }),
          survivor({
            file: 'keep/c.ts',
            line: 3,
            mutator: 'ConditionalExpression',
            group: 'controlFlow',
          }),
        ],
      }),
      ['low/**'],
    );

    expect(ranked.high.map(({ file }) => file)).toEqual(['keep/c.ts']);
    expect(ranked.medium.map(({ file }) => file)).toEqual(['low/b.ts']);
    expect(ranked.low.map(({ file }) => file)).toEqual(['low/a.ts']);
  });

  it('ranks false survivors like survivors', () => {
    const ranked = rankSurvivors(
      reportOf({
        survivors: [],
        falseSurvivors: [
          survivor({
            file: 'src/a.ts',
            line: 4,
            mutator: 'EqualityOperator',
            group: 'controlFlow',
          }),
        ],
      }),
      [],
    );

    expect(ranked.high.map(({ file, line }) => `${file}:${line}`)).toEqual(['src/a.ts:4']);
  });

  it('groups survivors of different lines that share a function', () => {
    const ranked = rankSurvivors(
      reportOf({
        survivors: [
          survivor({
            file: 'src/a.ts',
            line: 12,
            function: 'isEven',
            mutator: 'EqualityOperator',
            group: 'controlFlow',
          }),
          survivor({
            file: 'src/a.ts',
            line: 10,
            function: 'isEven',
            mutator: 'ConditionalExpression',
            group: 'controlFlow',
          }),
        ],
      }),
      [],
    );

    expect(ranked.high).toHaveLength(1);
    expect(ranked.high[0]).toMatchObject({ file: 'src/a.ts', line: 10, function: 'isEven' });
    expect(ranked.high[0]?.survivors.map(({ line }) => line)).toEqual([10, 12]);
  });

  it('sorts entries by file and line and survivors by column', () => {
    const ranked = rankSurvivors(
      reportOf({
        survivors: [
          survivor({
            file: 'src/b.ts',
            line: 1,
            column: 5,
            group: 'value',
            mutator: 'ObjectLiteral',
          }),
          survivor({
            file: 'src/a.ts',
            line: 2,
            column: 9,
            group: 'value',
            mutator: 'ObjectLiteral',
          }),
          survivor({
            file: 'src/a.ts',
            line: 2,
            column: 1,
            group: 'value',
            mutator: 'ObjectLiteral',
          }),
          survivor({
            file: 'src/a.ts',
            line: 1,
            column: 4,
            group: 'value',
            mutator: 'ObjectLiteral',
          }),
        ],
      }),
      [],
    );

    expect(ranked.medium.map(({ file, line }) => `${file}:${line}`)).toEqual([
      'src/a.ts:1',
      'src/a.ts:2',
      'src/b.ts:1',
    ]);

    const columnsOfLine2 = ranked.medium
      .find(({ line }) => line === 2)
      ?.survivors.map(({ column }) => column);

    expect(columnsOfLine2).toEqual([1, 9]);
  });

  it('raises an entry to High when a later survivor of the line has the higher rank', () => {
    const ranked = rankSurvivors(
      reportOf({
        survivors: [
          survivor({ file: 'src/a.ts', line: 5, mutator: 'StringLiteral', group: 'literal' }),
          survivor({
            file: 'src/a.ts',
            line: 5,
            mutator: 'ConditionalExpression',
            group: 'controlFlow',
          }),
        ],
      }),
      [],
    );

    expect(ranked.high.map(({ file, line }) => `${file}:${line}`)).toEqual(['src/a.ts:5']);
  });

  it('sorts entries by file when a file that sorts first comes later in the report', () => {
    const ranked = rankSurvivors(
      reportOf({
        survivors: [
          survivor({ file: 'src/b.ts', line: 1, mutator: 'ObjectLiteral', group: 'value' }),
          survivor({ file: 'src/c.ts', line: 1, mutator: 'ObjectLiteral', group: 'value' }),
          survivor({ file: 'src/a.ts', line: 1, mutator: 'ObjectLiteral', group: 'value' }),
        ],
      }),
      [],
    );

    expect(ranked.medium.map(({ file }) => file)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('omits the function property for a survivor without a function', () => {
    const ranked = rankSurvivors(
      reportOf({
        survivors: [
          survivor({
            file: 'src/a.ts',
            line: 1,
            mutator: 'ConditionalExpression',
            group: 'controlFlow',
          }),
        ],
      }),
      [],
    );

    expect(Object.hasOwn(ranked.high[0] as object, 'function')).toBe(false);
  });
});
