import type { AssistantHarness } from '@stage7/shared';
import type { HarnessEditCandidate, HarnessGatePolicy, HarnessEditSpec } from './types';
import { deepMerge, hashText } from './utils';
import { mergeHarness } from './merge';
import { decideHarnessGate } from './gate';
import { validateHarness } from './validate';
import { diffPaths, diffHarness } from './diff';

export function proposeHarnessEdit(
  current: AssistantHarness,
  candidate: HarnessEditCandidate,
  policy: HarnessGatePolicy,
): { spec: HarnessEditSpec } | { rejection: { reason: string; findings: string[] } } {
  if (!candidate.harness && !candidate.patch) {
    return { rejection: { reason: 'the candidate proposes neither a harness nor a patch', findings: [] } };
  }

  const merged = candidate.harness
    ? (deepMerge(
        current as Record<string, unknown>,
        candidate.harness as Record<string, unknown>,
      ) as AssistantHarness)
    : mergeHarness(current, candidate.patch as any);

  const findings = validateHarness(merged);
  if (findings.length > 0) {
    return { rejection: { reason: 'the proposed harness is not valid', findings } };
  }

  const changedPaths = diffPaths(
    current as unknown as Record<string, unknown>,
    merged as unknown as Record<string, unknown>,
  );
  const gate = decideHarnessGate(changedPaths, candidate.affectedSkillIds ?? [], policy);
  const risk: 'advisory' | 'behavioral' = changedPaths.every(
    (path) => path.startsWith('heuristics') || path.startsWith('memory'),
  )
    ? 'advisory'
    : 'behavioral';

  return {
    spec: {
      candidateId: candidate.id,
      kind: candidate.kind,
      rationale: candidate.rationale,
      diff: diffHarness(current, merged),
      changedPaths,
      merged,
      gate,
      risk,
      diffHash: hashText(diffHarness(current, merged)),
    },
  };
}
