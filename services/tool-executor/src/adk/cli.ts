/**
 * `adk:validate` — checks every Assistant blueprint against the checklist.
 *
 * Run from the tool-executor package:
 *
 *     npm run adk:validate              # all Assistants
 *     npm run adk:validate -- career    # one Assistant
 *
 * Exits non-zero when any Assistant has an error-level finding, so it can gate
 * a build. Warnings are printed and do not fail the run.
 */

import { buildCatalog, assistantsRoot } from './bootstrap';
import { ASSISTANT_IDS, validateCatalog } from './catalog';
import {
  assistantDiscoveryFindings,
  formatAssistantDiscoveryFindings,
  formatReport,
} from './validate';
import {
  docLintFindings,
  docsAdkRoot,
  formatDocFindings,
} from './doc-lint';

function buildAndValidateCatalog(): { catalog: ReturnType<typeof buildCatalog>; reports: ReturnType<typeof validateCatalog> } {
  let catalog;
  try {
    catalog = buildCatalog();
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    throw error;
  }
  const reports = validateCatalog(catalog);
  return { catalog, reports };
}

function filterReportsByRequest(reports: ReturnType<typeof validateCatalog>, requested: string[]): ReturnType<typeof validateCatalog> {
  return reports.filter(
    (report) => requested.length === 0 || requested.includes(report.assistantId),
  );
}

function countErrorsAndWarnings(reports: ReturnType<typeof validateCatalog>): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const report of reports) {
    for (const finding of report.findings) {
      if (finding.severity === 'error') errors += 1;
      else warnings += 1;
    }
  }
  return { errors, warnings };
}

function printReports(reports: ReturnType<typeof validateCatalog>): { errors: number; warnings: number } {
  const { errors, warnings } = countErrorsAndWarnings(reports);
  for (const report of reports) {
    process.stdout.write(`${formatReport(report)}\n`);
  }
  return { errors, warnings };
}

function printDriftFindings(driftFindings: ReturnType<typeof assistantDiscoveryFindings>): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  if (driftFindings.length > 0) {
    process.stdout.write(`${formatAssistantDiscoveryFindings(driftFindings)}\n`);
    for (const finding of driftFindings) {
      if (finding.severity === 'error') errors += 1;
      else warnings += 1;
    }
  }
  return { errors, warnings };
}

function printSummary(checked: number, errors: number, warnings: number, docErrors: number): void {
  process.stdout.write(
    `\n${checked} Assistant${checked === 1 ? '' : 's'} checked, ${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}; docs: ${docErrors} doc error${docErrors === 1 ? '' : 's'}.\n`,
  );
}

function main(): number {
  const requested = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));

  const { catalog, reports: allReports } = buildAndValidateCatalog();

  const driftFindings = assistantDiscoveryFindings(assistantsRoot(), ASSISTANT_IDS);

  const docsFindings = docLintFindings(docsAdkRoot());
  if (docsFindings.length > 0) {
    process.stdout.write(formatDocFindings(docsFindings));
  }
  const docErrors = docsFindings.filter((finding) => finding.severity === 'error').length;

  const reports = filterReportsByRequest(allReports, requested);

  if (reports.length === 0 && driftFindings.length === 0 && docsFindings.length === 0) {
    process.stderr.write(
      `no Assistant matched ${requested.join(', ')}; known ids: ${[...catalog.order].join(', ')}\n`,
    );
    return 1;
  }

  const reportCounts = printReports(reports);
  const driftCounts = printDriftFindings(driftFindings);

  const totalErrors = reportCounts.errors + driftCounts.errors;
  const totalWarnings = reportCounts.warnings + driftCounts.warnings;
  const checked = reports.length;

  printSummary(checked, totalErrors, totalWarnings, docErrors);
  return totalErrors > 0 || docErrors > 0 ? 1 : 0;
}

// Run only as the process entry: importing this module (as the trigger-review
// script does when indexing adk sources) must not execute the validator or
// mutate process.exitCode.
if (require.main === module) {
  process.exitCode = main();
}
