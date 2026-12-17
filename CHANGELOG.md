# @sqve/mutation

## 0.4.0

### Minor Changes

- [#43](https://github.com/sQVe/mutation/pull/43)
  [`0212f8f`](https://github.com/sQVe/mutation/commit/0212f8fb23d74b135768a42d50c78d74b2040cb2)
  Thanks [@sQVe](https://github.com/sQVe)! - Report newly surviving mutants after changes to
  same-name sibling tests. All Stryker peers now require `^10.1.1`, including the optional Vitest
  runner when installed. Comparisons exit 1 if the old tests cannot run with current fixtures or if
  the project sets `inPlace: true`, `buildCommand`, legacy `files` or explicit `testFiles`.

### Patch Changes

- [#38](https://github.com/sQVe/mutation/pull/38)
  [`7b93b60`](https://github.com/sQVe/mutation/commit/7b93b60fa781bf445f196b1b7b211ba9f4592029)
  Thanks [@sQVe](https://github.com/sQVe)! - Report a missing option value when a value-taking
  option is followed by another recognized switch.

## 0.3.0

### Minor Changes

- [#15](https://github.com/sQVe/mutation/pull/15)
  [`46b7b54`](https://github.com/sQVe/mutation/commit/46b7b54b2d852192f659e4da260b54f95c678a87)
  Thanks [@sQVe](https://github.com/sQVe)! - Move the shared run settings into the package. A
  project config now holds only what is particular to it, and a value the project sets still wins.

  - `concurrency` defaults to `25%` of the CPU count. Stryker's own `cpuCount - 1` starts a test
    runner per core, which timed out mutants on a large monorepo.
  - `timeoutMS: 20000`, `timeoutFactor: 4`, and `dryRunTimeoutMinutes: 20`.
  - `fileLogLevel: 'off'`.
  - `tempDirName: '.stryker/tmp'`, `cleanTempDir: true`, `incremental: true`, and
    `incrementalFile: '.stryker/incremental.json'`, so runs reuse earlier results and leave no temp
    directory behind. `audit` and `--same-folder-tests` runs turn `incremental` off, because they
    must not reuse another run's result.
  - `coverageAnalysis: 'perTest'`.

  The temp directory and the incremental file live under `.stryker/`, so ignore that folder in Git.
  The report holds only the mutants of the current diff, because Stryker's incremental file can add
  a result from an earlier run.

- [#32](https://github.com/sQVe/mutation/pull/32)
  [`253930b`](https://github.com/sQVe/mutation/commit/253930bbe69ec380adfc295c63ef6b74cc37ea88)
  Thanks [@sQVe](https://github.com/sQVe)! - Breaking change: write JSON report version 2 and
  require it in `mutation report`. Regenerate version 1 reports with mutation 0.3.0 or a producer
  that writes version 2.

### Patch Changes

- [#18](https://github.com/sQVe/mutation/pull/18)
  [`5f81e76`](https://github.com/sQVe/mutation/commit/5f81e76d9dddc61001fffc39ffcfc3b4b828a92e)
  Thanks [@sQVe](https://github.com/sQVe)! - Follow the `@sqve/stomme-ts-style` house rules in the
  code. Behavior does not change.

- [#29](https://github.com/sQVe/mutation/pull/29)
  [`8de21b9`](https://github.com/sQVe/mutation/commit/8de21b996806d83ab2d38bb431af064372cb1ea4)
  Thanks [@sQVe](https://github.com/sQVe)! - Include Vitest tests from in-root folders whose names
  start with dots.

- [#30](https://github.com/sQVe/mutation/pull/30)
  [`f17ec31`](https://github.com/sQVe/mutation/commit/f17ec3174df86d528cd642176c919a6678009621)
  Thanks [@sQVe](https://github.com/sQVe)! - Validate the Stryker report fields used by mutation
  reporting.

- [#31](https://github.com/sQVe/mutation/pull/31)
  [`0300491`](https://github.com/sQVe/mutation/commit/03004911c6cdf5f190069a79b10c582ad24b8dce)
  Thanks [@sQVe](https://github.com/sQVe)! - Read version 2 mutation reports with strict validation.
  Unsupported report versions explain how to choose a compatible reader or regenerate the report.

- [#24](https://github.com/sQVe/mutation/pull/24)
  [`cf2f969`](https://github.com/sQVe/mutation/commit/cf2f9693ab52ee30a36f75657bd932d495ed8c49)
  Thanks [@sQVe](https://github.com/sQVe)! - Give each Stryker run its own temporary folder as
  `TMPDIR`, `TMP`, and `TEMP`, and remove it after the run, whether Stryker succeeds or fails.
  Folders that tests create in `os.tmpdir()` no longer stay behind when Stryker kills a test that
  hangs. If the command cannot remove the folder, it names the folder on stderr and still writes the
  report.

- [#33](https://github.com/sQVe/mutation/pull/33)
  [`68e15f7`](https://github.com/sQVe/mutation/commit/68e15f7f2ba047d4fc293f3583d204a4abfc9270)
  Thanks [@sQVe](https://github.com/sQVe)! - Changed mode now exits successfully when mutants
  survive, matching audit mode.

## 0.2.0

### Minor Changes

- [#13](https://github.com/sQVe/mutation/pull/13)
  [`c32285c`](https://github.com/sQVe/mutation/commit/c32285c362785cda25eb7b75896d1c3492a5fd37)
  Thanks [@sQVe](https://github.com/sQVe)! - Add a `report` command that reads a shared mutation
  report, ranks survivors, prints GitHub warning annotations, and writes Markdown for a pull request
  comment, plus a composite GitHub Action that posts or updates the comment. Each survivor in the
  JSON report now has a `group`: `controlFlow`, `value`, or `literal`.

## 0.1.3

### Patch Changes

- [#11](https://github.com/sQVe/mutation/pull/11)
  [`6d93424`](https://github.com/sQVe/mutation/commit/6d9342477d578f8bedee34ff5990c63f1e4969b0)
  Thanks [@sQVe](https://github.com/sQVe)! - Skip the string mutants of a message pushed onto a
  `problems`, `messages`, `errors`, `warnings`, `issues`, or `failures` array in
  `tauMessageIgnorer`. Strings pushed onto other arrays, or onto a member such as `this.problems`,
  keep their mutants.

## 0.1.2

### Patch Changes

- [#9](https://github.com/sQVe/mutation/pull/9)
  [`1c34352`](https://github.com/sQVe/mutation/commit/1c34352f052ad89078ca92aa2b465bfde2d2928c)
  Thanks [@sQVe](https://github.com/sQVe)! - Fail the run with an error when Stryker reports a
  mutant status the gate does not know, such as `Pending`, instead of passing.

## 0.1.1

### Patch Changes

- [#5](https://github.com/sQVe/mutation/pull/5)
  [`a95479f`](https://github.com/sQVe/mutation/commit/a95479fbf76d16066847b153c62b6de4825baf41)
  Thanks [@sQVe](https://github.com/sQVe)! - Correct the README on defaults: the command always adds
  the ignorer and its plugin, even to `plugins` and `ignorers` lists you set. Only `ignoreStatic`
  and `timeoutMS` take your value.

## 0.1.0

### Minor Changes

- [#1](https://github.com/sQVe/mutation/pull/1)
  [`734e5e2`](https://github.com/sQVe/mutation/commit/734e5e27bf94b459ce44c87e9590927db96cb571)
  Thanks [@sQVe](https://github.com/sQVe)! - Add the `mutation` command. It runs StrykerJS on the
  lines a Git diff changes, or on whole files, with the Vitest or the Bun runner, and prints a JSON
  report. The package also exports the `tauMessageIgnorer` Stryker plugin as
  `@sqve/mutation/ignorer`.

### Patch Changes

- [#3](https://github.com/sQVe/mutation/pull/3)
  [`1fdd236`](https://github.com/sQVe/mutation/commit/1fdd236980f5ab2f10013615cf7854c63a4cadc4)
  Thanks [@sQVe](https://github.com/sQVe)! - Leave files that the Stryker config's `ignorePatterns`
  ignores out of the changed scope, matching Stryker's own rules, instead of reporting them as
  unmutated. With `--same-folder-tests`, refuse an unsupported runner before any folder runs, even
  when a changed file's folder has no tests.

- [#4](https://github.com/sQVe/mutation/pull/4)
  [`53c5db9`](https://github.com/sQVe/mutation/commit/53c5db9534495de1293ca15485cef78fa9b886b7)
  Thanks [@sQVe](https://github.com/sQVe)! - Match `mutate` globs that start with `./` or `../`, and
  absolute globs, for both inclusion and `!` exclusion, as Stryker does. Before, such a config
  silently dropped every changed file. With `--same-folder-tests` and the Bun runner, ignore a
  top-level `testFiles` in the config, so only the tests in the folder run. Refuse a config that
  names an ignorer other than `tauMessageIgnorer` when `--max-mutants` or `--same-folder-tests` is
  set, because the mutant count cannot apply it.

  Fail the status for a false survivor, as for a survivor. A static mutant that makes a Vitest test
  skip itself looks the same as a test file load failure in Stryker's report, so it can no longer
  hide a real survivor.
