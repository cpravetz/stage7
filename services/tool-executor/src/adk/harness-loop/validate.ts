import type { AssistantHarness } from '@stage7/shared';

export function validateHarness(harness: AssistantHarness): string[] {
  const findings: string[] = [];

  if (harness.systemPrompt !== undefined && typeof harness.systemPrompt !== 'string') {
    findings.push('harness.systemPrompt must be a string');
  }

  for (const [index, heuristic] of (harness.heuristics ?? []).entries()) {
    if (!heuristic || typeof heuristic !== 'object') {
      findings.push(`harness.heuristics[${index}] is not an object`);
      continue;
    }
    if (typeof heuristic.id !== 'string' || heuristic.id === '') {
      findings.push(`harness.heuristics[${index}] has no id`);
    }
    if (typeof heuristic.rule !== 'string' || heuristic.rule === '') {
      findings.push(`harness.heuristics[${index}] has no rule`);
    }
  }

  for (const [index, skill] of (harness.skills ?? []).entries()) {
    if (!skill || typeof skill !== 'object') {
      findings.push(`harness.skills[${index}] is not an object`);
      continue;
    }
    if (typeof skill.skillId !== 'string' || skill.skillId === '') {
      findings.push(`harness.skills[${index}] has no skillId`);
    }
  }

  return findings;
}
