import { describe, expect, it } from 'vitest';

import {
  buildMutationReport,
  failedMutationReport,
  groupOfMutator,
  mergeStrykerReports,
  withPlannedTests,
} from './mutationReport.ts';
import type { Mutant, MutationFacts, StrykerReport } from './mutationReport.ts';

const mutant = (fields: Partial<Mutant>): Mutant => ({
  mutatorName: 'Regex',
  replacement: '',
  status: 'Survived',
  location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
  ...fields,
});

const factsOf = (
  files: Record<string, Mutant[]>,
  fields: Partial<MutationFacts> = {},
): MutationFacts => {
  const fileEntries = Object.entries(files).map(
    ([path, mutants]): [string, { mutants: Mutant[] }] => [path, { mutants }],
  );

  const strykerFiles = Object.fromEntries(fileEntries);

  return {
    mode: 'changed',
    stryker: { files: strykerFiles },
    sources: {},
    unmutated: [],
    ...fields,
  };
};

const at = (line: number, column: number) => ({
  start: { line, column },
  end: { line, column: column + 1 },
});

describe('groupOfMutator', () => {
  it.each([
    ['ConditionalExpression', 'controlFlow'],
    ['EqualityOperator', 'controlFlow'],
    ['LogicalOperator', 'controlFlow'],
    ['BlockStatement', 'controlFlow'],
    ['OptionalChaining', 'controlFlow'],
    ['StringLiteral', 'literal'],
    ['BooleanLiteral', 'literal'],
    ['ArithmeticOperator', 'value'],
    ['AnUnknownMutator', 'value'],
  ])('maps %s to %s', (mutator, group) => {
    expect(groupOfMutator(mutator)).toBe(group);
  });
});

describe('buildMutationReport', () => {
  it.each([
    {
      name: 'a cap that leaves a file unmutated',
      facts: factsOf({ 'src/a.ts': [mutant({ status: 'Killed' })] }, { unmutated: ['src/b.ts'] }),
      status: 'error',
      exitCode: 1,
      unmutated: ['src/b.ts'],
    },
    {
      name: 'a cap that leaves two files unmutated in audit mode',
      facts: factsOf(
        {},
        { mode: 'audit', stryker: undefined, unmutated: ['src/a.ts', 'src/b.ts'] },
      ),
      status: 'error',
      exitCode: 1,
      unmutated: ['src/a.ts', 'src/b.ts'],
    },
    {
      name: 'a failed run',
      facts: factsOf({}, { stryker: undefined, error: 'Stryker failed' }),
      status: 'error',
      exitCode: 1,
      unmutated: [],
    },
    {
      name: 'no Stryker run',
      facts: factsOf({}, { stryker: undefined }),
      status: 'nothing',
      exitCode: 0,
      unmutated: [],
    },
    {
      name: 'a run with no mutant',
      facts: factsOf({ 'src/a.ts': [mutant({ status: 'Ignored' })] }),
      status: 'nothing',
      exitCode: 0,
      unmutated: [],
    },
    {
      name: 'only invalid mutants',
      facts: factsOf({
        'src/a.ts': [mutant({ status: 'CompileError' }), mutant({ status: 'RuntimeError' })],
      }),
      status: 'error',
      exitCode: 1,
      unmutated: [],
    },
    {
      name: 'killed mutants and an invalid one',
      facts: factsOf({
        'src/a.ts': [mutant({ status: 'Killed' }), mutant({ status: 'CompileError' })],
      }),
      status: 'pass',
      exitCode: 0,
      unmutated: [],
    },
    {
      name: 'a survivor in changed mode',
      facts: factsOf({ 'src/a.ts': [mutant({})] }),
      status: 'survivors',
      exitCode: 0,
      unmutated: [],
    },
    {
      name: 'an uncovered mutant in changed mode',
      facts: factsOf({ 'src/a.ts': [mutant({ status: 'NoCoverage' })] }),
      status: 'survivors',
      exitCode: 0,
      unmutated: [],
    },
    {
      name: 'a survivor in audit mode',
      facts: factsOf({ 'src/a.ts': [mutant({})] }, { mode: 'audit' }),
      status: 'survivors',
      exitCode: 0,
      unmutated: [],
    },
  ])('gives $status and exit $exitCode for $name', ({ facts, status, exitCode, unmutated }) => {
    const result = buildMutationReport(facts);

    expect(result.report.status).toBe(status);
    expect(result.exitCode).toBe(exitCode);
    expect(result.report.unmutated).toEqual(unmutated);
  });

  it('lists each unmutated file and keeps the survivors of the files that ran', () => {
    const facts = factsOf({ 'src/a.ts': [mutant({})] }, { unmutated: ['src/b.ts', 'src/c.ts'] });

    const { report, exitCode } = buildMutationReport(facts);

    expect(exitCode).toBe(1);
    expect(report.unmutated).toEqual(['src/b.ts', 'src/c.ts']);
    expect(report.survivors).toHaveLength(1);
  });

  it('lists audit survivors with file, line, mutator, original, and replacement', () => {
    const source = 'one\nconst pattern = /a=[^=]+/;\n';

    const facts = factsOf(
      {
        'src/a.ts': [
          mutant({
            replacement: '/a=[^=]/',
            location: { start: { line: 2, column: 17 }, end: { line: 2, column: 26 } },
          }),
        ],
      },
      { mode: 'audit', sources: { 'src/a.ts': source } },
    );

    const { report, exitCode } = buildMutationReport(facts);

    expect(exitCode).toBe(0);

    expect(report.survivors).toEqual([
      {
        file: 'src/a.ts',
        line: 2,
        column: 17,
        endLine: 2,
        endColumn: 26,
        mutator: 'Regex',
        group: 'value',
        original: '/a=[^=]+/',
        replacement: '/a=[^=]/',
        covered: true,
      },
    ]);
  });

  it('marks an uncovered survivor', () => {
    const facts = factsOf({ 'src/a.ts': [mutant({ status: 'NoCoverage', replacement: 'x' })] });

    expect(buildMutationReport(facts).report.survivors[0]?.covered).toBe(false);
  });

  it('joins a multi-line original and cuts a long one', () => {
    const source = `foo(\n  bar,\n${'z'.repeat(100)})`;

    const facts = factsOf(
      {
        'src/a.ts': [
          mutant({
            mutatorName: 'BlockStatement',
            replacement: '{}',
            location: { start: { line: 1, column: 1 }, end: { line: 3, column: 102 } },
          }),
        ],
      },
      { sources: { 'src/a.ts': source } },
    );

    expect(buildMutationReport(facts).report.survivors[0]?.original).toBe(
      `foo( bar, ${'z'.repeat(70)}...`,
    );
  });

  it('sorts survivors by path, line, and column and counts every status', () => {
    const facts = factsOf({
      'src/b.ts': [mutant({ status: 'Killed' }), mutant({ replacement: 'q' })],
      'src/a.ts': [
        mutant({ location: at(9, 1) }),
        mutant({ location: at(3, 5) }),
        mutant({ location: at(3, 1) }),
        mutant({ status: 'Timeout' }),
        mutant({ status: 'Ignored' }),
        mutant({ status: 'RuntimeError' }),
        mutant({ status: 'NoCoverage', location: at(4, 1) }),
      ],
    });

    const { report } = buildMutationReport(facts);

    expect(report.survivors.map(({ file, line, column }) => `${file}:${line}:${column}`)).toEqual([
      'src/a.ts:3:1',
      'src/a.ts:3:5',
      'src/a.ts:4:1',
      'src/a.ts:9:1',
      'src/b.ts:1:1',
    ]);

    expect(report.totals).toEqual({
      mutants: 8,
      killed: 1,
      survived: 4,
      noCoverage: 1,
      timeout: 1,
      invalid: 1,
      falseSurvived: 0,
    });
  });
});

const withTestCount = (facts: MutationFacts, count: number): MutationFacts => ({
  ...facts,
  stryker: {
    files: {},
    ...facts.stryker,
    config: { testRunner: 'vitest', ...facts.stryker?.config },
    testFiles: {
      'a.test.ts': {
        tests: Array.from({ length: count }, (_, index) => ({ id: `${index}`, name: `t${index}` })),
      },
    },
  },
});

describe('buildMutationReport with false survivors', () => {
  it('keeps an unrelated absolute path outside the test run invalid', () => {
    const failure = mutant({
      static: true,
      status: 'RuntimeError',
      statusReason: 'An error occurred outside of a test run: /sandbox/worker.ts: crashed',
    });

    const facts = withTestCount(factsOf({ 'src/a.ts': [failure] }), 1);

    const { report, exitCode } = buildMutationReport(facts);

    expect(exitCode).toBe(1);
    expect(report.totals.invalid).toBe(1);
    expect(report.falseSurvivors).toEqual([]);
  });

  it('separates a Vitest collection failure from other runtime errors', () => {
    const failure = mutant({
      static: true,
      status: 'RuntimeError',
      statusReason: 'An error occurred outside of a test run: /sandbox/a.test.ts: bad limit',
    });

    const error = mutant({ static: true, status: 'RuntimeError', statusReason: 'worker crashed' });
    const facts = withTestCount(factsOf({ 'src/a.ts': [failure, error] }), 1);

    const { report } = buildMutationReport(facts);

    expect(report.status).toBe('survivors');
    expect(report.totals).toMatchObject({ invalid: 1, survived: 0, falseSurvived: 1 });
    expect(report.falseSurvivors).toHaveLength(1);
    expect(report.survivors).toEqual([]);
  });

  it('recognizes Windows collection paths and leaves unrelated diagnostics invalid', () => {
    const prefix = 'An error occurred outside of a test run: ';

    const reasons = [
      prefix + 'C:\\src\\a.test.ts: failed',
      'other ' + prefix + '/a.ts: failed',
      prefix + 'C:relative',
    ];

    const errors = reasons.map((statusReason) =>
      mutant({ status: 'RuntimeError', static: true, statusReason }),
    );

    const facts = withTestCount(factsOf({ 'src/math.ts': errors }), 1);

    expect(buildMutationReport(facts).report.totals).toMatchObject({
      falseSurvived: 1,
      invalid: 2,
    });
  });

  it('lists a static survivor that ran fewer tests than the report holds apart', () => {
    const facts = withTestCount(
      factsOf({ 'src/a.ts': [mutant({ static: true, testsCompleted: 0 })] }),
      3,
    );

    const { report, exitCode } = buildMutationReport(facts);

    expect(report.survivors).toEqual([]);
    expect(report.falseSurvivors).toHaveLength(1);
    expect(report.totals).toMatchObject({ mutants: 1, survived: 0, falseSurvived: 1 });
    expect(report.status).toBe('survivors');
    expect(exitCode).toBe(0);
  });

  it('keeps a false survivor from changing the status of an audit', () => {
    const base = withTestCount(
      factsOf({ 'src/a.ts': [mutant({ static: true, testsCompleted: 0 })] }),
      3,
    );

    const { report, exitCode } = buildMutationReport({ ...base, mode: 'audit' });

    expect(report.falseSurvivors).toHaveLength(1);
    expect(report.status).toBe('survivors');
    expect(exitCode).toBe(0);
  });

  it.each([
    { testsCompleted: 2, survivors: 1, falseSurvivors: 0 },
    { testsCompleted: 0, survivors: 0, falseSurvivors: 1 },
  ])(
    'plans only the covering tests of a static survivor with ignoreStatic ($testsCompleted completed)',
    ({ testsCompleted, survivors, falseSurvivors }) => {
      const base = factsOf({
        'src/a.ts': [mutant({ static: true, coveredBy: ['1', '2'], testsCompleted })],
      });

      const facts = withTestCount(base, 5);

      facts.stryker = {
        ...facts.stryker,
        files: facts.stryker?.files ?? {},
        config: { ignoreStatic: true, testRunner: 'vitest' },
      };

      const { report } = buildMutationReport(facts);

      expect(report.survivors).toHaveLength(survivors);
      expect(report.falseSurvivors).toHaveLength(falseSurvivors);
    },
  );

  it('keeps a static survivor that ran every test as a survivor', () => {
    const facts = withTestCount(
      factsOf({ 'src/a.ts': [mutant({ static: true, testsCompleted: 3 })] }),
      3,
    );

    const { report } = buildMutationReport(facts);

    expect(report.survivors).toHaveLength(1);
    expect(report.falseSurvivors).toEqual([]);
    expect(report.totals.falseSurvived).toBe(0);
  });

  it('keeps a non-static survivor with a low test count as a survivor', () => {
    const facts = withTestCount(
      factsOf({ 'src/a.ts': [mutant({ static: false, testsCompleted: 0 })] }),
      3,
    );

    const { report } = buildMutationReport(facts);

    expect(report.survivors).toHaveLength(1);
    expect(report.falseSurvivors).toEqual([]);
  });

  it('keeps a static survivor of the Bun runner as a survivor', () => {
    const base = withTestCount(
      factsOf({ 'src/a.ts': [mutant({ static: true, testsCompleted: 0 })] }),
      3,
    );

    const facts = {
      ...base,
      stryker: { files: {}, ...base.stryker, config: { testRunner: 'bun' } },
    };

    const { report } = buildMutationReport(facts);

    expect(report.survivors).toHaveLength(1);
    expect(report.falseSurvivors).toEqual([]);
    expect(report.totals).toMatchObject({ survived: 1, falseSurvived: 0 });
  });

  it('keeps a static survivor when the report has no test files', () => {
    const facts = factsOf({ 'src/a.ts': [mutant({ static: true, testsCompleted: 0 })] });

    const { report } = buildMutationReport(facts);

    expect(report.survivors).toHaveLength(1);
    expect(report.falseSurvivors).toEqual([]);
  });

  it('keeps a static NoCoverage mutant as a survivor', () => {
    const facts = withTestCount(
      factsOf({ 'src/a.ts': [mutant({ status: 'NoCoverage', static: true, testsCompleted: 0 })] }),
      3,
    );

    const { report } = buildMutationReport(facts);

    expect(report.survivors).toHaveLength(1);
    expect(report.falseSurvivors).toEqual([]);
  });

  it('lists false survivors when the run failed', () => {
    const facts = withTestCount(
      factsOf({ 'src/a.ts': [mutant({ static: true, testsCompleted: 0 })] }, { error: 'boom' }),
      3,
    );

    const { report } = buildMutationReport(facts);

    expect(report.status).toBe('error');
    expect(report.falseSurvivors).toHaveLength(1);
  });
});

const staticRunOf = (path: string): StrykerReport => ({
  config: { testRunner: 'vitest' },
  files: { [path]: { mutants: [mutant({ static: true, testsCompleted: 1 })] } },
  testFiles: { [`${path}.test.ts`]: { tests: [{ id: '0', name: 'only test' }] } },
});

describe('buildMutationReport with merged runs', () => {
  it('compares a static survivor with the tests of its own run', () => {
    const merged = mergeStrykerReports([
      withPlannedTests(staticRunOf('a/a.ts')),
      withPlannedTests(staticRunOf('b/b.ts')),
    ]);

    const { report, exitCode } = buildMutationReport({
      mode: 'changed',
      stryker: merged,
      sources: {},
      unmutated: [],
    });

    expect(report.survivors).toHaveLength(2);
    expect(report.falseSurvivors).toEqual([]);
    expect(exitCode).toBe(0);
  });

  it('records the covering tests of a run on its static mutants', () => {
    const run = staticRunOf('a/a.ts');

    expect(withPlannedTests(run).files['a/a.ts']?.mutants[0]?.plannedTests).toBe(1);
  });

  it.each([
    { related: true, survivors: 1, falseSurvivors: 0 },
    { related: false, survivors: 0, falseSurvivors: 1 },
  ])(
    'reports a Vitest static survivor as $survivors survivor with vitest.related $related',
    ({ related, survivors, falseSurvivors }) => {
      const run = staticRunOf('a/a.ts');
      const facts = withTestCount(factsOf({}), 3);

      facts.stryker = {
        ...run,
        testFiles: facts.stryker?.testFiles ?? {},
        config: { testRunner: 'vitest', vitest: { related } },
      };

      const { report } = buildMutationReport(facts);

      expect(report.survivors).toHaveLength(survivors);
      expect(report.falseSurvivors).toHaveLength(falseSurvivors);
    },
  );
});

describe('buildMutationReport with a failed run', () => {
  it('keeps the error text in the report', () => {
    const { report } = buildMutationReport(
      factsOf({}, { stryker: undefined, error: 'Stryker exited with status 3.' }),
    );

    expect(report.error).toBe('Stryker exited with status 3.');
  });

  it('gives an error with the file count when files are unmutated', () => {
    const { report } = buildMutationReport(factsOf({}, { unmutated: ['src/a.ts'] }));

    expect(report.error).toContain('1 file(s)');
  });
});

const killedBy = (...ids: string[]) => ({ status: 'Killed' as const, killedBy: ids });

const auditFacts = (mutants: Mutant[], tests: { id: string; name: string }[]): MutationFacts => ({
  mode: 'audit',
  stryker: {
    files: { 'src/a.ts': { mutants } },
    testFiles: { 'src/a.test.ts': { tests } },
  },
  sources: {},
  unmutated: [],
});

const twoMutants = (first: Partial<Mutant>, second: Partial<Mutant>) => [
  mutant({ ...first, location: at(1, 1), replacement: 'x' }),
  mutant({ ...second, location: at(2, 1), replacement: 'y' }),
];

describe('buildMutationReport with tests that have no unique kill', () => {
  it('lists two tests that kill the same mutants and exits 0', () => {
    const facts = auditFacts(twoMutants(killedBy('0', '1'), killedBy('0', '1')), [
      { id: '0', name: 'first' },
      { id: '1', name: 'second' },
    ]);

    const { report, exitCode } = buildMutationReport(facts);

    const kills = [
      {
        file: 'src/a.ts',
        line: 1,
        column: 1,
        endLine: 1,
        endColumn: 2,
        mutator: 'Regex',
        group: 'value',
        original: '',
        replacement: 'x',
      },
      {
        file: 'src/a.ts',
        line: 2,
        column: 1,
        endLine: 2,
        endColumn: 2,
        mutator: 'Regex',
        group: 'value',
        original: '',
        replacement: 'y',
      },
    ];

    expect(exitCode).toBe(0);

    expect(report.testsWithNoUniqueKill).toEqual([
      { file: 'src/a.test.ts', test: 'first', kills },
      { file: 'src/a.test.ts', test: 'second', kills },
    ]);
  });

  it('leaves out a test that alone kills a mutant and lists a test that kills nothing', () => {
    const facts = auditFacts(twoMutants(killedBy('0'), killedBy('0', '1')), [
      { id: '0', name: 'unique' },
      { id: '1', name: 'shared' },
      { id: '2', name: 'idle' },
    ]);

    const { report } = buildMutationReport(facts);

    expect(report.testsWithNoUniqueKill?.map(({ test }) => test)).toEqual(['idle', 'shared']);
    expect(report.testsWithNoUniqueKill?.find(({ test }) => test === 'idle')?.kills).toEqual([]);
  });

  it('sorts the list by test file before test name', () => {
    const facts = auditFacts([], []);

    facts.stryker = {
      files: {},
      testFiles: {
        'src/b.test.ts': { tests: [{ id: '0', name: 'alpha' }] },
        'src/a.test.ts': { tests: [{ id: '1', name: 'beta' }] },
      },
    };

    const { report } = buildMutationReport(facts);

    expect(report.testsWithNoUniqueKill?.map(({ file }) => file)).toEqual([
      'src/a.test.ts',
      'src/b.test.ts',
    ]);
  });

  it('ignores a killed mutant with no killedBy', () => {
    const facts = auditFacts([mutant({ status: 'Killed' })], [{ id: '0', name: 'idle' }]);

    const { report } = buildMutationReport(facts);

    expect(report.testsWithNoUniqueKill).toEqual([
      { file: 'src/a.test.ts', test: 'idle', kills: [] },
    ]);
  });

  it('has no list in changed mode', () => {
    const facts = {
      ...auditFacts(
        [killedBy('0')].map((fields) => mutant(fields)),
        [],
      ),
      mode: 'changed' as const,
    };

    const { report } = buildMutationReport(facts);

    expect('testsWithNoUniqueKill' in report).toBe(false);
  });

  it('gives an empty list when Stryker did not run in audit mode', () => {
    const { report } = buildMutationReport({ ...auditFacts([], []), stryker: undefined });

    expect(report.testsWithNoUniqueKill).toEqual([]);
    expect(failedMutationReport('audit', 'bad').testsWithNoUniqueKill).toEqual([]);
    expect('testsWithNoUniqueKill' in failedMutationReport(null, 'bad')).toBe(false);
  });
});

describe('failedMutationReport', () => {
  it('reports the error with no mode when none was chosen', () => {
    const report = failedMutationReport(null, 'bad usage');

    expect(report).toMatchObject({
      mode: null,
      status: 'error',
      error: 'bad usage',
      falseSurvivors: [],
    });

    expect(report.totals.falseSurvived).toBe(0);
  });
});

const killedRunOf = (path: string, testFile: string, id: string): StrykerReport => ({
  config: { testRunner: 'vitest' },
  files: { [path]: { mutants: [mutant({ status: 'Killed', coveredBy: [id], killedBy: [id] })] } },
  testFiles: { [testFile]: { tests: [{ id, name: `test ${testFile}` }] } },
});

describe('mergeStrykerReports', () => {
  it('keeps every file and test file and gives the ids of each run a prefix', () => {
    const merged = mergeStrykerReports([
      killedRunOf('a.ts', 'a.test.ts', '0'),
      killedRunOf('b.ts', 'b.test.ts', '0'),
    ]);

    expect(Object.keys(merged.files)).toEqual(['a.ts', 'b.ts']);

    expect(merged.files['b.ts']?.mutants[0]).toMatchObject({
      coveredBy: ['1:0'],
      killedBy: ['1:0'],
    });

    expect(merged.testFiles?.['a.test.ts']?.tests).toEqual([{ id: '0:0', name: 'test a.test.ts' }]);
    expect(merged.config).toEqual({ testRunner: 'vitest' });
  });

  it('leaves the ids of a single report as they are', () => {
    const merged = mergeStrykerReports([killedRunOf('a.ts', 'a.test.ts', '7')]);

    expect(merged.files['a.ts']?.mutants[0]).toMatchObject({ coveredBy: ['7'], killedBy: ['7'] });
  });
});
