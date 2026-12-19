/**
 * OD-46 Part 4: the assistant-skills endpoint's workflow registry, keyed by
 * assistant id once at workflow-load time.
 *
 * Previously `index.ts` imported all 21 workflow objects by name and carried a
 * hardcoded `engagementToWorkflowAssistant` map (assistant id → workflow
 * display name) — both violations of the ADK Folder Rule
 * (ADK_OVERVIEW.md §2.1: no assistant-specific code outside the assistant
 * folder). This module replaces both with one normalized mapping built from
 * the single `allWorkflows` aggregate in `data/skills`:
 *
 * - Each workflow's `assistant` display name (e.g. 'Career') normalizes to its
 *   canonical id (e.g. 'career').
 * - Assistants whose display name diverges from their canonical id get alias
 *   ids hardcoded in ASSISTANT_ID_ALIASES below — an intentional, documented
 *   exception to the Folder Rule; assistant folders carry no aliases field
 *   (songwriting → 'songwriter', scriptwriting → 'scriptwriter' — the
 *   worker-pool spellings).
 *
 * Adding an assistant adds a workflow to `data/skills`; adding one whose
 * display name diverges from its canonical id also requires a one-line
 * addition to ASSISTANT_ID_ALIASES below.
 */

import { AssistantWorkflow } from './workflow-common';
import { allWorkflows } from '../data/skills';

/** Alias ids hardcoded here in tool-executor; assistant folders carry no aliases field. */
const ASSISTANT_ID_ALIASES: Record<string, string[]> = {
  songwriting: ['songwriter'],
  scriptwriting: ['scriptwriter'],
};

/** Lower-cased assistant id → workflow. Built once at module load. */
const registry: Map<string, AssistantWorkflow> = (() => {
  const map = new Map<string, AssistantWorkflow>();
  for (const workflow of allWorkflows) {
    const canonicalId = workflow.assistant.toLowerCase();
    map.set(canonicalId, workflow);
    for (const alias of ASSISTANT_ID_ALIASES[canonicalId] ?? []) {
      map.set(alias.toLowerCase(), workflow);
    }
  }
  return map;
})();

/**
 * Resolve an assistant id (canonical or alias, case-insensitive) to its
 * workflow. Returns undefined for an unknown id — the endpoint answers 404.
 */
export const findAssistantWorkflow = (assistantId: string): AssistantWorkflow | undefined =>
  registry.get(assistantId.trim().toLowerCase());
