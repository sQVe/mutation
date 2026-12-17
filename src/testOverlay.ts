import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

interface TestOverlay {
  root: string;
  parent: string;
  folders: string[];
  tests: [string, string | null][];
}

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

export const overlayScript = (overlay: TestOverlay): string => {
  const moduleUrl = JSON.stringify(import.meta.url);
  const data = JSON.stringify(overlay);

  return `import(${moduleUrl}).then(({applyTestOverlay}) => applyTestOverlay(process.cwd(), ${data}));`;
};

export const applyTestOverlay = (directory: string, overlay: TestOverlay): void => {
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
