# ADR 0004: Shared roles, TypeScript, and framework layers

**Date**: 2026-11-15\
**Status**: Accepted\
**Related**: [ADR 0002 (Capability modules with a project-owned import table)](./0002-capability-modules.md)

## Context

Language, framework, and application shape are independent choices. A project can combine
frameworks, or provide both a desktop app and a command line tool. Treating each combination as one
category would make the shared rules grow with combinations rather than with the rules they hold.

Some parts recur in every project with the same shape: the core that holds the domain, the user
interface, the command line entry, and so on. When each project names these parts its own way, a
shared rule such as "the command line does not depend on UI code" cannot name them.

Capabilities differ from project to project. A shared name for a capability would fit some projects
and mislead others.

## Decision

Each project declares one language, an unordered set of framework layers, and paths for a fixed set
of shared roles in `stomme.toml`. Shared rules name roles and languages. Capability names stay with
the project.

### Roles

The shared roles are exactly `core`, `ui`, `kit`, `app`, and `cli`. A project maps each role it has
to one path in the `[roles]` table of `stomme.toml`. A project may have any subset, so the table
says whether it has an app, a command line tool, both, or neither.

- `core` holds the domain: its types, rules, and the I/O that every entry point shares. It depends on
  no other role. <!-- role:core -->
- `ui` holds the project's views and UI state. It depends on `core` and
  `kit`. <!-- role:ui -->
- `kit` holds reusable UI building blocks with no domain logic, such as wrapped components. It
  depends on no other role. <!-- role:kit -->
- `app` is the graphical entry point. It wires effects and owns the app's lifetime. It may depend
  on every other role. <!-- role:app -->
- `cli` is the command line entry point. It depends on `core` and on no UI role. <!-- role:cli -->

Code uses a role's name in the language's normal case. A project names the capability modules inside
a role itself, as [ADR 0002](./0002-capability-modules.md) says. The role list is closed, so a shared
rule can rely on it. Adding a role is a change to this ADR.

The import check enforces these directions between role paths, with or without module rows. A
file belongs to the role whose path holds it. Code outside every role path is not checked by them.
The check follows relative paths in `import` and `export` statements, `import()` with a literal
path, and import types. It does not follow `require()`, `import x = require()`, or an import of
another workspace package by its name. A role's folder may have any name.

### Language

The only supported language is `typescript`. It has one coding guide, and its language rules apply
to TypeScript projects.

### Layers

A framework layer adds rules for one framework. A project selects its layers as an unordered set.

- Layers only add or narrow rules, with two exceptions: one selected layer may replace a marked
  default mechanism, and a layer may replace another layer's rule where that rule allows it. Each
  rule has one owner and one ID, so combining layers cannot create competing definitions of a rule.
- A shared ADR may mark one section as its default mechanism. A selected layer may replace that
  section, and nothing else in a shared ADR. At most one selected layer replaces a given default,
  so two layers that replace the same one conflict.
- A layer's rule may allow a layer that requires it to replace that rule in named roles. A layer
  replaces another layer's rule only where that rule allows it.
- A layer belongs to one language. Selecting a layer of another language is an error.
- Conflicts count in both directions, even when only one layer declares the conflict.
- A layer that requires another layer does not add it. A missing required layer is an error, so the
  selection stays under the project's control.
- Layer order never changes meaning.
- A project that uses a framework without its layer fails `layer-declared`. Each layer names the
  signal that detects its use, and use through any other signal is not detected.

A wrong language, a conflicting pair, or an unknown layer is a broken installation, not an absent
one. Rejecting these choices keeps fallback behavior from hiding invalid shared rules.

## Consequences

### Positive

- Projects can combine frameworks without a new category for every combination.
- Shared rules can say which roles may depend on which, and every project reads them the same way.
- A project with roles and no module rows still has its role directions checked.
- Roles describe the shape of a project without a second declaration of the same choice.

### Negative

- A project whose parts do not fit the five roles must map its paths onto the closest ones, or leave
  a part outside every role.
- Project owners must list required layers themselves.
- Layers cannot override shared rules to fit an incompatible choice, apart from a marked default
  mechanism and a layer rule that allows its replacement.

## Alternatives considered

### One kind per project

Give each language, framework, and shape combination one kind. Rejected because it mixes independent
choices and needs a new kind for each new combination.

### Free role names per project

Let each project name its own roles. Rejected because shared rules could then not name the parts
they constrain, such as the rule that the command line uses no UI code.

### Role folder names

Require a role's folder to be named after the role or to end with `-<role>`. Rejected because
projects that map a role to `src` had to record an exception, and the `[roles]` table already names
each role's path.

### Shared capability names

Add shared names for common capabilities, such as a store or a sync module. Rejected because
capabilities differ across projects, and a shared name would fit some projects and mislead others.

### Layers that replace any shared rule

Let a layer replace any shared rule it does not fit. Rejected because every layer could then weaken
a shared rule. A marked default mechanism limits a replacement to how a rule is met, not what it
requires.

### Ordered layers where the last one wins

Let later layers override earlier rules. Rejected because order would change meaning and could
silently weaken shared rules.
