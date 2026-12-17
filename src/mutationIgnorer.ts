import { writeFileSync } from 'node:fs';

import type { StrykerOptions } from '@stryker-mutator/api/core';
import type { Ignorer } from '@stryker-mutator/api/ignore';
import {
  commonTokens,
  declareFactoryPlugin,
  declareValuePlugin,
  PluginKind,
  tokens,
} from '@stryker-mutator/api/plugin';
import type { Reporter } from '@stryker-mutator/api/report';

import { ignoreReason, ignorerName } from './mutationIgnorePolicy.ts';
import type { BabelPath } from './mutationIgnorePolicy.ts';

export const mutationIgnorer: Ignorer = {
  shouldIgnore(path) {
    // SAFETY: Stryker passes a Babel NodePath; BabelPath lists the fields read here.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the API types the path as empty.
    return ignoreReason(path as unknown as BabelPath);
  },
};

export const emptySuiteReporterName = 'mutationEmptySuite';
export const emptySuiteMarker = (reportPath: string): string => `${reportPath}.empty`;

// With allowEmpty Stryker exits before its JSON reporter runs. A missing report alone
// cannot distinguish an empty suite from a broken reporter.
const emptySuite = (options: StrykerOptions): Reporter => ({
  onDryRunCompleted({ result }) {
    if (result.tests.length === 0) {
      writeFileSync(emptySuiteMarker(options.jsonReporter.fileName), '');
    }
  },
});

emptySuite.inject = tokens(commonTokens.options);

export const strykerPlugins = [
  declareValuePlugin(PluginKind.Ignore, ignorerName, mutationIgnorer),
  declareFactoryPlugin(PluginKind.Reporter, emptySuiteReporterName, emptySuite),
];
