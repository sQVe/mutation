# ADR 0001: Give Stryker a temporary folder outside its sandbox

**Date**: 2026-12-03\
**Status**: Accepted

## Context

Tests often create folders in `os.tmpdir()` and remove them in a cleanup hook. When a mutant makes a
test hang, Stryker kills the worker after its timeout, so the hook never runs and the folders stay.
No cleanup inside the worker survives the kill, so only the process that starts Stryker can remove
them.

## Decision

The command creates a fresh folder in the system temporary folder for each Stryker run, passes it to
Stryker as `TMPDIR`, `TMP`, and `TEMP`, and removes it after the run, whether Stryker succeeds or
fails.

Stryker's workers inherit the environment, and Node reads these variables on each `os.tmpdir()`
call, so the tests' folders land inside the command's folder. Setting all three covers POSIX, which
reads `TMPDIR`, and Windows, which reads `TEMP` or `TMP`. A test may take away permissions inside
its folder, so removal gives the owner's permissions back to each folder when the first attempt
fails. It never follows symbolic links out of the folder.

## Consequences

### Positive

- A killed test leaves no folder behind once the command finishes.
- The project's tests and Stryker config need no change.

### Negative

- Tests see a different `os.tmpdir()` during a mutation run than in a normal test run.
- If the command itself is killed, the folder stays.

## Alternatives considered

### A folder inside Stryker's sandbox

Point `TMPDIR` into `tempDirName` and let Stryker remove it. Rejected because the sandbox is the
project root during a run, so a test that reads the package root would count the folder as source.
Stryker's `cleanTempDir` also keeps the sandbox after a failed run.
