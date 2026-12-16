import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';

import { createTemporaryRepository, runGit } from '../tests/gitRepository.ts';
import { mutantAt, reportOf } from '../tests/strykerProject.ts';
import {
  baselineScopesForSurvivors,
  filterReportWithBaseline,
  mapUnchangedSpanToBase,
} from './baseline.ts';
import type { BaselineComparisonContext } from './baseline.ts';
import type { Mutant } from './mutationReport.ts';
import { changedLinesDiffArguments, diffHunks } from './mutationScope.ts';
import type { DiffHunk } from './mutationScope.ts';

const mutantSpan = (
  startLine: number,
  endLine: number,
  status: Mutant['status'] = 'Survived',
): Mutant => ({
  mutatorName: 'ArithmeticOperator',
  replacement: '-',
  status,
  location: { start: { line: startLine, column: 1 }, end: { line: endLine, column: 5 } },
});

describe('mapUnchangedSpanToBase', () => {
  it('returns the same span when there are no hunks', () => {
    expect(mapUnchangedSpanToBase(3, 5, [])).toEqual({ startLine: 3, endLine: 5 });
  });

  it('shifts spans after insertions, replacements, and deletions and rejects overlapping spans', () => {
    const hunks: DiffHunk[] = [
      { oldStart: 2, oldCount: 1, newStart: 1, newCount: 0 },
      { oldStart: 4, oldCount: 0, newStart: 4, newCount: 2 },
    ];

    expect(mapUnchangedSpanToBase(1, 1, hunks)).toEqual({ startLine: 1, endLine: 1 });
    expect(mapUnchangedSpanToBase(2, 3, hunks)).toEqual({ startLine: 3, endLine: 4 });
    expect(mapUnchangedSpanToBase(6, 6, hunks)).toEqual({ startLine: 5, endLine: 5 });
    expect(mapUnchangedSpanToBase(1, 2, hunks)).toBeUndefined();
    expect(mapUnchangedSpanToBase(4, 4, hunks)).toBeUndefined();
    expect(mapUnchangedSpanToBase(3, 6, hunks)).toBeUndefined();
  });

  it('handles a pure deletion at the top of the file', () => {
    const hunks: DiffHunk[] = [{ oldStart: 1, oldCount: 2, newStart: 0, newCount: 0 }];

    expect(mapUnchangedSpanToBase(1, 2, hunks)).toEqual({ startLine: 3, endLine: 4 });
  });

  it('maps every unchanged line to an identical line in base across real git diff hunks', async () => {
    const root = await createTemporaryRepository(onTestFinished);

    const baseLines = Array.from({ length: 12 }, (_, index) => `line-${index + 1}`);

    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src/a.ts'), `${baseLines.join('\n')}\n`);
    await runGit(root, ['add', '.']);
    await runGit(root, ['commit', '--quiet', '-m', 'base']);

    const currentLines = [
      'inserted-top-1',
      'inserted-top-2',
      'line-1',
      'line-2',
      'line-4',
      'replaced-5a',
      'replaced-5b',
      'line-6',
      'line-7',
      'line-10',
      'line-11',
      'line-12',
    ];

    await writeFile(join(root, 'src/a.ts'), `${currentLines.join('\n')}\n`);

    const { stdout: diff } = await runGit(root, changedLinesDiffArguments('HEAD'));
    const hunks = diffHunks(diff).get('src/a.ts') ?? [];

    const matches = currentLines.flatMap((text, index) => {
      const mapped = mapUnchangedSpanToBase(index + 1, index + 1, hunks);

      return mapped === undefined ? [] : [{ text, original: baseLines[mapped.startLine - 1] }];
    });

    expect(matches).toHaveLength(8);
    expect(matches.map(({ text }) => text)).toEqual(matches.map(({ original }) => original));

    expect(mapUnchangedSpanToBase(4, 5, hunks)).toBeUndefined();
    expect(mapUnchangedSpanToBase(9, 10, hunks)).toBeUndefined();
  });
});

const emptyContext = (
  overrides: Partial<BaselineComparisonContext> = {},
): BaselineComparisonContext => ({
  basePaths: new Map([['src/math.ts', 'src/math.ts']]),
  hunksByFile: new Map(),
  productionRangesByFile: new Map(),
  ...overrides,
});

describe('baselineScopesForSurvivors and filterReportWithBaseline', () => {
  it('returns empty baseline scopes when there are no survivors on unchanged lines', () => {
    const report = reportOf({
      'src/math.ts': [mutantAt(1, 'Killed'), mutantAt(3, 'Survived')],
    });

    const context = emptyContext({
      productionRangesByFile: new Map([['src/math.ts', [{ start: 3, end: 3 }]]]),
    });

    expect(baselineScopesForSurvivors(report, context)).toEqual([]);
  });

  it('maps unchanged surviving spans to merged base ranges', () => {
    const report = reportOf({
      'src/math.ts': [
        mutantSpan(4, 4, 'Survived'),
        mutantSpan(5, 7, 'NoCoverage'),
        mutantSpan(10, 10, 'Survived'),
      ],
    });

    const context = emptyContext({
      hunksByFile: new Map([
        ['src/math.ts', [{ oldStart: 1, oldCount: 0, newStart: 1, newCount: 2 }]],
      ]),
      productionRangesByFile: new Map([['src/math.ts', [{ start: 1, end: 2 }]]]),
    });

    expect(baselineScopesForSurvivors(report, context)).toEqual([
      {
        path: 'src/math.ts',
        ranges: [
          { start: 2, end: 5 },
          { start: 8, end: 8 },
        ],
      },
    ]);
  });

  it('drops pre-existing survivors and keeps newly surviving and changed-line mutants', () => {
    const currentReport = reportOf({
      'src/math.ts': [
        mutantAt(1, 'Survived'),
        mutantAt(3, 'Survived'),
        mutantAt(5, 'NoCoverage'),
        mutantAt(7, 'Killed'),
      ],
      'src/prodOnly.ts': [mutantAt(2, 'Survived')],
    });

    const baselineReport = reportOf({
      'src/math.ts': [mutantAt(2, 'Survived'), mutantAt(4, 'Killed')],
    });

    const context = emptyContext({
      hunksByFile: new Map([
        ['src/math.ts', [{ oldStart: 1, oldCount: 0, newStart: 1, newCount: 1 }]],
      ]),
      productionRangesByFile: new Map([['src/math.ts', [{ start: 1, end: 1 }]]]),
    });

    const filtered = filterReportWithBaseline(currentReport, baselineReport, context);

    expect(
      filtered.report.files['src/math.ts']?.mutants.map((mutant) => ({
        line: mutant.location.start.line,
        status: mutant.status,
      })),
    ).toEqual([
      { line: 1, status: 'Survived' },
      { line: 5, status: 'NoCoverage' },
      { line: 7, status: 'Killed' },
    ]);

    expect(filtered.report.files['src/prodOnly.ts']?.mutants).toHaveLength(1);
  });

  it('matches the survivor difference across orders, replacements and coverage', () => {
    const current = [mutantAt(2), { ...mutantAt(2, 'NoCoverage'), replacement: '+' }];
    const report = reportOf({ 'src/math.ts': current });

    for (const first of ['Killed', 'Survived', 'NoCoverage'] as const) {
      for (const second of ['Killed', 'Survived', 'NoCoverage'] as const) {
        const baseline = [mutantAt(2, first), { ...mutantAt(2, second), replacement: '+' }];
        const expected = current.filter((_, index) => baseline[index]?.status === 'Killed');

        for (const order of [baseline, baseline.toReversed()]) {
          const base = reportOf({ 'src/math.ts': order });
          const filtered = filterReportWithBaseline(report, base, emptyContext());

          expect(filtered.report.files['src/math.ts']?.mutants).toEqual(expected);
        }
      }
    }
  });

  it('refuses a missing base result instead of claiming a new survivor', () => {
    const current = reportOf({ 'src/math.ts': [mutantAt(2)] });
    const baseline = reportOf({ 'src/math.ts': [mutantAt(3)] });

    expect(() => filterReportWithBaseline(current, baseline, emptyContext())).toThrow(
      'Missing base result for src/math.ts:2:1',
    );

    expect(current).toEqual(reportOf({ 'src/math.ts': [mutantAt(2)] }));
  });

  it('drops leftover invalid mutants when every valid mutant was a pre-existing survivor', () => {
    const currentReport = reportOf({
      'src/math.ts': [mutantAt(1, 'Survived'), mutantAt(2, 'CompileError')],
    });

    const baselineReport = reportOf({
      'src/math.ts': [mutantAt(1, 'Survived')],
    });

    const filtered = filterReportWithBaseline(currentReport, baselineReport, emptyContext());

    expect(filtered.report.files['src/math.ts']?.mutants).toEqual([]);
  });
});

describe('test comparison across source edits', () => {
  it('compares mutants spanning a changed line including their first line', () => {
    const current = reportOf({ 'src/math.ts': [mutantSpan(1, 4), mutantSpan(2, 4)] });
    const base = reportOf({ 'src/math.ts': [mutantSpan(1, 3, 'Killed'), mutantSpan(2, 3)] });

    const context = emptyContext({
      hunksByFile: new Map([
        ['src/math.ts', [{ oldStart: 2, oldCount: 1, newStart: 2, newCount: 2 }]],
      ]),
      productionRangesByFile: new Map([['src/math.ts', [{ start: 2, end: 3 }]]]),
    });

    expect(baselineScopesForSurvivors(current, context)).toEqual([
      { path: 'src/math.ts', ranges: [{ start: 1, end: 3 }] },
    ]);

    const result = filterReportWithBaseline(current, base, context);

    expect(result.report.files['src/math.ts']?.mutants).toEqual([mutantSpan(1, 4)]);
  });

  it('keeps a new replacement created by a surrounding production edit', () => {
    const current = reportOf({ 'src/math.ts': [mutantAt(2)] });
    const base = reportOf({ 'src/math.ts': [{ ...mutantAt(2), replacement: '+' }] });

    const context = emptyContext({
      hunksByFile: new Map([
        ['src/math.ts', [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }]],
      ]),
    });

    expect(filterReportWithBaseline(current, base, context).report).toEqual(current);
  });

  it('excludes previously unscored mutants when adding coverage', () => {
    const current = reportOf({ 'src/math.ts': [mutantAt(1), mutantAt(2), mutantAt(3)] });

    const base = reportOf({
      'src/math.ts': [
        mutantAt(1, 'Ignored'),
        mutantAt(2, 'CompileError'),
        mutantAt(3, 'RuntimeError'),
      ],
    });

    const result = filterReportWithBaseline(current, base, emptyContext());

    expect(result.report.files['src/math.ts']?.mutants).toEqual([]);
    expect(result.preExisting).toEqual([]);
  });

  it('handles invalid leftovers across files the same way as in one file', () => {
    const current = reportOf({
      'src/math.ts': [mutantAt(1)],
      'src/other.ts': [mutantAt(1, 'CompileError')],
    });

    const base = reportOf({ 'src/math.ts': [mutantAt(1)] });
    const result = filterReportWithBaseline(current, base, emptyContext());

    expect(result.report.files['src/other.ts']?.mutants).toEqual([]);
  });
});

describe('ambiguous mixed results', () => {
  it('preserves invalid production lines when removing old survivors', () => {
    const current = reportOf({ 'src/math.ts': [mutantAt(1), mutantAt(2, 'CompileError')] });
    const base = reportOf({ 'src/math.ts': [mutantAt(1)] });

    const context = emptyContext({
      productionRangesByFile: new Map([['src/math.ts', [{ start: 2, end: 2 }]]]),
    });

    expect(
      filterReportWithBaseline(current, base, context).report.files['src/math.ts']?.mutants,
    ).toEqual([mutantAt(2, 'CompileError')]);
  });

  it('matches a block with a shifted opening column across a changed signature', () => {
    const moved = mutantSpan(1, 3);

    moved.location.start.column = 8;
    const current = reportOf({ 'src/math.ts': [moved] });
    const base = reportOf({ 'src/math.ts': [mutantSpan(1, 3)] });

    const context = emptyContext({
      hunksByFile: new Map([
        ['src/math.ts', [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }]],
      ]),
      productionRangesByFile: new Map([['src/math.ts', [{ start: 1, end: 1 }]]]),
    });

    expect(filterReportWithBaseline(current, base, context).preExisting).toHaveLength(1);
  });

  it('reports a survivor after a previous timeout', () => {
    const current = reportOf({ 'src/math.ts': [mutantAt(1)] });
    const base = reportOf({ 'src/math.ts': [mutantAt(1, 'Timeout')] });

    expect(filterReportWithBaseline(current, base, emptyContext()).report).toEqual(current);
  });
});
