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

const boundaryInBase = (line: number, hunks: readonly DiffHunk[]) => {
  const unchanged = mapUnchangedSpanToBase(line, line, hunks);

  if (unchanged !== undefined) {
    return unchanged.startLine;
  }

  const replacement = hunks.find(
    ({ newStart, newCount }) => line >= newStart && line < newStart + newCount,
  );

  if (replacement === undefined || replacement.oldCount === 0) {
    return undefined;
  }

  return replacement.oldStart + Math.min(line - replacement.newStart, replacement.oldCount - 1);
};

const spanInBase = (mutant: Mutant, path: string, context: BaselineComparisonContext) => {
  const { start, end } = mutant.location;
  const ranges = context.productionRangesByFile.get(path) ?? [];
  const changed = ranges.some((range) => range.start <= start.line && end.line <= range.end);

  if (changed) {
    return undefined;
  }

  const hunks = context.hunksByFile.get(path) ?? [];
  const startLine = boundaryInBase(start.line, hunks);
  const endLine = boundaryInBase(end.line, hunks);

  if (startLine === undefined || endLine === undefined) {
    return undefined;
  }

  return { startLine, endLine };
};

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

    const ranges: LineRange[] = [];

    for (const mutant of file.mutants.filter(isSurvivor)) {
      const mapped = spanInBase(mutant, path, context);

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

const enclosingMatch = (
  mutant: Mutant,
  mapped: { startLine: number; endLine: number },
  baseline: readonly Mutant[],
  hunks: readonly DiffHunk[],
) => {
  const { start, end } = mutant.location;

  if (
    start.line === end.line ||
    mapUnchangedSpanToBase(start.line, end.line, hunks) !== undefined
  ) {
    return undefined;
  }

  const candidates = baseline.filter(
    ({ mutatorName, location }) =>
      mutatorName === mutant.mutatorName &&
      location.start.line === mapped.startLine &&
      location.end.line === mapped.endLine,
  );

  return candidates.length === 1 ? candidates[0] : undefined;
};

const filterFileMutants = (
  path: string,
  mutants: readonly Mutant[],
  baseline: readonly Mutant[],
  context: BaselineComparisonContext,
) => {
  const results = baselineResults(baseline);
  const kept: Mutant[] = [];
  const preExisting: string[] = [];

  for (const mutant of mutants) {
    const mapped = spanInBase(mutant, path, context);

    if (mapped === undefined || !isSurvivor(mutant)) {
      kept.push(mutant);

      continue;
    }

    const key = mutantKey(mutant, mapped.startLine, mapped.endLine);

    const previous =
      results.get(key) ??
      enclosingMatch(mutant, mapped, baseline, context.hunksByFile.get(path) ?? []);

    const { start } = mutant.location;
    const position = `${path}:${start.line}:${start.column}`;

    if (previous === undefined) {
      // An edit to the surrounding expression can change the replacements Stryker generates.
      if (!context.hunksByFile.has(path)) {
        throw new Error(`Missing base result for ${position}`);
      }

      kept.push(mutant);
    } else if (isSurvivor(previous)) {
      preExisting.push(`${position} ${mutant.mutatorName} ${JSON.stringify(mutant.replacement)}`);
    } else if (previous.status === 'Killed' || previous.status === 'Timeout') {
      kept.push(mutant);
    }
  }

  return { mutants: kept, preExisting };
};

const removeInvalidRemainder = (
  files: StrykerReport['files'],
  context: BaselineComparisonContext,
) => {
  const remainingValid = Object.values(files).some(({ mutants }) =>
    mutants.some((mutant) => mutant.status !== 'Ignored' && !isInvalidStatus(mutant)),
  );

  if (!remainingValid) {
    for (const [path, file] of Object.entries(files)) {
      const ranges = context.productionRangesByFile.get(path);

      const mutants = file.mutants.filter((mutant) => {
        if (!isInvalidStatus(mutant)) {
          return true;
        }

        return ranges !== undefined && spanInBase(mutant, path, context) === undefined;
      });

      files[path] = { ...file, mutants };
    }
  }
};

export const filterReportWithBaseline = (
  currentReport: StrykerReport,
  baselineReport: StrykerReport | undefined,
  context: BaselineComparisonContext,
): { report: StrykerReport; preExisting: string[] } => {
  const files = { ...currentReport.files };
  const preExisting: string[] = [];

  let excluded = false;

  for (const [path, file] of Object.entries(currentReport.files)) {
    const previous = context.basePaths.get(path);

    if (previous === undefined) {
      continue;
    }

    const baseline = baselineReport?.files[previous]?.mutants ?? [];
    const result = filterFileMutants(path, file.mutants, baseline, context);

    excluded ||= result.mutants.length < file.mutants.length;
    files[path] = { ...file, mutants: result.mutants };
    preExisting.push(...result.preExisting);
  }

  if (excluded) {
    removeInvalidRemainder(files, context);
  }

  return { report: { ...currentReport, files }, preExisting };
};
