import { isSurvivor } from './mutationReport.ts';
import type { Mutant, StrykerReport } from './mutationReport.ts';
import type { DiffHunk, FileScope, LineRange } from './mutationScope.ts';

export interface BaselineComparisonContext {
  basePaths: ReadonlyMap<string, string>;
  hunksByFile: ReadonlyMap<string, readonly DiffHunk[]>;
  productionRangesByFile: ReadonlyMap<string, readonly LineRange[]>;
}

export const mapUnchangedSpanToBase = (
  startLine: number,
  endLine: number,
  hunks: readonly DiffHunk[],
): { startLine: number; endLine: number } | undefined => {
  let shift = 0;

  for (const hunk of hunks) {
    if (hunk.newCount === 0) {
      if (startLine <= hunk.newStart && endLine > hunk.newStart) {
        return undefined;
      }

      if (startLine > hunk.newStart) {
        shift -= hunk.oldCount;
      }

      continue;
    }

    const hunkEnd = hunk.newStart + hunk.newCount - 1;

    if (endLine < hunk.newStart) {
      break;
    }

    if (startLine <= hunkEnd) {
      return undefined;
    }

    shift += hunk.newCount - hunk.oldCount;
  }

  return { startLine: startLine - shift, endLine: endLine - shift };
};

const isInvalidStatus = ({ status }: Mutant): boolean =>
  status === 'CompileError' || status === 'RuntimeError';

const isInRanges = (line: number, ranges: readonly LineRange[]): boolean =>
  ranges.some(({ start, end }) => line >= start && line <= end);

const mergeRanges = (ranges: readonly LineRange[]): LineRange[] => {
  const sorted = ranges.toSorted((left, right) => left.start - right.start || left.end - right.end);
  const merged: LineRange[] = [];

  for (const range of sorted) {
    const previous = merged.at(-1);

    if (previous === undefined || range.start > previous.end + 1) {
      merged.push({ ...range });

      continue;
    }

    previous.end = Math.max(previous.end, range.end);
  }

  return merged;
};

const mutantKey = (mutant: Mutant, startLine: number, endLine: number): string =>
  `${mutant.mutatorName}\0${startLine}:${mutant.location.start.column}-${endLine}:${mutant.location.end.column}\0${mutant.replacement}`;

export const baselineScopesForSurvivors = (
  report: StrykerReport,
  context: BaselineComparisonContext,
): FileScope[] => {
  const scopes: FileScope[] = [];

  for (const path of [...context.basePaths.keys()].toSorted()) {
    const file = report.files[path];

    if (file === undefined) {
      continue;
    }

    const hunks = context.hunksByFile.get(path) ?? [];
    const changedRanges = context.productionRangesByFile.get(path) ?? [];
    const ranges: LineRange[] = [];

    for (const mutant of file.mutants) {
      if (!isSurvivor(mutant)) {
        continue;
      }

      if (isInRanges(mutant.location.start.line, changedRanges)) {
        continue;
      }

      const mapped = mapUnchangedSpanToBase(
        mutant.location.start.line,
        mutant.location.end.line,
        hunks,
      );

      if (mapped !== undefined) {
        ranges.push({ start: mapped.startLine, end: mapped.endLine });
      }
    }

    if (ranges.length > 0) {
      scopes.push({ path: context.basePaths.get(path) ?? path, ranges: mergeRanges(ranges) });
    }
  }

  return scopes;
};

const baselineResults = (mutants: readonly Mutant[]) =>
  new Map(
    mutants.map((mutant) => {
      const { start, end } = mutant.location;

      return [mutantKey(mutant, start.line, end.line), mutant];
    }),
  );

const filterFileMutants = (
  path: string,
  mutants: readonly Mutant[],
  baseline: readonly Mutant[],
  context: BaselineComparisonContext,
) => {
  const hunks = context.hunksByFile.get(path) ?? [];
  const changedRanges = context.productionRangesByFile.get(path) ?? [];
  const results = baselineResults(baseline);
  const kept: Mutant[] = [];
  const preExisting: string[] = [];

  for (const mutant of mutants) {
    const { start, end } = mutant.location;

    if (isInRanges(start.line, changedRanges)) {
      kept.push(mutant);

      continue;
    }

    const mapped = mapUnchangedSpanToBase(start.line, end.line, hunks);

    if (mapped === undefined) {
      continue;
    }

    if (isSurvivor(mutant)) {
      const key = mutantKey(mutant, mapped.startLine, mapped.endLine);
      const previous = results.get(key);
      const position = `${path}:${start.line}:${start.column}`;

      if (previous === undefined) {
        throw new Error(`Missing base result for ${position}`);
      }

      if (isSurvivor(previous)) {
        preExisting.push(`${position} ${mutant.mutatorName} ${JSON.stringify(mutant.replacement)}`);

        continue;
      }
    }

    kept.push(mutant);
  }

  const remainingValid = kept.some(
    (mutant) => mutant.status !== 'Ignored' && !isInvalidStatus(mutant),
  );

  if (preExisting.length > 0 && !remainingValid) {
    return { mutants: kept.filter((mutant) => !isInvalidStatus(mutant)), preExisting };
  }

  return { mutants: kept, preExisting };
};

export const filterReportWithBaseline = (
  currentReport: StrykerReport,
  baselineReport: StrykerReport | undefined,
  context: BaselineComparisonContext,
): { report: StrykerReport; preExisting: string[] } => {
  const files = { ...currentReport.files };
  const preExisting: string[] = [];

  for (const [path, file] of Object.entries(currentReport.files)) {
    const previous = context.basePaths.get(path);

    if (previous === undefined) {
      continue;
    }

    const baseline = baselineReport?.files[previous]?.mutants ?? [];
    const result = filterFileMutants(path, file.mutants, baseline, context);

    files[path] = { ...file, mutants: result.mutants };
    preExisting.push(...result.preExisting);
  }

  return { report: { ...currentReport, files }, preExisting };
};
