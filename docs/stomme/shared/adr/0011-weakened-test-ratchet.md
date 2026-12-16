# ADR 0011: A weakened-test ratchet against the target branch

**Date**: 2026-11-26\
**Status**: Accepted\
**Related**: [ADR 0010 (Recorded violations with a stale check and a growth gate)](./0010-recorded-violations.md)

## Context

A test suite protects a change only while its cases keep running. A change can weaken the suite in
three ways that still compile and still pass the other tests: it skips a test, it hides a finding
behind a lint or type-check suppression, or it deletes a case. None of those forms is visible in the
change's own test run, because the weakened case no longer runs or no longer exists.

A rule that reads only the current tree cannot tell a new skip from an old one. The comparison needs
a baseline outside the change, so the change cannot approve its own weakening.

## Decision

`stomme check` reports one rule, `weakened-test`, for a change that adds a test skip, adds a lint or
type-check suppression, or deletes a test case against the target branch.

The check compares the working tree against the merge base of `HEAD` and the target ref, using the
same target resolution as [ADR 0010](./0010-recorded-violations.md). A missing target ref fails the
check so the gate never skips silently. A repository with no commits yet reports nothing; CI always
has a commit, so the gate runs there.

The check identifies a test case by its file and its name. A rename therefore counts as a deleted
case, while a move to another file does not. A deleted case is reported at its line in the merge
base.

Detection uses bounded text matching on added lines and test declarations in both trees, not a
framework-specific parser.

The problems carry no key. `[[violations]]` entries require a key, so weakened tests cannot be
recorded as existing debt and must be fixed in the change.

A test case deleted together with the behavior it covered is a valid change. The approval for it
lives outside the commit: the pull request label `stomme:deleted-tests`. The check reads the labels
from the GitHub event payload in `GITHUB_EVENT_PATH`, with no token or network call. With the label,
the check drops deleted-case problems only. Skips and suppressions stay reported, because a removed
behavior never needs one. Without a readable pull request event, such as in a local run, a deleted
case fails. A project's CI must list the `labeled` and `unlabeled` pull request types, so a label
change reruns the check.

## Consequences

### Positive

- A change cannot accept its own weakened test by editing a baseline in the same commit.
- A solo owner can approve a deleted case, and the approval is visible on the pull request.
- One rule holds the three forms, so a project cannot keep one form enforced and another recorded.
- A rename is visible as a deleted case, and a move stays allowed.
- The text rules are small and need no test-framework dependency.

### Negative

- The check needs the target branch in the local Git repository, and CI must fetch it.
- Text matching misses forms that a real parser would see, such as a test name on another line.
- The check cannot record an accepted skip or suppression, so a project must fix the change.
- Anyone who can label the pull request can approve a deleted case, the author included.
- A pull request that edits its own workflow can set `GITHUB_EVENT_PATH` and approve its deletions,
  as such an edit can bypass any check the workflow runs. Review workflow changes.

## Alternatives considered

### Keyed `[[violations]]` exceptions

Add a key on each problem so projects can record an accepted skip, suppression, or deletion.
Rejected because the recorded list exists for existing debt, whereas a new skip or deleted test is
a choice in the current change.

### A committed baseline snapshot

Store current skips and test cases in a committed snapshot file. Rejected because a change can edit
the snapshot in the same commit as the code it hides.

### An approving review instead of a label

Require an approving pull request review to allow deleted test cases. Rejected because GitHub
forbids approving your own pull request, blocking solo owners, and reading reviews needs an API
call and token.

### An approval in a workflow input or environment variable

Pass an environment variable in the workflow to allow deleted test cases. Rejected because the
change can edit the workflow to approve itself, and `workflow_dispatch` inputs do not run on pull
requests.

### A parser per test framework

Parse every test framework with a dedicated AST parser. Rejected because it adds dependencies and a
parser per framework, while bounded text matching covers common declarations and the guide lists
the gaps.
