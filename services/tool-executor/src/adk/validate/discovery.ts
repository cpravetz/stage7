import * as fs from 'fs';
import * as path from 'path';
import type { ValidationFinding } from './types';
import { formatFinding } from './format';

/** The scaffolding folder: a template for new Assistants, never a live one. */
export const TEMPLATE_ASSISTANT_DIRNAME = 'template';

/**
 * Marker file that opts a folder out of the drift check.
 *
 * For a folder that is a work in progress, a fixture, or something else that is
 * neither a live Assistant nor scaffolding. The marker is the explicit claim;
 * an unmarked folder is treated as an Assistant someone forgot to list.
 */
export const ADK_OPTOUT_FILENAME = '.adk-optout';

/**
 * Folder/list parity (OD-35 D2): every folder under `src/assistants/` is in
 * `ASSISTANT_IDS`, and every listed id has a folder. The static list stays the
 * runtime source of truth — this only validates it, so a new Assistant cannot
 * ship as a folder nobody registered, and a listed id cannot silently lose the
 * folder that was supposed to back it.
 */
export function assistantDiscoveryFindings(
  assistantsDir: string,
  listedIds: readonly string[],
): ValidationFinding[] {
  const findings: ValidationFinding[] = [];
  let folders: string[];
  try {
    folders = fs
      .readdirSync(assistantsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (err) {
    findings.push({
      rule: 'assistant-list-drift',
      severity: 'error',
      assistantId: '(catalog)',
      location: assistantsDir,
      message: `assistants folder could not be read: ${err instanceof Error ? err.message : String(err)}`,
    });
    return findings;
  }

  const listed = new Set(listedIds);
  for (const folder of folders) {
    // The scaffolding folder is excluded in code, not by comment: it is not a
    // live Assistant and validating it would advertise tools no runtime serves.
    if (folder === TEMPLATE_ASSISTANT_DIRNAME) continue;
    if (fs.existsSync(path.join(assistantsDir, folder, ADK_OPTOUT_FILENAME))) continue;
    if (!listed.has(folder)) {
      findings.push({
        rule: 'assistant-list-drift',
        severity: 'error',
        assistantId: folder,
        location: `src/assistants/${folder}`,
        message:
          `folder exists but is not in ASSISTANT_IDS. Add the id to the catalog, ` +
          `or drop an ${ADK_OPTOUT_FILENAME} file in the folder if it is not a live Assistant.`,
      });
    }
  }
  for (const id of listedIds) {
    if (!folders.includes(id)) {
      findings.push({
        rule: 'assistant-list-drift',
        severity: 'error',
        assistantId: id,
        location: `src/assistants/${id}`,
        message: 'listed in ASSISTANT_IDS but no folder backs it; the runtime registry cannot load it.',
      });
    }
  }
  return findings;
}

/** Renders the drift findings as `adk:validate` prints them. */
export function formatAssistantDiscoveryFindings(findings: ValidationFinding[]): string {
  const lines = ['Assistant folder drift:'];
  for (const finding of findings) lines.push(`  ${formatFinding(finding)}`);
  return lines.join('\n');
}
