# ADR 0005: Typed results, throws for bugs, and parsing once

**Date**: 2026-11-15\
**Status**: Accepted\
**Related**: [ADR 0004 (Shared roles, TypeScript, and framework layers)](./0004-roles-languages-and-layers.md)

## Context

Agents and scripts call project tools many times at once, and each call must fail in a way the caller
can read. A hand-edited file can be broken, and the tool must keep running when it is.

Data enters from files, config, command output, and outside services. None of it can be trusted until
it is parsed. When each function checks the raw data it receives, the checks repeat, and one caller
misses one.

Some libraries carry failures in their own typed channel instead of the return value. A project that
uses one cannot also return discriminated unions without two styles for one job.

## Decision

A caller sees in a function's type each outcome it branches on, a bug fails where it happens, and
untrusted data is parsed once at the boundary. The default mechanism below says how plain
TypeScript does this. A selected layer may replace the default mechanism, as
[ADR 0004](./0004-roles-languages-and-layers.md) allows.

### Outcomes a caller branches on

- A function's type names each outcome that a caller branches on.
- A test that tells failures apart counts as a caller that branches.
- Turn an error into user text once, at the boundary that shows it.

### Bugs

- Fail where the bug happens, and never report a bug as an outcome a caller branches on.
- Checks for impossible states run in every build. Never use them to check input.

### Parse once

- Parse untrusted data once, where it enters, then check its meaning there. Pass trusted types
  inward, so code inside the boundary needs no defensive checks.
- Validate every identifier at its boundary and pass the validated value inward. Give it its own
  type only when a concrete signature shows a real risk of mixing values up. Construct that type
  only through a validating function at the boundary.

### Default mechanism

- A function returns a discriminated union of the outcomes a caller branches on.
- Throw for invalid input and failed operations that no caller tells apart. Add an `Error` subclass
  only when production code catches that exact condition.
- Throw where a bug happens.

## Consequences

### Positive

- A caller sees each outcome it must handle in the function's type.
- A bug fails where it happens, in every build.
- Code inside a boundary trusts its types.
- A project that carries failures in a typed channel follows the same principles without a second
  style.

### Negative

- Results add code at every call that can fail.
- Checks that run in release builds must stay cheap.

## Alternatives considered

### Throws for every failure

Throw for every failure. Rejected because callers cannot see from a signature which outcomes to
expect.

### Typed results for every failure, bugs included

Use typed results everywhere, bugs included. Rejected because impossible states would spread checks
through every caller, and a bug would read like an expected outcome.

### A generic result type in TypeScript

Add a shared `Result` type to TypeScript code and migrate to it. Rejected because a discriminated
union already names each outcome, and a migration would touch working code for no caller's gain.

### Assertions only in debug builds

Use assertions that run only in debug builds. Rejected because a broken state in a release build
would go on silently and fail later, far from its cause.

### Each caller parses its own input

Let each function check the raw data it receives. Rejected because each caller would repeat the
checks, and one caller would miss one.

### One mechanism for every project

Make the default mechanism the only one. Rejected because a project that uses a library with its own
typed error channel would need its own ADR to override this one.
