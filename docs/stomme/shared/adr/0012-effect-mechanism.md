# ADR 0012: Effect for errors and services under the `effect` layer

**Date**: 2026-12-06\
**Status**: Accepted\
**Related**: [ADR 0005 (Typed results, throws for bugs, and parsing once)](./0005-results-and-parse-once.md),
[ADR 0006 (Narrow side effects, as records of functions by default)](./0006-side-effect-records.md),
[ADR 0007 (Test placement, names, and fakes)](./0007-test-placement-and-fakes.md)

## Context

This ADR applies only to a package of a project that selects the `effect` layer, where the
package's source imports `effect` or an `effect/*` module.

Effect carries typed failures in an error channel, and it provides side effects as services through
layers. It meets the principles of ADRs 0005 and 0006, but not their default mechanisms. A layer is
a service container, which the default mechanism of ADR 0006 forbids. Code that used Effect and
also kept the default mechanisms would have two error styles and two ways to pass an effect.

A project can mix packages that use Effect with packages that do not, so the layer cannot apply to
the whole project.

## Decision

The `effect` layer replaces the default mechanisms of ADRs 0005 and 0006 with Effect in every
package that imports `effect` or `effect/*`. The `effect` layer's guide states the detailed rules;
this ADR records the architectural choices behind them.

### Where Effect applies

Functions that perform I/O or return failures a caller branches on return an `Effect` with explicit
success, error, and service types. Generator functions use `Effect.fn` so each call carries a named
span and stack frame. Domain calculations remain plain functions so core logic stays testable
without an Effect runtime. Only entry points and individual tests run an `Effect`.

### Errors

Typed caller-handled failures use `Schema.TaggedError` so errors can cross serialization boundaries
such as HTTP APIs or RPCs without a second schema. Platform errors stay unwrapped unless a caller
branches on a specific wrapped condition. Bugs fail as defects outside the error channel. Untrusted
inputs are parsed once at entry with Effect Schema (or a checked binary frame decoder that reports
tagged errors).

### Services

Code yields each side-effect service where it is used so function signatures expose required
services. Entry points provide layers once, except in `ui` and `app` roles where a dependent layer
may let components own domain service lifetimes.

### Tests

Tests run Effects through `@effect/vitest` (`it.effect`), giving each test its own scope, test
clock, and schema-based property testing. Each test provides or builds its own layers inside its
scope so state never leaks between tests. File tests use the real platform layer per
[ADR 0007](./0007-test-placement-and-fakes.md), faking only operations the real boundary cannot
produce.

### Diagnostics

Effect packages typecheck with `effect-tsgo` (`@effect/tsgo`) with errors, warnings, and
suggestions failing the check. This catches Effect-specific mistakes that plain `tsc` accepts, such
as unexecuted Effects or incomplete signatures.

## Consequences

### Positive

- A signature shows a function's typed failures and required services, and the compiler checks both.
- File access, processes, and the clock come from one library.
- The principles of ADRs 0005 and 0006 hold unchanged.

### Negative

- A reader must know generators and Effect's three type parameters to follow I/O code.
- Effect is a large dependency, and its major versions rename API.
- A project with Effect and plain packages follows two mechanisms, one per package.
- `@effect/tsgo` must support a TypeScript version before a project can upgrade to it.
- A new `@effect/tsgo` version may add suggestions that fail the check until the code follows them.

## Alternatives considered

### Effect with records of functions

Use Effect for errors, and pass side effects as the records of the default mechanism. Rejected
because Effect's file system, process, and clock are already services, so each would need a
hand-written record around it, and the services type would no longer list a function's effects.

### `Data.TaggedError` for every failure

Define typed errors with `Data.TaggedError` instead of `Schema.TaggedError`. Rejected because
`Data.TaggedError` instances cannot be encoded, so any error crossing a boundary later needs a
second schema.

### An error class around every platform error

Wrap each failed file or process operation in a project error class. Rejected because no caller
tells these failures apart, and the platform error already names the operation and the path.

### Plain Vitest through one shared helper

Run each `Effect` with `Effect.runPromise` in a project helper, and assert on the result. Rejected
because each project rebuilds what `@effect/vitest` gives: a scope per test, a test clock, and
property tests from schemas.

### A layer shared by a suite

Provide a suite's services once with `layer()` from `@effect/vitest`. Rejected because the suite
shares one instance of each service, so state that one test leaves behind reaches the next test.

### Effect diagnostics in the editor only

Add the language service plugin for editors, and keep plain `tsc` in the check. Rejected because a
diagnostic that only an editor shows does not stop a change that breaks it.

### The layer for the whole project

Apply the `effect` layer to every package of a project that selects it. Rejected because a project
can keep packages that do plain I/O, and they would break every Effect rule.
