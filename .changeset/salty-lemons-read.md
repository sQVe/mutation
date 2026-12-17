---
'@sqve/mutation': minor
---

Report newly surviving mutants after changes to same-name sibling tests. All Stryker peers now
require `^10.1.1`, including the optional Vitest runner when installed. Comparisons exit 1 if the
old tests cannot run with current fixtures or if the project sets `inPlace: true`, `buildCommand` or
legacy `files` or explicit `testFiles`.
