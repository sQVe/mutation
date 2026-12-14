# ADR 0003: Owner folders, entry files, and file names

**Date**: 2026-11-15\
**Status**: Accepted\
**Related**: [ADR 0002 (Capability modules with a project-owned import table)](./0002-capability-modules.md)

## Context

[ADR 0002](./0002-capability-modules.md) decides which modules exist and which may use which. It says
nothing about how code is arranged inside a module. Without a rule, features go into a few central
files.

Agents write most features as slices that run in parallel branches. When every slice edits the same
central file, the branches conflict there, and a reader must scan one long file to find one feature.
The conflicts come from shared editing paths, not from size.

File names that mix word orders inside one module hide which file is the entry and which files
belong together. A strict rule that puts the owner noun first in every name fixes mixed modules, but
it makes some established names worse. A name such as `incompleteReport` becomes `reportIncomplete`,
and a reader can no longer tell the owner from the name.

## Decision

Each module grows from a flat file into a folder with an entry file, owner behavior lives in private
files named for their job, and no module has a catch-all file.

### Folders and entry files

- A module is a flat file until it owns two production source files. Then it becomes a folder whose
  entry file is named after the folder. Count only the module's own production files. A file claimed
  by a row with a longer path counts toward that row's module.
- When flattening `x/x.ts` to `x.ts`, move or rename the remaining `x/` folder if production files
  sit directly inside it. The `entry-outside-folder` rule applies regardless of which rows own them.
- The entry file for `report/` is `report/report.ts`. Source folders hold no `index` files.
- Other modules use a closed folder module through its entry file and the public files its row
  lists in `stomme.toml`. An open module makes every file public, as
  [ADR 0002](./0002-capability-modules.md) says. Tests may use private files.
- An entry file may re-export the public API from the module's other files. It is still named after
  its folder.
- A folder that only groups modules is not a module and has no entry file.

### Owners and coordinators

- An owner is a user-facing noun for behavior that changes on its own, whether an entity or a
  capability. Use the same noun for it in every module.
- Infrastructure that belongs to no feature has its own owner noun, such as `lock` or `clock`.
- An owner may have several files, one per behavior that changes on its own, such as parsing,
  transitions, and effects. Keep a resource's lifetime or one state machine in one file.
- An owner's files may stay flat beside other files. When a family grows large, review asks whether
  it needs its own folder, as [ADR 0009](./0009-advisory-review-signals.md) says.
- An entry file is the module's coordinator. It holds the public API, dispatch, lifecycle, and the
  order that must stay central, and no owner-specific behavior. A feature edits it only to register a
  command, an action, or a layout slot, or to change a public contract.

### No catch-all files

Do not add `types`, `utils`, `helpers`, or `common` files. Do not add a file that only re-exports,
except a module's entry file. Do not split a module by kind of code, such as `types`, `handlers`,
and `parsers`. Code lives with the owner it serves.

### File names

- Use camelCase for TypeScript files. Use PascalCase only when the file mainly exports one class
  with the same name, or one component that a selected layer names in PascalCase.
- Use one noun for one concept inside a module. Flat files about the same concept form one local
  family that shares its noun, such as `report` and `reportIncomplete`, or `verify` and
  `verifyDecisions`.
- A file inside a folder does not repeat the folder's noun, because the path already says it. Write
  `feedback/diff.ts`, not `feedback/feedbackDiff.ts`. Only the entry file repeats it.
- No file reverses its module's name, such as `captureReview` beside `reviewCapture`.
- A noun alone names what the file holds, such as `record`. A plural noun alone names a collection.
- Keep an established domain phrase when it matches a config key or an exported concept, such as
  `allowedModels`. The owner noun need not come first in every name.
- Rename an existing file only for a real ambiguity, in its own small change, after checking active
  unlanded work and the file's importers.
- Use kebab-case under `docs/`. ADRs use the `NNNN-kebab.md` form.
- Use uppercase file names only when an outside convention requires them, such as `LICENSE`,
  `README.md`, and `TEMPLATE.md`.

## Consequences

### Positive

- Parallel slices for different owners edit different files, so they conflict less.
- The path shows a module's size, and a reader can tell its entry from its other files.
- A reader finds a feature by its noun, and finds one concept under one noun.
- Coordinators stay short because they hold dispatch and ordering only.

### Negative

- One feature spans several small files, so a change opens more files.
- A module's second file moves its first file, which touches every use of it.
- Each new command or layout slot still edits its coordinator once to register.
- Which noun names a concept is a judgment call, and two slices can pick different nouns for one
  feature.
- File names repeat across folders, such as `feedback/diff.ts` and `review/diff.ts`, so a reader
  needs the path to tell them apart in an editor tab or a stack trace.

## Alternatives considered

### Keep growing the central files

Keep one file per module and rely on review to keep it readable. Rejected because every parallel
slice would edit the same blocks.

### Split by kind of code

Use files such as `types`, `handlers`, and `parsers` inside each module. Rejected because one feature
would spread across every file, and a shared `types` file becomes a catch-all.

### One folder per feature across modules

Use one folder per feature that holds its store, command line, and UI code. Rejected because pure and
UI code would share a folder, and the import table could no longer tell them apart.

### Owner noun first in every file name

Require `<owner><job>` for every private file. Rejected because it made established names worse, such
as `incompleteReport` turning into `reportIncomplete`, while the local-family rule already keeps one
concept's files together.

### Owner noun in every file inside a folder

Name each file inside a folder `<owner><job>`, such as `feedback/feedbackDiff.ts`. Rejected because
the path already names the owner, and the repeated noun makes every name longer without telling the
reader anything new.

### Check that each noun family sits in its owner's folder

Report every file that shares an owner's noun and sits outside the owner's folder. Rejected because
a name-prefix match flagged correct families, such as `verify` beside `verifyDecisions`, and
projects recorded most reports as violations instead of moving files.

### Rename on touch

Rename a file to the current rules whenever a change touches it. Rejected because a rename changes
importers and tests, so it widens the merge surface of the very feature work that overlaps other
branches.
