# Weakened-test ratchet

`stomme check` compares the working tree with the target branch and reports a test that a change
weakens. Each problem names the file and the line and carries the rule `weakened-test`. The lasting
reasons are in [ADR 0011](./adr/0011-weakened-test-ratchet.md).

## What the check reports

The check reports three forms of a weakened test.

- An added test skip.
- An added lint or type-check suppression.
- A deleted test case.

The check compares the trimmed text of each added line with a marker by prefix. A marker must start
the line. Text that merely contains a marker is not reported.

The check reads `.ts`, `.tsx`, `.mts`, and `.cts` source files. It skips declaration files and paths with a hidden folder
or a `node_modules`, `vendor`, `target`, `dist`, `fixtures`, or `skeleton` folder. It compares the project folder
using paths relative to it. A project inside a larger repository compares only its own files.

| Form | Markers |
| --- | --- |
| Test skip | `it.skip(`, `test.skip(`, `describe.skip(`, `suite.skip(`, `xit(`, `xtest(`, `xdescribe(`, `it.skip.each(`, `test.skip.each(`, `describe.skip.each(`, `suite.skip.each(`, each `.skip.each` also with a template literal, `it.effect.skip(`, `it.live.skip(`, `it.scoped.skip(`, `it.scopedLive.skip(` |
| Suppression | `// eslint-disable`, `/* eslint-disable`, `// oxlint-disable`, `/* oxlint-disable`, `// @ts-ignore`, `// @ts-expect-error`, `// @ts-nocheck` |

A problem for an added line names the line in the current file. A skip produces ``adds the test
skip `{marker}`; keep the test running``. A suppression produces ``adds the suppression `{marker}`;
fix the finding instead of hiding it``.

## How a case is identified

A test case has a name. The check identifies a case by its file and its name.

A test case is a line that starts with `it(`, `test(`, `it.skip(`, `test.skip(`, `it.only(`,
`test.only(`, `xit(`, or `xtest(`. An `@effect/vitest` case starts with `it.effect(`, `it.live(`,
`it.scoped(`, or `it.scopedLive(`, or one of those with `.skip(` or `.only(`. The name is the quoted
first argument after the first `(`, and a backslash escapes the next character. The closing quote
must end the argument, start a comment, or end the line, so a computed first argument, such as
`'case ' + suffix`, is not a declaration.

A base case is deleted when no current case has the same file and name, unless a case with that
name was added elsewhere in the change. One added case exempts one deleted case of the same name. A
rename therefore counts as a deleted case, and a move to another file does not. The check reports a
deleted case at its line in the merge base, where the change forked from the target:

``deletes the test case `{name}` declared on line {line} where the change forked from `{reference}`;
keep the case, or label the pull request `stomme:deleted-tests` when its behavior is gone``

## Approving a deleted case

A pull request that removes a behavior may delete its test cases. Add the label
`stomme:deleted-tests` to the pull request. `stomme check` reads the labels from the event payload
in `GITHUB_EVENT_PATH` and then drops deleted-case problems. Added skips and suppressions stay
reported. A local run has no pull request event, so a deleted case still fails there.

The workflow that runs `stomme check` must list the `labeled` and `unlabeled` pull request types,
so a label change reruns it:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, labeled, unlabeled]
```

## When the target does not resolve

The check compares with the merge base of `HEAD` and the target ref, the commit the change forked
from. It reports one problem and fails the run when the target ref does not resolve or shares no
commit with `HEAD`. The message names the ref and asks the reader to fetch it. A failure to run `git` fails the run with its own
cause. The check never skips this gate.

A repository with no commit reports nothing, because a fresh project has no target branch yet. A CI
checkout always has a commit, so the gate still runs there.

CI must fetch the target branch. With `actions/checkout`, set `fetch-depth: 0`. [ADR
0010](./adr/0010-recorded-violations.md) requires the same for recorded violations.

## Oxlint overrides and unused directives

Oxlint `overrides` switch rules off for a set of files. The list is a ratchet only when a test fails
as soon as it grows, such as a shrink-only test over the override list. Oxlint alone does not stop a
new override, and no such test ships in this repository today. With `reportUnusedDisableDirectives`
on, Oxlint reports an unused disable directive, so a stale directive is caught. It does not prevent
a new effective directive, and it says nothing about deleted or skipped tests.

## What this check misses

The check does not report these forms. Fix them by hand.

- `it.todo` and `test.todo`.
- A conditional skip, such as `it.skipIf(...)` or `it.runIf(...)`.
- A computed name whose operator starts on the next line, such as `it('case '` and then
  `+ suffix, ...`. The check reads it as the case `case `.
- `/* @ts-ignore */`.
- A suppression in a config file, such as an Oxlint override, a Vitest `exclude`, or a test command
  flag.
- A test case whose name is not on the same line as its declaration, such as a multi-line TypeScript
  `it.each(...)`.
- An emptied test body that keeps its name.
- An untracked file that was never added to the Git index.

## Recording a problem

A `weakened-test` problem carries no key. `[[violations]]` entries need a key, so they cannot record
a weakened test. Fix the change instead.
