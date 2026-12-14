# ADR 0002: Capability modules with a project-owned import table

**Date**: 2026-11-15\
**Status**: Accepted\
**Related**: [ADR 0003 (Owner folders, entry files, and file names)](./0003-owner-folders-and-file-names.md),
[ADR 0004 (Shared roles, TypeScript, and framework layers)](./0004-roles-languages-and-layers.md),
[ADR 0006 (Narrow side effects, as records of functions by default)](./0006-side-effect-records.md)

## Context

Agents build features as slices in parallel branches. Each slice adds the shared helper it needs, so
the same helper appears in several files, and shared files import each other in whatever direction
was convenient. A reader cannot tell which file owns a concept or which files may depend on it.

Folders such as `domain/`, `application/`, and `adapters/` describe layers, but they do not say who
owns a job. A rule that lives only in prose drifts, because agents copy nearby code. Boundaries need
a mechanical check.

Each project has its own capabilities, so the shared rules cannot name the modules. They can only say
how a project names them and which directions they may take.

## Decision

Shared production code forms a closed list of capability modules. An import table owned by the
project allows one direction between them. The project keeps the list and the table in a bounded
field in `stomme.toml`, and a check refuses any use that crosses the table. Naming the modules and
their edges in one place gives every agent the same answer to "where does this go" and "may this use
that".

### Modules and the table

- A capability module owns one job, such as a store, a parser, or a client for an outside service.
  Its name is the project's choice.
- The table lists each module and the modules it may use. A new shared production file joins a listed
  module or the change adds a row.
- Test support under `tests/` needs no module row when it is outside the source root. In a package,
  put `tests/` beside `src/`. Without a `package.json`, the module-table check treats a file's
  nearest `src/` ancestor as its source root.
- Production code must not import test support. This is part of the project-local `fixture-import`
  rule.
- An edge that keeps the table's directions is a table edit. An edge that reverses a listed direction
  needs a project ADR.
- When the check reports a use, change the table or the module list instead of silencing the check.
- A project keeps a table only when its full check enforces it. The table lives in `stomme.toml`
  alone. Do not copy it into an ADR or another file.

### Rows

- A row claims one file or one folder by its path. A folder row claims every file below it, except
  the files that a row with a longer path claims.
- Every path in a row exists.
- A row is closed or open. Other modules use a closed folder module through its entry file and the
  files its row lists as public. Every file of an open module is public.
- A folder module's entry file is named after its folder, as
  [ADR 0003](./0003-owner-folders-and-file-names.md) says. The row does not name it.

### Dependency direction

- Modules that hold pure rules use no I/O module and do no I/O of their own. The caller reads the
  clock, randomness, and the environment and passes them in as facts.
- I/O modules use pure modules, not each other. They reach each other through the effect mechanism
  of [ADR 0006](./0006-side-effect-records.md).
- A module imports another module only through the files that module makes public.
- Roles add default directions between their paths, as
  [ADR 0004](./0004-roles-languages-and-layers.md) says. A row cannot allow an edge that a role
  direction forbids.
- Module boundaries need no interfaces.

### Code placement

- Feature code stays with its feature. Code moves to a shared module only once two existing
  consumers need it.
- Types live in the module that owns them. Do not add a shared `types`, `utils`, or re-export-only
  module.

### Existing projects

A project that adopts these rules may record its current violations by path and rule in a bounded
field in `stomme.toml`. The list may only shrink.

## Consequences

### Positive

- One list and one table answer where shared code goes and which modules may depend on it.
- The check refuses a wrong use at check time, so the structure does not rely on review.
- Pure modules run in tests without fakes.
- A folder row covers a whole folder, so a module with many files needs one row.

### Negative

- A new shared module or edge needs a table change, which adds a step for small helpers.
- The import check cannot detect direct I/O in a pure module, such as a call to `Date.now()`.
- A project with existing violations carries a list until it removes them.
- An open module has no private files, so other modules may come to depend on any of its files.

## Alternatives considered

### Layer folders

Use layer folders such as `domain/`, `application/`, and `adapters/`. Rejected because the folder
names say little about who owns a job, and they invite empty scaffolding.

### Import rules written only in docs

Describe the allowed edges in a document and rely on review. Rejected because agents copy nearby
code, and a rule without a check drifts.

### Rows that name only an entry file

Let a row name its entry file and treat it as a folder only when the entry is named after its
folder. Rejected because a row whose entry had another name covered one file, and the rest of the
folder belonged to no module.

### A documented copy of the table

Keep the table in a project ADR as well, and check that both copies agree. Rejected because the
copies need edits in step, and the checked table already answers the same question.

### One shared list of module names

Let stomme name the capability modules every project must have. Rejected because projects own
different capabilities, and a shared list would force names that fit no project.
