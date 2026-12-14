import { describe, expect, it } from 'vitest';

import { parseCommand } from './commandParser.ts';

describe('parseCommand', () => {
  it('refuses a switch in place of an option value', () => {
    expect(() => parseCommand(['--config', '--same-folder-tests', 'changed', 'main'])).toThrow(
      '--config needs a value before --same-folder-tests.',
    );
  });

  it('refuses an option that takes a value in place of another option value', () => {
    expect(() => parseCommand(['--max-mutants', '--config', 'changed', 'main'])).toThrow(
      '--max-mutants needs a value before --config.',
    );
  });

  it.each([
    {
      name: 'changed with a base',
      argv: ['changed', 'main'],
      command: { mode: 'changed', base: 'main', sameFolderTests: false },
    },
    {
      name: 'audit with paths, a cap, and a config',
      argv: ['audit', 'a.ts', 'b.ts', '--max-mutants', '7', '--config', '--local.json'],
      command: {
        mode: 'audit',
        paths: ['a.ts', 'b.ts'],
        maxMutants: 7,
        configPath: '--local.json',
        sameFolderTests: false,
      },
    },
    {
      name: 'the same-folder switch before the mode',
      argv: ['--same-folder-tests', 'changed', 'main'],
      command: { mode: 'changed', base: 'main', sameFolderTests: true },
    },
  ])('parses $name', ({ argv, command }) => {
    expect(parseCommand(argv)).toStrictEqual(command);
  });

  it.each([
    { name: 'a missing base', argv: ['changed'], error: 'changed needs a base' },
    {
      name: 'an extra argument',
      argv: ['changed', 'a', 'b'],
      error: 'changed takes one base only.',
    },
    { name: 'no paths', argv: ['audit'], error: 'audit needs at least one path' },
    { name: 'an unknown mode', argv: ['fix', 'a'], error: 'Unknown mode "fix"' },
    { name: 'no mode', argv: [], error: 'Unknown mode ""' },
    { name: 'a cap of 0', argv: ['changed', 'a', '--max-mutants', '0'], error: 'positive integer' },
    {
      name: 'a cap of -1',
      argv: ['changed', 'a', '--max-mutants', '-1'],
      error: 'positive integer',
    },
    {
      name: 'a cap of 1.5',
      argv: ['changed', 'a', '--max-mutants', '1.5'],
      error: 'positive integer',
    },
    {
      name: 'a cap of abc',
      argv: ['changed', 'a', '--max-mutants', 'abc'],
      error: 'positive integer',
    },
    {
      name: 'an option with no value',
      argv: ['changed', 'a', '--config'],
      error: '--config needs a value.',
    },
  ])('refuses $name', ({ argv, error }) => {
    expect(() => parseCommand(argv)).toThrow(error);
  });
});

describe('parseCommand option refusals', () => {
  it.each([
    { name: 'an unknown flag as the base', argv: ['changed', '--name-only'] },
    { name: 'an unknown flag after the base', argv: ['changed', 'main', '--stat'] },
    { name: 'an unknown flag as an audit path', argv: ['audit', '-x'] },
  ])('refuses $name with its own error', ({ argv }) => {
    expect(() => parseCommand(argv)).toThrow('Unknown option');
  });
});
