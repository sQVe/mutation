import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { z } from 'zod';

const overlaySchema = z.strictObject({
  root: z.string(),
  parent: z.string(),
  folders: z.array(z.string()),
  tests: z.array(z.tuple([z.string(), z.nullable(z.string())])),
});

type TestOverlay = z.infer<typeof overlaySchema>;

const checkedPath = (sandbox: string, file: string) => {
  const target = resolve(sandbox, file);
  const parts = relative(sandbox, target).split(sep);

  if (isAbsolute(file) || parts[0] === '..' || target === sandbox) {
    throw new Error(`Unsafe sandbox path: ${file}`);
  }

  let component = sandbox;

  for (const part of parts) {
    component = join(component, part);
    const entry = lstatSync(component, { throwIfNoEntry: false });

    if (entry?.isSymbolicLink() === true) {
      throw new Error(`Unsafe sandbox link: ${component}`);
    }
  }

  return target;
};

// Stryker splits the command on spaces without invoking a shell.
const escapeSpaces = (path: string) => path.replaceAll(' ', '\\ ');

export const prepareOverlay = (directory: string, overlay: TestOverlay): string => {
  const manifest = join(directory, 'base.json');

  writeFileSync(manifest, JSON.stringify(overlay), { flag: 'wx', mode: 0o600 });

  const runner = escapeSpaces(import.meta.filename);
  const argument = escapeSpaces(manifest);

  return `node ${runner} ${argument}`;
};

export const applyTestOverlay = (directory: string, input: unknown): void => {
  const overlay = overlaySchema.parse(input);
  const sandbox = realpathSync(directory);

  if (
    sandbox === realpathSync(overlay.root) ||
    dirname(sandbox) !== realpathSync(overlay.parent) ||
    !basename(sandbox).startsWith('sandbox-')
  ) {
    throw new Error('Expected a disposable Stryker sandbox');
  }

  const modules = overlay.folders.map((folder) =>
    checkedPath(sandbox, join(folder, randomUUID() + '.test.ts')),
  );

  const tests = overlay.tests.map(([file, contents]) => ({
    target: checkedPath(sandbox, file),
    contents,
  }));

  for (const target of modules) {
    writeFileSync(target, 'export {};', { flag: 'wx' });
  }

  for (const { target, contents } of tests) {
    rmSync(target, { force: true, recursive: true });

    if (contents !== null) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents, { flag: 'wx' });
    }
  }
};

if (import.meta.main) {
  const manifest = z.string().parse(process.argv[2]);
  const data = readFileSync(manifest, 'utf8');

  applyTestOverlay(process.cwd(), JSON.parse(data));
}
