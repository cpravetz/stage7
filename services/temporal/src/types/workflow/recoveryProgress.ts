import { missionGapTextForUser } from './completionGaps';
import { receiptsFromArtifact } from './receipts';
import type { MissionPhaseEvidence } from './taskSummary';

// Hard safety ceilings (anti-runaway). Blind count cutoffs replaced by progress-aware logic + ceilings.
export const MAX_PHASE_RECOVERY_ROUNDS_SAFETY = 12;
export const MAX_MISSION_RECOVERY_ROUNDS_SAFETY = 12;
export const MAX_NO_PROGRESS_RECOVERY_ATTEMPTS = 3;
// A completion-review verification failure (the reviewer could not produce a
// valid verdict) is recoverable, not a mission-incomplete: retry the review a
// few times before falling back to a resumable review state instead of aborting.
export const MAX_COMPLETION_VERIFICATION_RETRIES = 2;

/** Bounded reruns of a dependency whose completion did not produce its declared artifact (a missing input). */
export const MAX_DEPENDENCY_INPUT_RERUNS = 2;

/** A recovery/amendment/configuration-scaffold task id (not a normally-planned task). */
export function isRecoveryTask(taskId: string): boolean {
  return /-mission-recovery-\d+|-amendment-\d+|-configuration-request-\d+/i.test(taskId);
}

export function recoveryGapFingerprint(gaps: string[]): string {
  return [...new Set(gaps.map((gap) =>
    missionGapTextForUser(gap)
      .toLocaleLowerCase()
      .replace(/\b(?:attempt|review)\s+\d+\b/g, '')
      .replace(/\bphase-[\w-]+\b/g, '<phase>')
      .replace(/\btask-[\w-]+\b/g, '<task>')
      .replace(/\s+/g, ' ')
      .trim(),
  ))]
    .sort()
    .join('|');
}

function normalizeEvidenceToken(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

export interface RecoveryProgressObservation {
  gaps: string[];
  completedTaskIds?: string[];
  completedTaskStatuses?: string[];
  artifactNames?: string[];
  receiptOps?: string[];
  outputs?: string[];
}

export function recoveryEvidenceState(
  tasks: MissionPhaseEvidence['tasks'],
  expectedArtifacts: string[],
): Pick<RecoveryProgressObservation, 'artifactNames' | 'receiptOps'> {
  const expected = new Set(expectedArtifacts.map((name) => name.trim().toLocaleLowerCase()));
  const artifactNames: string[] = [];
  const receiptOps: string[] = [];
  for (const task of tasks) {
    for (const artifact of task.artifacts || []) {
      const name = artifact.name.trim().toLocaleLowerCase();
      if (name === 'system-action-receipts.json') {
        for (const receipt of receiptsFromArtifact(artifact)) {
          if (receipt.outcome !== 'success' || receipt.isError || receipt.outcomeKnown === false
            || receipt.toolId === '__list_tools' || receipt.toolId === '__delegate') continue;
          receiptOps.push(JSON.stringify([receipt.toolId, receipt.operation, receipt.providerRequestId, receipt.executionId]));
        }
      } else if (expected.has(name) && artifact.status !== 'blocked' && artifact.purpose !== 'execution-outcome'
        && ((typeof artifact.content === 'string' && artifact.content.trim()) || artifact.url !== undefined || artifact.data !== undefined)) {
        artifactNames.push(name);
      }
    }
  }
  return { artifactNames: [...new Set(artifactNames)], receiptOps: [...new Set(receiptOps)] };
}

export function recoveryProgressSignature(obs: RecoveryProgressObservation): string {
  const gapFp = recoveryGapFingerprint(obs.gaps);
  // Exclude recovery/amendment/config scaffolding so adding a recovery task that
  // doesn't resolve anything is not misread as progress. Include only resolution
  // evidence state (non-scaffold task outcomes + artifacts/receipts), not free-form
  // recovery outputs which can vary without resolving the gap.
  const isScaffold = (id: string) =>
    /-mission-recovery-\d+|-amendment-\d+|-configuration-request-\d+/i.test(id);
  const state = [
    ...(obs.completedTaskIds || []).filter((v) => !isScaffold(v)).map((v) => `t:${normalizeEvidenceToken(v)}`),
    ...(obs.completedTaskStatuses || []).filter((v) => !isScaffold(v)).map((v) => `s:${normalizeEvidenceToken(v)}`),
    ...(obs.artifactNames || []).map((v) => `a:${normalizeEvidenceToken(v)}`),
    ...(obs.receiptOps || []).map((v) => `r:${normalizeEvidenceToken(v)}`),
  ].sort().join('|');
  return `${gapFp}::${state}`;
}

export function hasRecoveryProgress(previous: string | undefined, current: string): boolean {
  return !previous || previous !== current;
}

export function hasEvidenceRecoveryProgress(previous: string | undefined, current: string): boolean {
  return !previous || previous.split('::')[1] !== current.split('::')[1];
}
