interface CommandOptions {
  maxMutants?: number;
  sameFolderTests: boolean;
  configPath?: string;
}

export type Command = CommandOptions &
  ({ mode: 'changed'; base: string } | { mode: 'audit'; paths: readonly string[] });

const usageText =
  'Usage: mutation [--same-folder-tests] [--max-mutants <n>] [--config <path>] changed <base> | audit <path>...';

const valueOptions = new Set(['--max-mutants', '--config']);
const sameFolderTestsOption = '--same-folder-tests';

const takeOptions = (argv: readonly string[]) => {
  const positionals: string[] = [];
  const options = new Map<string, string>();
  let sameFolderTests = false;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? '';

    if (argument === sameFolderTestsOption) {
      sameFolderTests = true;

      continue;
    }

    if (!valueOptions.has(argument)) {
      if (argument.startsWith('-')) {
        throw new Error(`Unknown option "${argument}". ${usageText}`);
      }

      positionals.push(argument);

      continue;
    }

    const value = argv[index + 1];

    if (value === undefined) {
      throw new Error(`${argument} needs a value.`);
    }

    if (value === sameFolderTestsOption || valueOptions.has(value)) {
      throw new Error(`${argument} needs a value before ${value}.`);
    }

    options.set(argument, value);
    index += 1;
  }

  return { positionals, options, sameFolderTests };
};

const parseMaxMutants = (text: string | undefined) => {
  if (text === undefined) {
    return undefined;
  }

  const maxMutants = Number(text);

  if (!Number.isInteger(maxMutants) || maxMutants < 1) {
    throw new Error('--max-mutants takes a positive integer.');
  }

  return maxMutants;
};

export const parseCommand = (argv: readonly string[]): Command => {
  const { positionals, options, sameFolderTests } = takeOptions(argv);
  const [mode, ...rest] = positionals;
  const maxMutants = parseMaxMutants(options.get('--max-mutants'));
  const configPath = options.get('--config');

  const commandOptions = {
    sameFolderTests,
    ...(maxMutants === undefined ? {} : { maxMutants }),
    ...(configPath === undefined ? {} : { configPath }),
  };

  if (mode === 'changed') {
    const [base] = rest;

    if (base === undefined) {
      throw new Error('changed needs a base. Usage: mutation changed <base>');
    }

    if (rest.length > 1) {
      throw new Error('changed takes one base only.');
    }

    return { mode, base, ...commandOptions };
  }

  if (mode === 'audit') {
    if (rest.length === 0) {
      throw new Error('audit needs at least one path. Usage: mutation audit <path>...');
    }

    return { mode, paths: rest, ...commandOptions };
  }

  throw new Error(`Unknown mode "${mode ?? ''}". ${usageText}`);
};
