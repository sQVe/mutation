---
'@sqve/mutation': minor
---

Report newly surviving mutants after changes to same-name sibling tests. Use Stryker 10.1.1 or later
for grouped Vitest assertions. Comparisons exit 1 if the old tests cannot run with current fixtures
or if the project sets `inPlace: true`, `buildCommand` or explicit `testFiles`.
