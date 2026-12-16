import type { ValidationFinding, ValidationReport } from './types';

export function formatFinding(finding: ValidationFinding): string {
  return `${finding.severity === 'error' ? 'error' : 'warn '} [${finding.rule}] ${finding.location}: ${finding.message}`;
}

/** Renders a report as the text `adk:validate` prints. */
export function formatReport(report: ValidationReport): string {
  const lines: string[] = [];
  const status = report.ok ? 'OK' : 'FAILED';
  lines.push(
    `${status}  ${report.assistantId}  (${report.canonicalCount} skills, ${report.toolCount} tools, ${report.findings.length} findings)`,
  );

  for (const finding of report.findings) {
    lines.push(`  ${formatFinding(finding)}`);
  }

  return lines.join('\n');
}
