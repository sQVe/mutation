import { posix } from 'node:path';

import { parse } from '@babel/parser';
import type { ParserPlugin } from '@babel/parser';
import { traverseFast } from '@babel/types';
import type { Node } from '@babel/types';

export interface AffectedProductionOptions {
  changedTests: readonly string[];
  changedPaths: ReadonlySet<string>;
  readFileVersions: (path: string) => readonly string[];
  knownFiles: ReadonlySet<string>;
  existingProductionFiles: ReadonlySet<string>;
  isProduction: (path: string) => boolean;
  sameFolderTests: boolean;
}

const testFilePattern = /[._](?:test|spec)\.[cm]?[jt]sx?$/i;

const sourceExtensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'] as const;

const jsExtensionToTs: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx', '.ts'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

export const isSourceFile = (path: string): boolean =>
  sourceExtensions.some((suffix) => path.endsWith(suffix));

export const isTestFile = (path: string): boolean => {
  const inTestDirectory = path.split('/').includes('__tests__') && isSourceFile(path);

  return testFilePattern.test(path) || inTestDirectory;
};

export const changedTestFiles = (
  changedPaths: readonly string[],
  isProduction: (path: string) => boolean,
  isIgnored: (path: string) => boolean,
): string[] =>
  [...new Set(changedPaths)]
    .filter((path) => isTestFile(path) && !isProduction(path) && !isIgnored(path))
    .toSorted();

const staticImport = (node: Node) => {
  if (node.type === 'ImportDeclaration') {
    const onlyTypes =
      node.specifiers.length > 0 &&
      node.specifiers.every(
        (item) => item.type === 'ImportSpecifier' && item.importKind === 'type',
      );

    return node.importKind === 'type' || onlyTypes ? undefined : node.source;
  }

  if (node.type === 'ExportNamedDeclaration') {
    const onlyTypes =
      node.specifiers.length > 0 &&
      node.specifiers.every(
        (item) => item.type === 'ExportSpecifier' && item.exportKind === 'type',
      );

    return node.exportKind === 'type' || onlyTypes ? undefined : node.source;
  }

  if (node.type === 'ExportAllDeclaration' && node.exportKind !== 'type') {
    return node.source;
  }

  return undefined;
};

const runtimeImport = (node: Node) => {
  if (
    node.type === 'TSImportEqualsDeclaration' &&
    node.importKind !== 'type' &&
    node.moduleReference.type === 'TSExternalModuleReference'
  ) {
    return node.moduleReference.expression;
  }

  if (node.type === 'ImportExpression') {
    return node.source;
  }

  if (
    node.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'require'
  ) {
    return node.arguments[0];
  }

  return staticImport(node);
};

const referencedNames = (tree: Node) => {
  const names = new Set<string>();

  traverseFast(tree, (node) => {
    if (node.type === 'ImportDeclaration') {
      return traverseFast.skip;
    }

    if (node.type === 'Identifier') {
      names.add(node.name);
    }

    return undefined;
  });

  return names;
};

const moduleReferences = (source: string, path: string, production: boolean) => {
  const plugins: ParserPlugin[] = ['typescript', 'decorators-legacy'];

  if (!path.endsWith('.ts') && !path.endsWith('.mts') && !path.endsWith('.cts')) {
    plugins.push('jsx');
  }

  const specifiers: string[] = [];
  let hasImports = false;

  try {
    const tree = parse(source, { sourceType: 'unambiguous', sourceFilename: path, plugins });

    const names = production ? referencedNames(tree) : undefined;

    traverseFast(tree, (node) => {
      if (names !== undefined && node.type === 'ImportDeclaration' && node.specifiers.length > 0) {
        const used = node.specifiers.some(({ local }) => names.has(local.name));

        if (!used) {
          return;
        }
      }

      const target = runtimeImport(node);

      if (target != null) {
        hasImports = true;
      }

      if (target?.type === 'StringLiteral') {
        specifiers.push(target.value);
      }
    });
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }

    return undefined;
  }

  return { specifiers, hasImports };
};

export const extractImportSpecifiers = (source: string): string[] =>
  moduleReferences(source, 'test.ts', false)?.specifiers ?? [];

const candidatePathsFor = (resolved: string): string[] => {
  const candidates = [resolved];
  const extension = posix.extname(resolved);
  const mappedExtensions = jsExtensionToTs[extension];

  if (mappedExtensions !== undefined) {
    const stem = resolved.slice(0, -extension.length);

    for (const mapped of mappedExtensions) {
      candidates.push(`${stem}${mapped}`);
    }
  }

  for (const suffix of sourceExtensions) {
    candidates.push(`${resolved}${suffix}`);
  }

  for (const suffix of sourceExtensions) {
    candidates.push(posix.join(resolved, `index${suffix}`));
  }

  return candidates;
};

export const resolveRelativeSpecifier = (
  fromFile: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | undefined => {
  if (!/^\.{1,2}(?:\/|$)/.test(specifier)) {
    return undefined;
  }

  const cleaned = specifier.split(/[?#]/)[0] ?? '';
  const folder = posix.dirname(fromFile);
  const resolved = posix.join(folder, cleaned).replace(/\/$/, '');

  if (resolved === '..' || resolved.startsWith('../')) {
    return undefined;
  }

  return candidatePathsFor(resolved).find((candidate) => knownFiles.has(candidate));
};

const fileStemOf = (file: string): string => {
  const base = posix.basename(file);
  const extension = posix.extname(base);

  return extension === '' ? base : base.slice(0, -extension.length);
};

const testStemOf = (testFile: string): string =>
  posix.basename(testFile).replace(testFilePattern, '');

const isBehaviorSuffix = (testStem: string, ownerStem: string): boolean => {
  if (!testStem.startsWith(ownerStem) || testStem.length <= ownerStem.length) {
    return false;
  }

  const nextCharacter = testStem[ownerStem.length] ?? '';

  return /^[A-Z_.-]$/.test(nextCharacter);
};

const colocatedMatches = (
  testFile: string,
  productionFiles: readonly string[],
  includeBehaviorSuffix: boolean,
): string[] => {
  const folder = posix.dirname(testFile);
  const testStem = testStemOf(testFile);
  const sameFolder = productionFiles.filter((file) => posix.dirname(file) === folder);
  const exact = sameFolder.filter((file) => fileStemOf(file) === testStem);

  if (!includeBehaviorSuffix || exact.length > 0) {
    return exact;
  }

  return sameFolder.filter((file) => isBehaviorSuffix(testStem, fileStemOf(file)));
};

const collectTargets = (
  specifiers: string[],
  current: string,
  options: AffectedProductionOptions,
  { pending, found }: { pending: Set<string>; found: Set<string> },
) => {
  for (const specifier of specifiers) {
    const target = resolveRelativeSpecifier(current, specifier, options.knownFiles);

    if (target === undefined) {
      continue;
    }

    pending.add(target);

    if (options.isProduction(target)) {
      found.add(target);
    }
  }
};

const productionImportsOf = (testFile: string, options: AffectedProductionOptions) => {
  const pending = new Set([testFile]);
  const found = new Set<string>();
  let hasImports = false;

  for (const current of pending) {
    if (!isSourceFile(current)) {
      continue;
    }

    const production = options.isProduction(current);

    const references = options
      .readFileVersions(current)
      .map((source) => moduleReferences(source, current, production));

    for (const reference of references) {
      if (reference === undefined) {
        return {
          found: new Set(options.existingProductionFiles),
          pending: options.changedPaths,
          hasImports: true,
        };
      }

      hasImports ||= reference.hasImports;

      collectTargets(reference.specifiers, current, options, { pending, found });
    }
  }

  return { found, pending, hasImports };
};

export const affectedProductionFiles = (options: AffectedProductionOptions): string[] => {
  const productionPool = [...options.existingProductionFiles];
  const affected = new Set<string>();

  for (const testFile of options.changedTests) {
    const { found, pending, hasImports } = productionImportsOf(testFile, options);

    if (!hasImports || ![...pending].some((path) => options.changedPaths.has(path))) {
      continue;
    }

    const colocated = colocatedMatches(testFile, productionPool, found.size === 0);

    for (const file of colocated) {
      found.add(file);
    }

    const testFolder = posix.dirname(testFile);

    for (const file of found) {
      const keptByFolder = !options.sameFolderTests || posix.dirname(file) === testFolder;

      if (keptByFolder && options.existingProductionFiles.has(file)) {
        affected.add(file);
      }
    }
  }

  return [...affected].toSorted();
};
