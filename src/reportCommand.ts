import { readFileSync, writeFileSync } from 'node:fs';

import { z } from 'zod';

import { errorMessageOf } from './errorMessage.ts';
import type { CliProcess } from './mutationCli.ts';
import { parseSurvivorReport, rankSurvivors } from './survivorReport.ts';
import type { SurvivorReportFailure } from './survivorReport.ts';
import {
  survivorReportMarkdown,
  unreadableReportMarkdown,
  warningAnnotations,
} from './survivorReportOutput.ts';

export interface ReportCommand {
  reportPath: string;
  lowWeightPaths: string[];
  markdownPath?: string;
}

const usageText =
  'Usage: mutation report <report.json> [--low-weight <glob>]... [--markdown <path>]';

export const parseReportCommand = (argv: readonly string[]): ReportCommand => {
  const [command, ...rest] = argv;

  if (command !== 'report') {
    throw new Error(usageText);
  }

  const positionals: string[] = [];
  const lowWeightPaths: string[] = [];
  let markdownPath: string | undefined;

  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index] ?? '';

    if (argument === '--low-weight') {
      const value = rest[index + 1];

      if (value === undefined) {
        throw new Error(`--low-weight needs a glob. ${usageText}`);
      }

      lowWeightPaths.push(value);
      index += 1;

      continue;
    }

    if (argument === '--markdown') {
      const value = rest[index + 1];

      if (value === undefined) {
        throw new Error(`--markdown needs a path. ${usageText}`);
      }

      markdownPath = value;
      index += 1;

      continue;
    }

    if (argument.startsWith('-')) {
      throw new Error(`Unknown option "${argument}". ${usageText}`);
    }

    positionals.push(argument);
  }

  const [reportPath, ...extra] = positionals;

  if (reportPath === undefined) {
    throw new Error(`report needs a report file. ${usageText}`);
  }

  if (extra.length > 0) {
    throw new Error(`report takes one report file. ${usageText}`);
  }

  return {
    reportPath,
    lowWeightPaths,
    ...(markdownPath === undefined ? {} : { markdownPath }),
  };
};

const writeMarkdown = (path: string | undefined, text: string): void => {
  if (path !== undefined) {
    writeFileSync(path, text);
  }
};

const failureMessage = (failure: SurvivorReportFailure): string => {
  if (failure.kind === 'badJson') {
    return `The report is not valid JSON: ${errorMessageOf(failure.cause)}`;
  }

  if (failure.kind === 'badShape') {
    return `The report is not in the shared shape: ${z.prettifyError(failure.cause)}`;
  }

  if (failure.version === 1) {
    return 'Report version 1 is unsupported. Regenerate the report with @sqve/mutation 0.3.0 or a producer that writes version 2.';
  }

  return `Report version ${failure.version} is unsupported. Use a reader that supports version ${failure.version}, or regenerate the report with a compatible producer.`;
};

const failReportCommand = (
  cliProcess: CliProcess,
  markdownPath: string | undefined,
  reason: string,
) => {
  writeMarkdown(markdownPath, unreadableReportMarkdown(reason));
  cliProcess.stderr?.write(`${reason}\n`);
  cliProcess.exitCode = 1;
};

export const runReportCommand = (cliProcess: CliProcess, argv: readonly string[]): void => {
  let command: ReportCommand;

  try {
    command = parseReportCommand(argv);
  } catch (error) {
    cliProcess.stderr?.write(`${errorMessageOf(error)}\n`);
    cliProcess.exitCode = 1;

    return;
  }

  let text: string;

  try {
    text = readFileSync(command.reportPath, 'utf8');
  } catch (error) {
    const reason = errorMessageOf(error);

    failReportCommand(cliProcess, command.markdownPath, reason);

    return;
  }

  const result = parseSurvivorReport(text);

  if (result.kind !== 'report') {
    const reason = failureMessage(result);

    failReportCommand(cliProcess, command.markdownPath, reason);

    return;
  }

  const { report } = result;
  const ranked = rankSurvivors(report, command.lowWeightPaths);

  for (const annotation of warningAnnotations(ranked)) {
    cliProcess.stdout.write(`${annotation}\n`);
  }

  writeMarkdown(command.markdownPath, survivorReportMarkdown(report, ranked));

  cliProcess.exitCode = report.status === 'error' ? 1 : 0;
};
