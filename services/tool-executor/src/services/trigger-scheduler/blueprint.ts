import type { Tool } from '../../types';
import type { AssistantWorkflow } from '../../adk/workflow-common';
import type { BlueprintScheduleCandidate } from '../../adk/trigger-schedule';

export function buildBlueprintTriggers(
  getTools: () => Tool[],
  getWorkflows: () => AssistantWorkflow[],
): BlueprintScheduleCandidate[] {
  const owners = new Map<string, string>();
  for (const workflow of getWorkflows()) {
    const assistantId = (workflow.assistant || '').trim().toLowerCase();
    for (const skill of workflow.skills ?? []) {
      if (!owners.has(skill.id)) owners.set(skill.id, assistantId);
    }
  }

  const candidates: BlueprintScheduleCandidate[] = [];
  for (const tool of getTools()) {
    const assistantId = owners.get(tool.id);
    if (!assistantId) continue;
    const confirmBeforeSend = (tool as { confirmBeforeSend?: boolean }).confirmBeforeSend === true;
    for (const trigger of tool.triggers ?? []) {
      if (trigger.kind !== 'schedule') continue;
      candidates.push({
        skillId: tool.id,
        assistantId,
        confirmBeforeSend,
        cron: trigger.cron,
        ...(trigger.cadence ? { cadence: trigger.cadence } : {}),
        defaultInput: trigger.defaultInput ?? {},
        enabled: true,
      });
    }
  }
  return candidates;
}
