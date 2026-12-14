# TypeScript coding guide

Apply these rules with the [general coding guide](../../shared/coding.md) to every TypeScript file,
tests included.

## Types

Follow [ADR 0005](../../shared/adr/0005-results-and-parse-once.md) for results, errors, and parsing.

- Model variants as a discriminated union, not as a bag of optional fields or a second boolean that
  must stay in sync with the first.
- Use the simplest total type. Make a type stricter, such as `[T, ...T[]]`, only where the loose
  type forces a `!`, a cast, or a "should never happen" throw.
- Infer types from the repository's schema library, such as TypeBox `Static<typeof Schema>`, before
  you write a type guard by hand.
- A type guard must check every claim its type makes.
- Brand a non-identifier primitive only when a concrete signature shows a real risk of mixing
  values up.
- Validate every identifier at its boundary and pass the validated value inward. Give it its own
  type only when a concrete signature shows a real risk of mixing values up. Construct that type
  only through a validating function at the boundary.
- Use `satisfies` instead of `as` to check a literal without widening it.
- Let TypeScript infer return types for internal functions. Annotate a return type only when
  inference fails or when you can point to a caller that needs the annotated type.

## Test placement

A unit test sits beside its owner as `<owner>.test.ts` or `<owner><Behavior>.test.ts`, following
[ADR 0007](../../shared/adr/0007-test-placement-and-fakes.md).

A layer guide may narrow this rule.
