import { describe, expect, it, vi } from 'vitest';

import {
  configWithTestFiles,
  ignorerPluginPath,
  mergedConfig,
  vitestFolderConfigSource,
  withSharedDefaults,
} from './mutationConfig.ts';
import type { StrykerConfig } from './mutationConfig.ts';

const acceptedConfigValues = [
  { key: 'concurrency', value: 3 },
  { key: 'concurrency', value: '50%' },
  { key: 'timeoutMS', value: 20_000 },
  { key: 'timeoutFactor', value: 4 },
  { key: 'dryRunTimeoutMinutes', value: 20 },
  { key: 'fileLogLevel', value: 'trace' },
  { key: 'tempDirName', value: '.stryker-tmp' },
  { key: 'cleanTempDir', value: true },
  { key: 'cleanTempDir', value: false },
  { key: 'cleanTempDir', value: 'always' },
  { key: 'incremental', value: true },
  { key: 'incrementalFile', value: 'i.json' },
  { key: 'coverageAnalysis', value: 'perTest' },
  { key: 'mutator', value: { excludedMutations: ['StringLiteral'], plugins: ['plugin'] } },
  { key: 'mutator', value: { plugins: null } },
] as const satisfies readonly { key: keyof StrykerConfig; value: unknown }[];

const refusedConfigValues = [
  { key: 'concurrency', value: true },
  { key: 'timeoutMS', value: '20000' },
  { key: 'timeoutFactor', value: '4' },
  { key: 'dryRunTimeoutMinutes', value: null },
  { key: 'fileLogLevel', value: 3 },
  { key: 'tempDirName', value: 3 },
  { key: 'cleanTempDir', value: 'sometimes' },
  { key: 'incremental', value: 'yes' },
  { key: 'incrementalFile', value: 3 },
  { key: 'coverageAnalysis', value: 3 },
  { key: 'mutator', value: { excludedMutations: 'StringLiteral' } },
  { key: 'mutator', value: { excludedMutations: [3] } },
  { key: 'mutator', value: { plugins: 'plugin' } },
] as const satisfies readonly { key: keyof StrykerConfig; value: unknown }[];

// The schema is built when the module loads, so each test loads the module again to run that code.
const freshConfigSchema = async () => {
  vi.resetModules();

  const { configSchema } = await import('./mutationConfig.ts');

  return configSchema;
};

describe('configSchema', () => {
  it.each(acceptedConfigValues)('accepts $key = $value', async ({ key, value }) => {
    const configSchema = await freshConfigSchema();

    expect(configSchema.safeParse({ mutate: [], [key]: value }).success).toBe(true);
  });

  it.each(refusedConfigValues)('refuses $key = $value', async ({ key, value }) => {
    const configSchema = await freshConfigSchema();

    expect(configSchema.safeParse({ mutate: [], [key]: value }).success).toBe(false);
  });

  it('keeps cleanTempDir always when the project sets it', () => {
    expect(withSharedDefaults({ mutate: [], cleanTempDir: 'always' }).cleanTempDir).toBe('always');
  });
});

describe('mergedConfig', () => {
  it('turns the break threshold off and keeps the other thresholds', () => {
    const merged = mergedConfig(
      { mutate: [], thresholds: { high: 80, low: 60, break: 100 } },
      ['a.ts'],
      'r.json',
      'changed',
    );

    expect(merged.thresholds).toEqual({ high: 80, low: 60, break: null });
    expect(merged.mutate).toEqual(['a.ts']);
  });

  it('sets the break threshold when the config has none', () => {
    expect(mergedConfig({ mutate: [] }, [], 'r.json', 'changed').thresholds).toEqual({
      break: null,
    });
  });

  it('adds the shared defaults', () => {
    const merged = mergedConfig({ mutate: [] }, [], 'r.json', 'changed');

    expect(merged.ignorers).toEqual(['tauMessageIgnorer']);
    expect(merged.ignoreStatic).toBe(true);
  });

  it.each([
    { mode: 'audit' as const, configured: false, expected: true },
    { mode: 'changed' as const, configured: true, expected: false },
    { mode: 'audit' as const, configured: undefined, expected: true },
  ])('sets disableBail $expected for $mode when the config has $configured', (row) => {
    const config = { mutate: [], disableBail: row.configured };

    expect(mergedConfig(config, [], 'r.json', row.mode).disableBail).toBe(row.expected);
  });

  it.each([
    { mode: 'audit' as const, expected: false },
    { mode: 'changed' as const, expected: true },
  ])('sets incremental $expected for $mode when the config turns it on', ({ mode, expected }) => {
    const config = { mutate: [], incremental: true };

    expect(mergedConfig(config, [], 'r.json', mode).incremental).toBe(expected);
  });
});

const sharedRunDefaults = [
  { key: 'timeoutMS', value: 20_000, projectValue: 5 },
  { key: 'timeoutFactor', value: 4, projectValue: 2 },
  { key: 'dryRunTimeoutMinutes', value: 20, projectValue: 1 },
  { key: 'fileLogLevel', value: 'off', projectValue: 'trace' },
  { key: 'tempDirName', value: '.stryker/tmp', projectValue: '.stryker-tmp' },
  { key: 'cleanTempDir', value: true, projectValue: false },
  { key: 'incremental', value: true, projectValue: false },
  { key: 'incrementalFile', value: '.stryker/incremental.json', projectValue: 'i.json' },
  { key: 'coverageAnalysis', value: 'perTest', projectValue: 'all' },
] as const satisfies readonly {
  key: keyof StrykerConfig;
  value: unknown;
  projectValue: unknown;
}[];

describe('withSharedDefaults', () => {
  it('adds the ignorer plugin after the Stryker plugins by default', () => {
    expect(withSharedDefaults({ mutate: [] }).plugins).toEqual([
      '@stryker-mutator/*',
      ignorerPluginPath,
    ]);
  });

  it('adds the ignorer plugin after the plugins the project lists', () => {
    const config = { mutate: [], plugins: ['@hughescr/stryker-bun-runner'] };

    expect(withSharedDefaults(config).plugins).toEqual([
      '@hughescr/stryker-bun-runner',
      ignorerPluginPath,
    ]);
  });

  it.each([ignorerPluginPath, '@sqve/mutation/ignorer'])(
    'does not add the ignorer plugin when the project lists %s',
    (plugin) => {
      const config = { mutate: [], plugins: ['runner', plugin] };

      expect(withSharedDefaults(config).plugins).toEqual(['runner', plugin]);
    },
  );

  it('adds the ignorer after the ignorers the project lists', () => {
    const config = { mutate: [], ignorers: ['other'] };

    expect(withSharedDefaults(config).ignorers).toEqual(['other', 'tauMessageIgnorer']);
  });

  it('does not add the ignorer twice', () => {
    const config = { mutate: [], ignorers: ['tauMessageIgnorer'] };

    expect(withSharedDefaults(config).ignorers).toEqual(['tauMessageIgnorer']);
  });

  it('turns ignoreStatic on when the project does not set it', () => {
    expect(withSharedDefaults({ mutate: [] }).ignoreStatic).toBe(true);
  });

  it('keeps ignoreStatic off when the project turns it off', () => {
    expect(withSharedDefaults({ mutate: [], ignoreStatic: false }).ignoreStatic).toBe(false);
  });

  it.each(sharedRunDefaults)('defaults $key to $value', ({ key, value }) => {
    expect(withSharedDefaults({ mutate: [] })[key]).toBe(value);
  });

  it.each(sharedRunDefaults)('keeps the project value of $key', ({ key, projectValue }) => {
    expect(withSharedDefaults({ mutate: [], [key]: projectValue })[key]).toBe(projectValue);
  });

  it('caps concurrency at 25% of the CPU count when the project does not set it', () => {
    expect(withSharedDefaults({ mutate: [] }).concurrency).toBe('25%');
  });

  it.each([3, '50%'])('keeps the concurrency of %s when the project sets it', (concurrency) => {
    expect(withSharedDefaults({ mutate: [], concurrency }).concurrency).toBe(concurrency);
  });

  it('points the ignorer plugin at a file next to the module', () => {
    expect(ignorerPluginPath).toMatch(/\/mutationIgnorer\.(ts|js)$/);
  });
});

describe('configWithTestFiles', () => {
  it('sets the test files of the Bun runner', () => {
    const config = { mutate: [], testRunner: 'bun', bun: { timeout: 5 } };

    expect(configWithTestFiles(config, ['src/a.test.ts'], 'v.mjs').bun).toEqual({
      timeout: 5,
      testFiles: ['src/a.test.ts'],
    });
  });

  it('replaces a top-level testFiles list for the Bun runner', () => {
    const config = { mutate: [], testRunner: 'bun', testFiles: ['other/**/*.test.ts'] };

    const limited = configWithTestFiles(config, ['src/a.test.ts'], 'v.mjs');

    expect(limited).not.toHaveProperty('testFiles');
    expect(limited.bun).toEqual({ testFiles: ['src/a.test.ts'] });
  });

  it('points the Vitest runner at the generated config and turns related off', () => {
    const config = { mutate: [], testRunner: 'vitest', vitest: { bail: true } };

    expect(configWithTestFiles(config, ['src/a.test.ts'], 'v.mjs').vitest).toEqual({
      bail: true,
      configFile: 'v.mjs',
      related: false,
    });
  });

  it('drops the Vitest dir, since the generated include names each test file from the root', () => {
    const config = { mutate: [], testRunner: 'vitest', vitest: { dir: 'src' } };

    expect(configWithTestFiles(config, ['src/a.test.ts'], 'v.mjs').vitest).not.toHaveProperty(
      'dir',
    );
  });

  it.each(['vitest', 'bun'])('turns incremental off for the %s folder runs', (testRunner) => {
    const config = { mutate: [], testRunner, incremental: true };

    expect(configWithTestFiles(config, ['src/a.test.ts'], 'v.mjs').incremental).toBe(false);
  });

  it.each([undefined, 'command'])('refuses the %s runner', (testRunner) => {
    const config = { mutate: [], ...(testRunner === undefined ? {} : { testRunner }) };

    expect(() => configWithTestFiles(config, [], 'v.mjs')).toThrow('"vitest" or "bun"');
  });
});

describe('vitestFolderConfigSource', () => {
  it('emits path separators, glob escaping, and the root escape predicate', () => {
    const source = vitestFolderConfigSource(undefined, []);

    expect(source).toContain("import { isAbsolute, relative, resolve, sep } from 'node:path';");

    expect(source).toContain(
      String.raw`const escapeGlob = (path) => path.replaceAll(/\\/g, "\\\\").replaceAll(/[*?[{}()]/g, "[$&]");`,
    );

    expect(source).toContain(
      'const escapesRoot = (path) => isAbsolute(path) || path === ".." || path.startsWith("../");',
    );

    expect(source).toContain(
      'const inRoot = relative(root, resolve(process.cwd(), file)).split(sep).join("/");',
    );

    expect(source).toContain('if (escapesRoot(inRoot)) {');
  });

  it('limits the included tests and escapes glob characters', () => {
    const source = vitestFolderConfigSource(
      { viteUrl: 'file:///p/vite.js', path: 'config/vite.config.ts', markerPath: '/t/marker' },
      ['src/[id].test.ts'],
    );

    expect(source).toContain('resolve(process.cwd(), "config/vite.config.ts")');
    expect(source).toContain('import { loadConfigFromFile } from "file:///p/vite.js";');
    expect(source).toContain('const files = ["src/[id].test.ts"];');
    expect(source).toContain('includeSource: []');
    expect(source).toContain('config.test?.root ?? config.root');
  });

  it('writes the name of an unsupported setting to the marker file and throws', () => {
    const source = vitestFolderConfigSource(
      { viteUrl: 'file:///p/vite.js', path: 'vite.config.ts', markerPath: '/t/marker' },
      [],
    );

    expect(source).toContain("['projects', 'workspace']");
    expect(source).toContain('writeFileSync("/t/marker", name)');
  });

  it('starts from an empty config when the project has none', () => {
    expect(vitestFolderConfigSource(undefined, ['a.test.ts'])).toContain('async () => ({})');
  });
});
