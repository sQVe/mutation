import platformPath, { posix } from 'node:path';

import { Minimatch } from 'minimatch';

export type GlobMatcher = (path: string, glob: string) => boolean;

type PathFunctions = Pick<typeof posix, 'relative' | 'resolve' | 'sep'>;

export interface LineRange {
  start: number;
  end: number;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

// Undefined ranges mean every line of the file.
export interface FileScope {
  path: string;
  ranges?: LineRange[];
}

const hunkPattern = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// The platform's own functions resolve a drive-qualified root such as `C:/work/repo`. On POSIX a
// backslash is a glob escape, so only Windows separators turn back into `/`.
export const rootRelative = (paths: PathFunctions, root: string, target: string): string => {
  const relative = paths.relative(root, paths.resolve(root, target));

  return paths.sep === '\\' ? relative.replaceAll('\\', '/') : relative;
};

// Stryker resolves each `mutate` glob and each file name against the root, so `./src/**`,
// `src/**`, `../repo/src/**`, and an absolute glob into the root are the same glob. Each glob is
// made relative to the root again before it is matched, so glob characters in the root path, such
// as the brackets of `repo[1]`, stay out of the pattern.
// A file is production code when a positive glob matches it and no `!` glob does.
export const isProductionFile = (
  path: string,
  mutateGlobs: readonly string[],
  matches: GlobMatcher,
  root: string,
): boolean => {
  const relativePath = rootRelative(platformPath, root, path);
  const relativeGlob = (glob: string) => rootRelative(platformPath, root, glob);
  const matchesGlob = (glob: string) => matches(relativePath, relativeGlob(glob));
  const negated = mutateGlobs.filter((glob) => glob.startsWith('!'));
  const positive = mutateGlobs.filter((glob) => !glob.startsWith('!'));
  const excluded = negated.some((glob) => matchesGlob(glob.slice(1)));

  return !excluded && positive.some(matchesGlob);
};

const matchesDirectoryPartially = (entryPath: string, rule: Minimatch) =>
  rule.match(`/${entryPath}`, true) || rule.match(entryPath, true);

const matchesFile = (entryName: string, entryPath: string, rule: Minimatch) =>
  rule.match(entryName) || rule.match(entryPath) || rule.match(`/${entryPath}`);

const matchesDirectory = (entryName: string, entryPath: string, rule: Minimatch) => {
  const asFolder = rule.match(`/${entryPath}/`) || rule.match(`${entryPath}/`);
  const reIncluded = rule.negate && matchesDirectoryPartially(entryPath, rule);

  return matchesFile(entryName, entryPath, rule) || asFolder || reIncluded;
};

// Mirrors `resolveInputFileNames` in @stryker-mutator/core's dist/src/fs/project-reader.js, which
// drops a file when it or a parent folder is ignored. The two must stay in step, so the Minimatch
// options and the matching functions must match Stryker's. Its always-ignored entries (.git,
// node_modules, the temp folder) are left out.
export const isIgnoredByPatterns = (path: string, ignorePatterns: readonly string[]): boolean => {
  const rules = ignorePatterns.map(
    (pattern) => new Minimatch(pattern, { dot: true, flipNegate: true, nocase: true }),
  );

  const segments = path.split('/');

  return segments.some((entryName, index) => {
    const entryPath = segments.slice(0, index + 1).join('/');
    const isFolder = index < segments.length - 1;
    let included = true;

    for (const rule of rules) {
      if (rule.negate !== included) {
        const matched = isFolder
          ? matchesDirectory(entryName, entryPath, rule)
          : matchesFile(entryName, entryPath, rule);

        if (matched) {
          included = rule.negate;
        }
      }
    }

    return !included;
  });
};

const octalLength = 3;

const escapes: Record<string, number> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  '"': 34,
  '\\': 92,
};

const encoder = new TextEncoder();

// Decodes the body of a path that Git C-quotes into bytes, then reads the bytes as UTF-8 once.
const decodeQuoted = (body: string) => {
  const bytes: number[] = [];

  for (let index = 0; index < body.length; index += 1) {
    const literal = /^[^\\]+/.exec(body.slice(index));
    const octal = /^[0-3][0-7]{2}/.exec(body.slice(index + 1, index + 1 + octalLength));

    if (literal !== null) {
      bytes.push(...encoder.encode(literal[0]));
      index += literal[0].length - 1;
    } else if (octal === null) {
      bytes.push(escapes[body[index + 1] ?? ''] ?? 0);
      index += 1;
    } else {
      bytes.push(Number.parseInt(octal[0], 8));
      index += octalLength;
    }
  }

  return new TextDecoder().decode(new Uint8Array(bytes));
};

// The new path of a `+++ ` header, or undefined for /dev/null. Git adds a trailing tab to a path
// with a space and C-quotes a path with a quote, tab, backslash, or newline.
const headerPath = (line: string) => {
  if (line.startsWith('+++ "b/') && line.endsWith('"')) {
    return decodeQuoted(line.slice('+++ "b/'.length, -1));
  }

  return line.startsWith('+++ b/') ? line.slice('+++ b/'.length).replace(/\t$/, '') : undefined;
};

const parseHunk = (line: string): DiffHunk | undefined => {
  const hunk = hunkPattern.exec(line);

  if (hunk === null) {
    return undefined;
  }

  const oldStart = Number(hunk[1]);
  const oldCount = hunk[2] === undefined ? 1 : Number(hunk[2]);
  const newStart = Number(hunk[3]);
  const newCount = hunk[4] === undefined ? 1 : Number(hunk[4]);

  return { oldStart, oldCount, newStart, newCount };
};

// Reads the hunks of a zero-context diff, keyed by destination path.
export const diffHunks = (diff: string): Map<string, DiffHunk[]> => {
  const hunks = new Map<string, DiffHunk[]>();
  let path: string | undefined;
  let bodyLines = 0;

  for (const line of diff.split('\n')) {
    if (bodyLines > 0 && line.startsWith('\\')) {
      continue;
    }

    if (bodyLines > 0 && /^[-+ ]/.test(line)) {
      bodyLines -= 1;

      continue;
    }

    bodyLines = 0;

    if (line.startsWith('+++ ')) {
      path = headerPath(line);

      continue;
    }

    const hunk = parseHunk(line);

    if (path === undefined || hunk === undefined) {
      continue;
    }

    bodyLines = hunk.oldCount + hunk.newCount;
    hunks.set(path, [...(hunks.get(path) ?? []), hunk]);
  }

  return hunks;
};

// Reads the added line ranges of a zero-context diff. A hunk that adds no lines gives no range.
const addedRanges = (diff: string) => {
  const ranges = new Map<string, LineRange[]>();

  for (const [path, hunks] of diffHunks(diff)) {
    const added = hunks
      .filter(({ newCount }) => newCount > 0)
      .map(({ newStart, newCount }) => ({ start: newStart, end: newStart + newCount - 1 }));

    if (added.length > 0) {
      ranges.set(path, added);
    }
  }

  return ranges;
};

// mutationScope parses plain `+++ b/` headers and reads every line in a hunk as added. The
// algorithm and inter-hunk context change which lines those are, so these arguments override the
// user's diff settings.
export const changedLinesDiffArguments = (base: string): string[] => [
  '-c',
  'core.quotePath=false',
  'diff',
  '-U0',
  '--inter-hunk-context=0',
  '--diff-algorithm=histogram',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-relative',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--end-of-options',
  base,
  '--',
];

// Turns `git diff -U0` output and the untracked paths into the production files to mutate.
// Tracked files keep their added lines, untracked files count whole. The result is sorted by path.
export const changedScope = (
  diff: string,
  untracked: readonly string[],
  isProduction: (path: string) => boolean,
): FileScope[] => {
  const tracked = [...addedRanges(diff)].map(([path, ranges]) => ({ path, ranges }));
  const whole = untracked.map((path) => ({ path }));
  const scopes: FileScope[] = [...tracked, ...whole];

  return scopes
    .filter(({ path }) => isProduction(path))
    .toSorted((left, right) => (left.path < right.path ? -1 : 1));
};

// Whole files, sorted. A path outside the mutate globs is not production code.
export const auditScope = (
  paths: readonly string[],
  isProduction: (path: string) => boolean,
): FileScope[] =>
  [...new Set(paths)]
    .filter((path) => isProduction(path))
    .toSorted()
    .map((path) => ({ path }));

export const rejectedAuditPaths = (
  paths: readonly string[],
  isProduction: (path: string) => boolean,
): string[] => paths.filter((path) => !isProduction(path));

// A path is a literal name, but Stryker reads each `mutate` entry as a glob. It turns a backslash
// into a path separator, so each glob character goes in a bracket class instead.
const escapeGlob = (path: string): string => path.replaceAll(/[*?[{}()]/g, '[$&]');

export const mutatePatterns = ({ path, ranges }: FileScope): string[] => {
  const glob = escapeGlob(path);

  return ranges === undefined ? [glob] : ranges.map(({ start, end }) => `${glob}:${start}-${end}`);
};

// Gives each file its budget in order. A file that does not fit is left out, and a later file
// that fits still runs.
export const fitCap = (
  counts: readonly { path: string; mutants: number }[],
  cap: number = Number.POSITIVE_INFINITY,
): { run: string[]; unmutated: string[] } => {
  const run: string[] = [];
  const unmutated: string[] = [];
  let used = 0;

  for (const { path, mutants } of counts) {
    if (mutants === 0) {
      continue;
    }

    if (used + mutants > cap) {
      unmutated.push(path);

      continue;
    }

    used += mutants;
    run.push(path);
  }

  return { run, unmutated };
};

// Mutants that a disable comment or `excludedMutations` ignores never run, so they use no cap.
export const countedMutants = (mutants: readonly { status?: string }[]): number =>
  mutants.filter(({ status }) => status !== 'Ignored').length;

// Groups scopes by the folder of their file, in path order.
export const groupByFolder = (scopes: readonly FileScope[]): Map<string, FileScope[]> => {
  const groups = new Map<string, FileScope[]>();

  for (const scope of scopes.toSorted((left, right) => (left.path < right.path ? -1 : 1))) {
    const folder = posix.dirname(scope.path);

    groups.set(folder, [...(groups.get(folder) ?? []), scope]);
  }

  return groups;
};

export const isUnitTestFile = (entry: string): boolean =>
  entry.endsWith('.test.ts') || entry.endsWith('.test.tsx');

// The unit tests of a folder are the test files directly in it, never those of another folder.
export const unitTestFiles = (folder: string, entries: readonly string[]): string[] =>
  entries
    .filter(isUnitTestFile)
    .toSorted()
    .map((entry) => posix.join(folder, entry));

// Returns the reason a config's `mutate` list cannot select files, or undefined when it can.
export const mutateConfigError = (mutate: unknown, configPath: string): string | undefined => {
  if (!Array.isArray(mutate)) {
    return `${configPath} needs a "mutate" list of globs.`;
  }

  if (mutate.length === 0) {
    return `${configPath} has an empty "mutate" list.`;
  }

  const hasPositive = mutate.some((glob) => typeof glob === 'string' && !glob.startsWith('!'));

  return hasPositive ? undefined : `${configPath} has a "mutate" list with only "!" globs.`;
};

// A file the cap let run with mutants to test must appear in Stryker's report with a mutant.
// Otherwise Stryker selected nothing for it, and a pass would hide the file.
export const unreportedFiles = (
  ran: readonly { path: string; mutants: number }[],
  reportedPaths: readonly string[],
): string[] =>
  ran
    .filter(({ path, mutants }) => mutants > 0 && !reportedPaths.includes(path))
    .map(({ path }) => path);
