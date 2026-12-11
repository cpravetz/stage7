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

function main(): number {
  const requested = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));

  let catalog;
  try {
    catalog = buildCatalog();
  } catch (error) {
    // A folder that will not load is a validation failure in itself; reporting
    // it as a crash would hide which Assistant is at fault.
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }

  // Folder/list parity (OD-35 D2), checked on every run: a folder nobody
  // registered and a listed id with no folder are both catalog drift.
  const driftFindings = assistantDiscoveryFindings(assistantsRoot(), ASSISTANT_IDS);

  // Docs lint (OD-35 D11): broken relative links and forbidden legacy
  // identifiers in docs/ADK fail the same run as blueprint findings.
  const docsFindings = docLintFindings(docsAdkRoot());
  if (docsFindings.length > 0) {
    process.stdout.write(formatDocFindings(docsFindings));
  }
  const docErrors = docsFindings.filter((finding) => finding.severity === 'error').length;

  const reports = validateCatalog(catalog).filter(
    (report) => requested.length === 0 || requested.includes(report.assistantId),
  );

  if (reports.length === 0 && driftFindings.length === 0 && docsFindings.length === 0) {
    process.stderr.write(
      `no Assistant matched ${requested.join(', ')}; known ids: ${[...catalog.order].join(', ')}\n`,
    );
    return 1;
  }

  let errors = 0;
  let warnings = 0;
  for (const report of reports) {
    process.stdout.write(`${formatReport(report)}\n`);
    for (const finding of report.findings) {
      if (finding.severity === 'error') errors += 1;
      else warnings += 1;
    }
  }

  // Drift findings stand alone (they belong to the catalog, not one Assistant),
  // so they print even when a single-Assistant run was requested.
  if (driftFindings.length > 0) {
    process.stdout.write(`${formatAssistantDiscoveryFindings(driftFindings)}\n`);
    for (const finding of driftFindings) {
      if (finding.severity === 'error') errors += 1;
      else warnings += 1;
    }
  }

  const checked = reports.length;
  process.stdout.write(
    `\n${checked} Assistant${checked === 1 ? '' : 's'} checked, ${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}; docs: ${docErrors} doc error${docErrors === 1 ? '' : 's'}.\n`,
  );
  return errors > 0 || docErrors > 0 ? 1 : 0;
}

// Run only as the process entry: importing this module (as the trigger-review
// script does when indexing adk sources) must not execute the validator or
// mutate process.exitCode.
if (require.main === module) {
  process.exitCode = main();
}
