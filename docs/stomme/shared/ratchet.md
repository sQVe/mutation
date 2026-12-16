# Weakened-test ratchet

`stomme check` compares the working tree against the target branch and fails with `weakened-test`
when a change weakens tests. See [ADR 0011](./adr/0011-weakened-test-ratchet.md) for the design
reasons.

## What the check reports

`stomme check` reports three forms of test weakening:

- Adding a test skip (such as `it.skip`, `test.skip`, `describe.skip`, `xit`, `xtest`, `xdescribe`,
  `.skip.each`, or `@effect/vitest` `.skip` forms).
- Adding a lint or typecheck suppression (`eslint-disable`, `oxlint-disable`, `@ts-ignore`,
  `@ts-expect-error`, or `@ts-nocheck`).
- Deleting an existing test case.

Added skips and suppressions are matched by prefix on each trimmed added line. Text that only
mentions a marker later on the line is ignored.

The check scans `.ts`, `.tsx`, `.mts`, and `.cts` files relative to the project folder. It skips
declaration files, hidden folders, and `node_modules`, `vendor`, `target`, `dist`, `fixtures`, and
`skeleton` folders.

## How a test case is identified

The check identifies each test case by its file path and quoted first-argument name. It matches
lines starting with standard test calls (`it`, `test`, `xit`, `xtest`, and `.skip`/`.only`
variants) or `@effect/vitest` calls (`it.effect`, `it.live`, `it.scoped`, `it.scopedLive`, and
`.skip`/`.only` variants). Computed names such as `'case ' + suffix` are ignored.

A base test case counts as deleted when no current case in the same file shares its name. One added
case with the same name elsewhere in the diff exempts one deleted case. Moving a test to another
file passes, while renaming a test counts as a deletion.

## Approving a deleted case

When a pull request removes a behavior and its tests, add the `stomme:deleted-tests` label to the
pull request. `stomme check` reads pull request labels from `GITHUB_EVENT_PATH` and ignores
deleted-case problems only. Added skips and suppressions still fail. Local runs have no pull
request payload, so deleted cases still fail locally.

Configure pull request workflows that run `stomme check` with `labeled` and `unlabeled` triggers so
label changes re-run the check:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, labeled, unlabeled]
```

## Target branch resolution

The check compares against the merge base of `HEAD` and the target ref
([ADR 0010](./adr/0010-recorded-violations.md)). If the target ref does not resolve or shares no
history with `HEAD`, `stomme check` reports a problem naming the ref and fails. A `git` failure
also fails the run; the gate never skips silently.

A repository with no commits yet reports nothing. In CI, fetch the target branch (`fetch-depth: 0`
in `actions/checkout`).

## Oxlint overrides and unused directives

Oxlint `overrides` can turn rules off for matching files, and Oxlint alone does not stop new
overrides unless a project adds a shrink-only test for its override list. With
`reportUnusedDisableDirectives` enabled, Oxlint flags stale disable comments, but it does not block
new active directives or deleted tests.

## What this check misses

Catch these cases in review:

- `it.todo` and `test.todo`.
- Conditional skips such as `it.skipIf(...)` or `it.runIf(...)`.
- Multi-line computed names where the operator starts on the next line (the check reads the
  first-line string as the case name, such as `case ` for `it('case '` followed by `+ suffix`).
- Block-comment `/* @ts-ignore */`.
- Config-level suppressions such as Oxlint overrides, Vitest `exclude`, or CLI test flags.
- Multi-line test declarations whose name is not on the first line (such as multi-line `it.each`).
- Emptied test bodies that keep their names.
- Untracked files never added to the Git index.

## Recording a problem

`weakened-test` problems carry no key, so `[[violations]]` cannot record them. Fix the change
instead.
