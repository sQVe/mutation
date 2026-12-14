# ADR 0006: Narrow side effects, as records of functions by default

**Date**: 2026-11-15\
**Status**: Accepted\
**Related**: [ADR 0004 (Shared roles, TypeScript, and framework layers)](./0004-roles-languages-and-layers.md),
[ADR 0007 (Test placement, names, and fakes)](./0007-test-placement-and-fakes.md)

## Context

Projects run outside tools, read and write files, take locks, and read the clock. Tests must run
without a network, an account, or a second machine.

A test of a refused action must show that no command ran and no file changed.

A broad set of effects that every module can reach couples all modules, and a signature no longer
shows what a module touches. Some libraries already provide side effects through their own typed
mechanism, and a project that uses one cannot also pass hand-written records without two styles for
one job.

## Decision

A module reaches only the side effects it names, code that uses an effect does not build it, and
tests fake the boundary. The default mechanism below says how plain TypeScript does this. A selected
layer may replace the default mechanism, as [ADR 0004](./0004-roles-languages-and-layers.md)
allows.

### Narrow effects

- A module names only the effects it uses. Its signature shows effects its mechanism represents as
  requirements.
- Code that uses an effect does not build its production version.
- Tests replace only the effects a module uses, with fakes and a fake clock.
- A long-running effect is a network call, a child process, or a wait loop. It accepts a
  cancellation signal that its owner sets.
- Reading the environment is an effect that a module names. In Effect, a module names it with
  `Config`, and the entry point provides `ConfigProvider`.

### Outside tools

Outside tools run as argument lists, never through a shell string. A shell string mixes data with
syntax, so an argument can change the command.

### Default mechanism

- Side effects reach a module as a narrow record of functions that the module declares for itself,
  as an object type of functions beside its own code.
- An action that needs a lock, a file write, and the clock declares a record with those three
  functions and nothing else.
- The entry point builds the production functions. Tests pass fakes.
- Do not use service containers or interfaces with one implementation.

## Consequences

### Positive

- A function signature shows which effects its mechanism represents as requirements.
- Tests pass only the fakes a module uses, and record calls to assert after the action.
- A project that uses a library with its own effect mechanism follows the same principles without a
  second style.

### Negative

- Under the default mechanism, two consumers of the same effect declare similar records.
- Under the default mechanism, the entry point wires every record by hand.

## Alternatives considered

### Adapter interfaces and a service container by default

Use adapter interfaces or a container that holds every service as the default mechanism. Rejected
because each has one production implementation, so the extra type adds no choice.

### One shared effects record

Use one record of effects for the whole app. Rejected because every consumer could reach every
effect, and one type would couple all modules.

### Direct calls with mocking libraries

Make direct calls inside each module, and replace them in tests with a mocking library. Rejected
because tests would depend on global state, and pure modules would gain I/O.

### One mechanism for every project

Make the default mechanism the only one. Rejected because a project that uses a library whose
effects are already services would wrap each one in a record, and would need its own ADR to
override this one.
