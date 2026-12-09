import { matchesGlob } from 'node:path';

import { z } from 'zod';

export interface SurvivorEntry {
  file: string;
  line: number;
  function?: string;
  rank: SurvivorRank;
  survivors: SharedSurvivor[];
}

export interface RankedSurvivors {
  high: SurvivorEntry[];
  medium: SurvivorEntry[];
  low: SurvivorEntry[];
}

export type SurvivorReportFailure =
  | { kind: 'badJson'; cause: unknown }
  | { kind: 'badShape'; cause: z.ZodError }
  | { kind: 'unknownVersion'; version: number };

type SurvivorReportResult =
  | { kind: 'report'; report: SharedSurvivorReport }
  | SurvivorReportFailure;

export const mutantGroups = ['controlFlow', 'value', 'literal'] as const;
export type MutantGroup = (typeof mutantGroups)[number];

export const survivorRanks = ['High', 'Medium', 'Low'] as const;
export type SurvivorRank = (typeof survivorRanks)[number];

const coordinate = z.number().int().min(1);
const optionalCoordinate = coordinate.optional();

const filePath = z.string().regex(/^[^\r\n]+$/, 'needs a non-empty path without line breaks');

const mutantShape = {
  file: filePath,
  line: coordinate,
  column: coordinate,
  endLine: coordinate,
  endColumn: coordinate,
  mutator: z.string(),
  group: z.enum(mutantGroups),
  original: z.string(),
  replacement: z.string(),
  function: z.optional(z.string()),
};

const survivorShape = { ...mutantShape, covered: z.nullable(z.boolean()) };

const survivorSchema = z.object({
  ...survivorShape,
  endLine: optionalCoordinate,
  endColumn: optionalCoordinate,
});

const totalsSchema = z.object({
  mutants: z.number(),
  killed: z.number(),
  survived: z.number(),
  noCoverage: z.number(),
  timeout: z.number(),
  invalid: z.number(),
});

const reportVersionOneSchema = z.object({
  version: z.literal(1),
  status: z.enum(['pass', 'survivors', 'nothing', 'error']),
  error: z.optional(z.string()),
  survivors: z.array(survivorSchema),
  falseSurvivors: z.optional(z.array(survivorSchema)),
  totals: totalsSchema,
});

const strictSurvivorSchema = z.strictObject(survivorShape);
const killSchema = z.strictObject(mutantShape);

const auditTestSchema = z.strictObject({
  // Stryker uses an empty key for tests that have no filename.
  file: z.string(),
  test: z.string(),
  kills: z.array(killSchema),
});

const count = z.number().int().nonnegative();
const reportMode = z.enum(['changed', 'audit']);
const nullableReportMode = reportMode.nullable();
const optionalAuditTests = z.array(auditTestSchema).optional();

const reportVersionTwoBase = z.strictObject({
  version: z.literal(2),
  mode: nullableReportMode,
  survivors: z.array(strictSurvivorSchema),
  falseSurvivors: z.array(strictSurvivorSchema),
  unmutated: z.array(z.string()),
  totals: z.strictObject({
    mutants: count,
    killed: count,
    survived: count,
    noCoverage: count,
    timeout: count,
    invalid: count,
    falseSurvived: count,
  }),
  testsWithNoUniqueKill: optionalAuditTests,
});

const absentError = z.never().optional();
const emptySurvivorList = z.array(strictSurvivorSchema).length(0);
const emptyUnmutatedList = z.array(z.string()).length(0);

const successfulReportBase = reportVersionTwoBase.extend({
  mode: reportMode,
  error: absentError,
  unmutated: emptyUnmutatedList,
});

const hasSurvivors = ({ survivors, falseSurvivors }: z.infer<typeof reportVersionTwoBase>) =>
  survivors.length + falseSurvivors.length > 0;

const reportVersionTwoSchema = z
  .discriminatedUnion('status', [
    successfulReportBase.extend({
      status: z.enum(['pass', 'nothing']),
      survivors: emptySurvivorList,
      falseSurvivors: emptySurvivorList,
    }),
    successfulReportBase.extend({ status: z.literal('survivors') }),
    reportVersionTwoBase.extend({ status: z.literal('error'), error: z.string() }),
  ])
  .refine((report) => report.status !== 'survivors' || hasSurvivors(report), {
    path: ['survivors'],
    message: 'A survivors report must list at least one survivor or false survivor.',
  })
  .refine(({ status, totals }) => status !== 'survivors' || totals.mutants > totals.invalid, {
    path: ['totals', 'mutants'],
    message: 'A survivors report must count at least one valid mutant.',
  })
  .refine(
    ({ totals }) => {
      const { mutants, ...categories } = totals;
      const counts = Object.values(categories);

      return counts.every((categoryCount) => categoryCount <= mutants);
    },
    { path: ['totals'], message: 'A mutant category cannot exceed the mutant total.' },
  )
  .refine(({ status, totals }) => status !== 'nothing' || totals.mutants === 0, {
    path: ['totals', 'mutants'],
    message: 'A report with nothing in scope must count zero mutants.',
  })
  .refine((report) => report.mode !== null || !hasSurvivors(report), {
    path: ['mode'],
    message: 'An error without a mode cannot list survivors.',
  })
  .refine(
    ({ mode, testsWithNoUniqueKill }) => mode !== 'audit' || testsWithNoUniqueKill !== undefined,
    {
      path: ['testsWithNoUniqueKill'],
      message: 'Audit reports must list tests with no unique kill.',
    },
  )
  .refine(
    ({ mode, testsWithNoUniqueKill }) => mode === 'audit' || testsWithNoUniqueKill === undefined,
    {
      path: ['testsWithNoUniqueKill'],
      message: 'Only audit reports can list tests with no unique kill.',
    },
  );

export type SharedSurvivor = z.infer<typeof survivorSchema>;
export type SharedTotals = z.infer<typeof totalsSchema>;

export type SharedSurvivorReport =
  | z.infer<typeof reportVersionOneSchema>
  | z.infer<typeof reportVersionTwoSchema>;

const reportVersion = z.number().int().positive();
const reportVersionSchema = z.object({ version: reportVersion });

export const parseSurvivorReport = (text: string): SurvivorReportResult => {
  let value: unknown;

  try {
    value = JSON.parse(text);
  } catch (error) {
    return { kind: 'badJson', cause: error };
  }

  const header = reportVersionSchema.safeParse(value);

  if (!header.success) {
    return { kind: 'badShape', cause: header.error };
  }

  const { version } = header.data;

  if (version !== 1 && version !== 2) {
    return { kind: 'unknownVersion', version };
  }

  const schema = version === 1 ? reportVersionOneSchema : reportVersionTwoSchema;
  const parsed = schema.safeParse(value);

  if (!parsed.success) {
    return { kind: 'badShape', cause: parsed.error };
  }

  return { kind: 'report', report: parsed.data };
};

const rankOrder: Record<SurvivorRank, number> = { High: 0, Medium: 1, Low: 2 };

const higherRank = (left: SurvivorRank, right: SurvivorRank): SurvivorRank =>
  rankOrder[left] <= rankOrder[right] ? left : right;

const rankOf = (survivor: SharedSurvivor, isLowWeight: (file: string) => boolean): SurvivorRank => {
  const lowWeight = isLowWeight(survivor.file);

  if (survivor.covered === false) {
    return 'Low';
  }

  if (survivor.group === 'literal' && lowWeight) {
    return 'Low';
  }

  if (survivor.group === 'controlFlow' && !lowWeight) {
    return 'High';
  }

  return 'Medium';
};

const entryKeyOf = (survivor: SharedSurvivor) =>
  `${survivor.file}\0${survivor.function ?? `#${survivor.line}`}`;

const byPosition = (left: SharedSurvivor, right: SharedSurvivor) =>
  left.line - right.line || left.column - right.column;

const byEntry = (left: SurvivorEntry, right: SurvivorEntry) => {
  if (left.file !== right.file) {
    return left.file < right.file ? -1 : 1;
  }

  return left.line - right.line;
};

export const rankSurvivors = (
  report: SharedSurvivorReport,
  lowWeightGlobs: readonly string[],
): RankedSurvivors => {
  const isLowWeight = (file: string) => lowWeightGlobs.some((glob) => matchesGlob(file, glob));
  const survivors = [...report.survivors, ...(report.falseSurvivors ?? [])];
  const entries = new Map<string, SurvivorEntry>();

  for (const survivor of survivors) {
    const key = entryKeyOf(survivor);
    const rank = rankOf(survivor, isLowWeight);
    const entry = entries.get(key);

    if (entry === undefined) {
      entries.set(key, {
        file: survivor.file,
        line: survivor.line,
        ...(survivor.function === undefined ? {} : { function: survivor.function }),
        rank,
        survivors: [survivor],
      });

      continue;
    }

    entry.rank = higherRank(entry.rank, rank);
    entry.line = Math.min(entry.line, survivor.line);
    entry.survivors.push(survivor);
  }

  const ranked = [...entries.values()].toSorted(byEntry);

  for (const entry of ranked) {
    entry.survivors.sort(byPosition);
  }

  return {
    high: ranked.filter((entry) => entry.rank === 'High'),
    medium: ranked.filter((entry) => entry.rank === 'Medium'),
    low: ranked.filter((entry) => entry.rank === 'Low'),
  };
};
