import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { Mutant, MutantStatus, StrykerReport } from '../src/mutationReport.ts';
import { createTemporaryRepository, runGit } from './gitRepository.ts';

type RegisterCleanup = (cleanup: () => Promise<void>) => void;

// What the stand-in Stryker does on its nth run. The last response repeats.
export interface StrykerResponse {
  status?: number;
  report?: StrykerReport;
  rawReport?: string;
  // Loads the generated Vitest config the way Vitest would and records the result.
  loadVitestConfig?: boolean;
  emptySuite?: boolean;
  // Changes the temporary folder that Stryker sees, the way a killed test may:
  // - open leaves a folder in it, and locked leaves one that holds a subfolder without permissions;
  // - removed deletes the temporary folder itself;
  // - linked replaces it with a link to the folder `outside` in the project, mode 755;
  // - lockedParent takes write permission away from the folder that holds it.
  leaveTemporaryFolder?: 'open' | 'locked' | 'removed' | 'linked' | 'lockedParent';
}

interface ReceivedConfig {
  mutate: string[];
  bun?: { testFiles: string[] };
  vitest?: { related?: boolean; configFile: string };
  [key: string]: unknown;
}

export interface StrykerCall {
  overlay?: unknown;
  configPath: string;
  cwd: string;
  config: ReceivedConfig;
  stdio: { inputIsClosed: boolean; outputIsError: boolean };
  vitestConfig?: Record<string, unknown>;
  leftFolder?: string;
  temporaryEnvironment: { TMPDIR?: string; TMP?: string; TEMP?: string };
}

// A Git repository with a stand-in `@stryker-mutator/core` that the project resolves. The first
// commit holds the given files.
export interface StrykerProject {
  root: string;
  respondWith: (responses: StrykerResponse[]) => Promise<void>;
  calls: () => Promise<StrykerCall[]>;
  write: (files: Record<string, string>) => Promise<void>;
}

export const mutantAt = (line: number, status: MutantStatus = 'Survived'): Mutant => ({
  mutatorName: 'ArithmeticOperator',
  replacement: '-',
  status,
  location: { start: { line, column: 1 }, end: { line, column: 5 } },
});

export const reportOf = (files: Record<string, Mutant[]>): StrykerReport => {
  const fileEntries = Object.entries(files).map(
    ([path, mutants]): [string, { mutants: Mutant[] }] => [path, { mutants }],
  );

  return { files: Object.fromEntries(fileEntries) };
};

const strykerStub = `import { appendFileSync, chmodSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const config = JSON.parse(readFileSync(process.argv[3], 'utf8'));
const { responses } = JSON.parse(readFileSync('stryker-stub.json', 'utf8'));
const earlier = existsSync('stryker-calls.jsonl') ? readFileSync('stryker-calls.jsonl', 'utf8') : '';
const index = earlier.split('\\n').filter((line) => line !== '').length;
const response = responses[Math.min(index, responses.length - 1)];
const inputStatus = fstatSync(0);
const outputStatus = fstatSync(1);
const errorStatus = fstatSync(2);

const stdio = {
  inputIsClosed: inputStatus.isCharacterDevice(),
  outputIsError: outputStatus.dev === errorStatus.dev && outputStatus.ino === errorStatus.ino,
};

const { TMPDIR, TMP, TEMP } = process.env;
const temporaryEnvironment = { TMPDIR, TMP, TEMP };
const call = { configPath: process.argv[3], cwd: process.cwd(), config, stdio, temporaryEnvironment };

const changesTemporaryFolderItself = ['removed', 'linked', 'lockedParent'].includes(
  response.leaveTemporaryFolder,
);

// Never delete or lock the shared temporary folder when the command did not pass its own.
if (changesTemporaryFolderItself && !basename(tmpdir()).startsWith('mutation-tests-')) {
  console.error(\`refusing to change \${tmpdir()}, which is not a mutation-tests- folder\`);
  process.exit(70);
}

if (response.leaveTemporaryFolder === 'removed') {
  rmSync(tmpdir(), { recursive: true });
} else if (response.leaveTemporaryFolder === 'linked') {
  mkdirSync('outside/sub', { recursive: true });
  chmodSync('outside', 0o755);
  rmSync(tmpdir(), { recursive: true });
  symlinkSync(resolve('outside'), tmpdir());
} else if (response.leaveTemporaryFolder === 'lockedParent') {
  chmodSync(dirname(tmpdir()), 0o500);
} else if (response.leaveTemporaryFolder !== undefined) {
  call.leftFolder = mkdtempSync(join(tmpdir(), 'stryker-stub-'));

  if (response.leaveTemporaryFolder === 'locked') {
    mkdirSync(join(call.leftFolder, 'locked/inner'), { recursive: true });
    writeFileSync(join(call.leftFolder, 'locked/inner/file'), '');
    chmodSync(join(call.leftFolder, 'locked'), 0);
  }
}

if (process.argv[2] !== 'run') {
  process.exit(64);
}

const manifest = join(dirname(process.argv[3]), 'base.json');

if (existsSync(manifest)) {
  call.overlay = JSON.parse(readFileSync(manifest, 'utf8'));
}

if (response.loadVitestConfig) {
  try {
    const generated = await import(pathToFileURL(config.vitest.configFile).href);

    call.vitestConfig = await generated.default({});
  } catch {
    appendFileSync('stryker-calls.jsonl', JSON.stringify(call) + '\\n');
    process.exit(1);
  }
}

appendFileSync('stryker-calls.jsonl', JSON.stringify(call) + '\\n');

if (response.emptySuite) {
  writeFileSync(config.jsonReporter.fileName + '.empty', '');
} else if (response.rawReport !== undefined) {
  writeFileSync(config.jsonReporter.fileName, response.rawReport);
} else if (response.report !== undefined) {
  writeFileSync(config.jsonReporter.fileName, JSON.stringify(response.report));
}

process.exit(response.status ?? 0);
`;

const writeFiles = async (directory: string, files: Record<string, string>): Promise<void> => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), content);
  }
};

export const commitAll = async (root: string, message = 'commit'): Promise<void> => {
  await runGit(root, ['add', '--all']);
  await runGit(root, ['commit', '--quiet', '-m', message]);
};

export const createStrykerProject = async (
  registerCleanup: RegisterCleanup,
  files: Record<string, string>,
  responses: StrykerResponse[] = [{ report: { files: {} } }],
): Promise<StrykerProject> => {
  const root = await createTemporaryRepository(registerCleanup, 'mutation-orchestration-');
  const core = 'node_modules/@stryker-mutator/core';

  await writeFiles(root, {
    ...files,
    '.gitignore': 'node_modules\nstryker-stub.json\nstryker-calls.jsonl\n',
    'package.json': '{ "type": "module" }',
    [`${core}/package.json`]: '{ "name": "@stryker-mutator/core", "type": "module" }',
    [`${core}/bin/stryker.js`]: strykerStub,
  });

  await commitAll(root, 'base');

  const respondWith = (next: StrykerResponse[]) =>
    writeFile(join(root, 'stryker-stub.json'), JSON.stringify({ responses: next }));

  await respondWith(responses);

  const calls = async (): Promise<StrykerCall[]> => {
    const text = await readFile(join(root, 'stryker-calls.jsonl'), 'utf8').catch(() => '');

    return (
      text
        .split('\n')
        .filter((line) => line !== '')
        // SAFETY: the stand-in Stryker wrote each line as a StrykerCall.
        .map((line) => JSON.parse(line) as StrykerCall)
    );
  };

  return {
    root,
    respondWith,
    calls,
    write: (more: Record<string, string>) => writeFiles(root, more),
  };
};
