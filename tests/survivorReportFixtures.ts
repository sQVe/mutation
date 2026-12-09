import type { SharedSurvivor, SharedSurvivorReport } from '../src/survivorReport.ts';

type SurvivorsReport = Extract<SharedSurvivorReport, { status: 'survivors' }>;

export const emptyTotals: SharedSurvivorReport['totals'] = {
  mutants: 0,
  killed: 0,
  survived: 0,
  noCoverage: 0,
  timeout: 0,
  invalid: 0,
  falseSurvived: 0,
};

export const survivor = (fields: Partial<SharedSurvivor> = {}): SharedSurvivor => ({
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

export const survivorReportOf = (
  fields: Partial<Pick<SurvivorsReport, 'survivors' | 'falseSurvivors' | 'totals'>> = {},
): SurvivorsReport => ({
  version: 2,
  mode: 'changed',
  status: 'survivors',
  survivors: [survivor()],
  falseSurvivors: [],
  unmutated: [],
  totals: { ...emptyTotals, mutants: 1, survived: 1 },
  ...fields,
});
