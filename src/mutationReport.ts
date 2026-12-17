import { z } from 'zod';

import { reportVersion } from './survivorReport.ts';
import type { MutantGroup, SharedSurvivor, SharedSurvivorReport } from './survivorReport.ts';

export type MutationMode = NonNullable<SharedSurvivorReport['mode']>;

interface MutantLocation {
  start: { line: number; column: number };
  end: { line: number; column: number };
}

type Survivor = SharedSurvivor & { covered: boolean };
type TestWithNoUniqueKill = NonNullable<SharedSurvivorReport['testsWithNoUniqueKill']>[number];
type Kill = TestWithNoUniqueKill['kills'][number];
type Totals = SharedSurvivorReport['totals'];

type WithKnownCoverage<Report extends SharedSurvivorReport> = {
  [Field in keyof Report]: Field extends 'survivors' | 'falseSurvivors'
    ? Survivor[]
    : Report[Field];
};

export type MutationOutcome = WithKnownCoverage<SharedSurvivorReport>;

export interface MutationFacts {
  mode: MutationMode;
  // Undefined when Stryker did not run.
  stryker?: StrykerReport | undefined;
  hadCurrentSurvivors?: boolean;
  sources: Record<string, string>;
  unmutated: string[];
  // Set when the run failed before it produced a report.
  error?: string;
}

const mutantStatuses = [
  'Killed',
  'Survived',
  'NoCoverage',
  'Timeout',
  'CompileError',
  'RuntimeError',
  'Ignored',
] as const;

export type MutantStatus = (typeof mutantStatuses)[number];

const completedTestCount = z
  .number()
  .int()
  .nonnegative({ error: 'testsCompleted must be a non-negative integer' });

const mutantSchema = z.looseObject({
  mutatorName: z.string(),
  replacement: z.string(),
  statusReason: z.optional(z.string()),
  status: z.enum(mutantStatuses, {
    error: ({ input }) => `unknown mutant status ${JSON.stringify(input)}`,
  }),
  location: z.object({
    start: z.object({ line: z.number(), column: z.number() }),
    end: z.object({ line: z.number(), column: z.number() }),
  }),
  static: z.optional(z.boolean({ error: 'static must be a boolean' })),
  coveredBy: z.optional(
    z.array(z.string({ error: 'coveredBy must be a list of test ids' }), {
      error: 'coveredBy must be a list of test ids',
    }),
  ),
  killedBy: z.optional(
    z.array(z.string({ error: 'killedBy must be a list of test ids' }), {
      error: 'killedBy must be a list of test ids',
    }),
  ),
  testsCompleted: z.optional(completedTestCount),
});

export type Mutant = z.infer<typeof mutantSchema> & { plannedTests?: number };

export const strykerReportSchema = z.looseObject({
  config: z.optional(
    z.looseObject({
      ignoreStatic: z.optional(z.boolean()),
      testRunner: z.optional(z.string()),
      vitest: z.optional(z.looseObject({ related: z.optional(z.boolean()) })),
    }),
  ),
  files: z.record(z.string(), z.looseObject({ mutants: z.array(mutantSchema) })),
  testFiles: z.optional(
    z.record(
      z.string(),
      z.looseObject({ tests: z.array(z.looseObject({ id: z.string(), name: z.string() })) }),
    ),
  ),
});

export type StrykerReport = z.infer<typeof strykerReportSchema>;

const controlFlowMutators = new Set([
  'ConditionalExpression',
  'EqualityOperator',
  'LogicalOperator',
  'BlockStatement',
  'OptionalChaining',
]);

const literalMutators = new Set(['StringLiteral', 'BooleanLiteral']);

export const groupOfMutator = (mutatorName: string): MutantGroup => {
  if (controlFlowMutators.has(mutatorName)) {
    return 'controlFlow';
  }

  if (literalMutators.has(mutatorName)) {
    return 'literal';
  }

  return 'value';
};

const prefixedIds = (mutant: Mutant, prefixed: (id: string) => string): Mutant => {
  const { coveredBy, killedBy, ...rest } = mutant;

  return {
    ...rest,
    ...(coveredBy === undefined ? {} : { coveredBy: coveredBy.map(prefixed) }),
    ...(killedBy === undefined ? {} : { killedBy: killedBy.map(prefixed) }),
  };
};

// Joins the reports of several Stryker runs. Test ids restart in each run, so with more than one
// report each id gets the index of its run as a prefix.
export const mergeStrykerReports = (reports: readonly StrykerReport[]): StrykerReport => {
  const merged: StrykerReport = { files: {} };

  for (const [index, report] of reports.entries()) {
    const prefixed = (id: string) => (reports.length > 1 ? `${index}:${id}` : id);

    for (const [path, file] of Object.entries(report.files)) {
      merged.files[path] = {
        ...file,
        mutants: file.mutants.map((mutant) => prefixedIds(mutant, prefixed)),
      };
    }

    for (const [path, { tests }] of Object.entries(report.testFiles ?? {})) {
      const renamed = tests.map(({ id, name }) => ({ id: prefixed(id), name }));

      merged.testFiles = { ...merged.testFiles, [path]: { tests: renamed } };
    }

    if (merged.config === undefined && report.config !== undefined) {
      merged.config = report.config;
    }
  }

  return merged;
};

const maxSnippetLength = 80;

const emptyTotals: Totals = {
  mutants: 0,
  killed: 0,
  survived: 0,
  noCoverage: 0,
  timeout: 0,
  invalid: 0,
  falseSurvived: 0,
};

const squash = (text: string) => {
  const flat = text.replaceAll(/\s+/g, ' ').trim();

  return flat.length > maxSnippetLength ? `${flat.slice(0, maxSnippetLength)}...` : flat;
};

// Stryker counts lines and columns from 1; the end column is exclusive.
const originalText = (source: string, { start, end }: MutantLocation) => {
  const lines = source.split('\n');

  if (start.line === end.line) {
    return (lines[start.line - 1] ?? '').slice(start.column - 1, end.column - 1);
  }

  const first = (lines[start.line - 1] ?? '').slice(start.column - 1);
  const middle = lines.slice(start.line, end.line - 1);
  const last = (lines[end.line - 1] ?? '').slice(0, end.column - 1);

  return [first, ...middle, last].join('\n');
};

export const isSurvivor = ({ status }: Mutant): boolean =>
  status === 'Survived' || status === 'NoCoverage';

const testCountOf = (report: StrykerReport | undefined) =>
  Object.values(report?.testFiles ?? {}).reduce((sum, { tests }) => sum + tests.length, 0);

// With ignoreStatic, Stryker runs a static mutant against only the tests that cover it.
const plannedCountOf = (report: StrykerReport | undefined) => {
  const testCount = testCountOf(report);
  const ignoresStatic = report?.config?.ignoreStatic === true;

  return (mutant: Mutant) => (ignoresStatic ? (mutant.coveredBy?.length ?? 0) : testCount);
};

// Records on each mutant the tests its own run planned, because merging reports adds up the test
// lists of every run. It edits the report it is given.
export const withPlannedTests = (report: StrykerReport): StrykerReport => {
  const plannedCount = plannedCountOf(report);

  for (const { mutants } of Object.values(report.files)) {
    for (const mutant of mutants) {
      mutant.plannedTests = plannedCount(mutant);
    }
  }

  return report;
};

export const collectionFailure = (
  report: StrykerReport | undefined,
  mutant: Mutant,
): string | undefined => {
  if (
    mutant.status !== 'RuntimeError' ||
    mutant.static !== true ||
    report?.config?.testRunner !== 'vitest'
  ) {
    return undefined;
  }

  const reason = mutant.statusReason?.replaceAll('\\', '/') ?? '';

  const [, path, message] =
    /^An error occurred outside of a test run: ((?:\/|[A-Za-z]:\/).+?): (.+)$/s.exec(reason) ?? [];

  if (path === undefined) {
    return undefined;
  }

  const files = Object.keys(report.testFiles ?? {});
  const relative = path.replace(/^.*\/sandbox-[^/]+\//, '');

  const file = files.find((name) =>
    relative === path ? path.endsWith('/' + name) : relative === name,
  );

  if (file === undefined) {
    return undefined;
  }

  return file + ': ' + message;
};

// Vitest can report a collection failure explicitly or count fewer completed tests.
// With related tests, a smaller count alone proves nothing.
export const falseSurvivorTest = (
  report: StrykerReport | undefined,
): ((mutant: Mutant) => boolean) => {
  const plannedCount = plannedCountOf(report);

  return (mutant: Mutant) => {
    if (report?.config?.testRunner !== 'vitest' || mutant.static !== true) {
      return false;
    }

    if (mutant.status === 'RuntimeError') {
      return collectionFailure(report, mutant) !== undefined;
    }

    if (report.config.vitest?.related === true || mutant.status !== 'Survived') {
      return false;
    }

    const planned = mutant.plannedTests ?? plannedCount(mutant);

    return mutant.testsCompleted !== undefined && mutant.testsCompleted < planned;
  };
};

const survivorOf = (file: string, mutant: Mutant, source: string): Survivor => ({
  file,
  line: mutant.location.start.line,
  column: mutant.location.start.column,
  endLine: mutant.location.end.line,
  endColumn: mutant.location.end.column,
  mutator: mutant.mutatorName,
  group: groupOfMutator(mutant.mutatorName),
  original: squash(originalText(source, mutant.location)),
  replacement: squash(mutant.replacement),
  covered: mutant.status !== 'NoCoverage',
});

const bySurvivorPosition = (left: Kill, right: Kill) => {
  if (left.file !== right.file) {
    return left.file < right.file ? -1 : 1;
  }

  return left.line - right.line || left.column - right.column;
};

const killOf = (file: string, mutant: Mutant, source: string): Kill => {
  const { covered: _covered, ...kill } = survivorOf(file, mutant, source);

  return kill;
};

const byTestPosition = (left: TestWithNoUniqueKill, right: TestWithNoUniqueKill) => {
  if (left.file !== right.file) {
    return left.file < right.file ? -1 : 1;
  }

  if (left.test === right.test) {
    return 0;
  }

  return left.test < right.test ? -1 : 1;
};

// A test has a unique kill when it alone is in the killedBy list of a Killed mutant.
const testsWithNoUniqueKillOf = (
  report: StrykerReport,
  sources: Record<string, string>,
): TestWithNoUniqueKill[] => {
  const killed = Object.entries(report.files).flatMap(([file, { mutants }]) =>
    mutants
      .filter(({ status, killedBy }) => status === 'Killed' && (killedBy?.length ?? 0) > 0)
      .map((mutant) => ({ mutant, kill: killOf(file, mutant, sources[file] ?? '') })),
  );

  const entries = Object.entries(report.testFiles ?? {}).flatMap(([file, { tests }]) =>
    tests.map(({ id, name }) => ({
      file,
      test: name,
      kills: killed
        .filter(({ mutant }) => mutant.killedBy?.includes(id) === true)
        .map(({ kill }) => kill)
        .toSorted(bySurvivorPosition),
      isUnique: killed.some(
        ({ mutant }) => mutant.killedBy?.length === 1 && mutant.killedBy[0] === id,
      ),
    })),
  );

  return entries
    .filter(({ isUnique }) => !isUnique)
    .map(({ file, test, kills }) => ({ file, test, kills }))
    .toSorted(byTestPosition);
};

const totalsOf = (mutants: Mutant[], isFalseSurvivor: (mutant: Mutant) => boolean): Totals => {
  const scored = mutants.filter((mutant) => !isFalseSurvivor(mutant));

  const count = (...statuses: MutantStatus[]) =>
    scored.filter(({ status }) => statuses.includes(status)).length;

  const falseSurvived = mutants.length - scored.length;

  return {
    mutants: mutants.filter(({ status }) => status !== 'Ignored').length,
    killed: count('Killed'),
    survived: count('Survived'),
    noCoverage: count('NoCoverage'),
    timeout: count('Timeout'),
    invalid: count('CompileError', 'RuntimeError'),
    falseSurvived,
  };
};

const auditList = (facts: MutationFacts) =>
  facts.stryker === undefined ? [] : testsWithNoUniqueKillOf(facts.stryker, facts.sources);

const unmutatedMessage = (unmutated: string[]) =>
  `${unmutated.length} file(s) were not mutated: the mutant cap left them out, or Stryker selected none of their mutants.`;

const survivorsStatus = () => ({
  status: 'survivors' as const,
  exitCode: 0,
});

// Decides the status and exit code from the facts of one run.
export const buildMutationReport = (
  facts: MutationFacts,
): { report: MutationOutcome; exitCode: number } => {
  const isFalseSurvivor = falseSurvivorTest(facts.stryker);
  const files = Object.entries(facts.stryker?.files ?? {});
  const mutants = files.flatMap(([, file]) => file.mutants);
  const totals = facts.stryker === undefined ? emptyTotals : totalsOf(mutants, isFalseSurvivor);

  const survivorsWhere = (keep: (mutant: Mutant) => boolean) =>
    files
      .flatMap(([file, { mutants: fileMutants }]) =>
        fileMutants
          .filter(keep)
          .map((mutant) => survivorOf(file, mutant, facts.sources[file] ?? '')),
      )
      .toSorted(bySurvivorPosition);

  const survivors = survivorsWhere((mutant) => isSurvivor(mutant) && !isFalseSurvivor(mutant));
  const falseSurvivors = survivorsWhere(isFalseSurvivor);

  const report = {
    version: reportVersion,
    mode: facts.mode,
    survivors,
    falseSurvivors,
    unmutated: facts.unmutated,
    totals,
    ...(facts.mode === 'audit' ? { testsWithNoUniqueKill: auditList(facts) } : {}),
  } satisfies Omit<MutationOutcome, 'status' | 'error'>;

  if (facts.error !== undefined) {
    return {
      report: { ...report, status: 'error', error: facts.error },
      exitCode: 1,
    };
  }

  if (facts.unmutated.length > 0) {
    const error = unmutatedMessage(facts.unmutated);

    return {
      report: { ...report, status: 'error', error },
      exitCode: 1,
    };
  }

  if (totals.mutants === 0) {
    return { report: { ...report, status: 'nothing' }, exitCode: 0 };
  }

  if (totals.invalid === totals.mutants && facts.hadCurrentSurvivors !== true) {
    const error = 'Every mutant failed to compile or run.';

    return {
      report: { ...report, status: 'error', error },
      exitCode: 1,
    };
  }

  if (survivors.length + falseSurvivors.length > 0) {
    const { status, exitCode } = survivorsStatus();

    return { report: { ...report, status }, exitCode };
  }

  return { report: { ...report, status: 'pass' }, exitCode: 0 };
};

// A run that failed before it chose a mode or counted mutants.
export const failedMutationReport = (
  mode: MutationMode | null,
  error: string,
): MutationOutcome => ({
  version: reportVersion,
  mode,
  status: 'error',
  error,
  survivors: [],
  falseSurvivors: [],
  unmutated: [],
  totals: emptyTotals,
  ...(mode === 'audit' ? { testsWithNoUniqueKill: [] } : {}),
});
