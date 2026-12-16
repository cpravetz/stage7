import { Phase, Plan } from '@stage7/shared';
import { missingExpectedArtifacts } from '../../agent/TaskResultParser';
import {
  MissionPhaseOutput,
  gapIsDataOrStateIssue,
  recoveryEvidenceState,
  recoveryProgressSignature,
} from '../../types/workflow';
import type { MissionRunState } from '../MissionPersistence';
import {
  MAX_SOURCE_TASK_RERUNS,
  artifactNamesFromGaps,
  artifactRecoveryInstruction,
} from './helpers';

/** First non-recovery task named by a gap whose result is missing/incomplete and may still be rerun. */
export function findMissingInputSource(
  plan: Plan,
  gaps: string[],
  sourceTaskRerunCounts: Map<string, number>,
): { phase: Phase; task: Plan['phases'][number]['tasks'][number] } | undefined {
  return plan.phases
    .flatMap((candidatePhase) => candidatePhase.tasks.map((candidateTask) => ({
      phase: candidatePhase,
      task: candidateTask,
    })))
    .find(({ task }) =>
      !/-amendment-\d+|-mission-recovery-\d+/i.test(task.id)
      && ((sourceTaskRerunCounts.get(task.id) ?? 0) < MAX_SOURCE_TASK_RERUNS)
      && gaps.some((gap: string) => gap.includes(task.id) || gap.includes(task.title))
      && (task.status !== 'completed'
        || gapIsDataOrStateIssue(gaps.find((gap: string) => gap.includes(task.id) || gap.includes(task.title)) || '')
        || gaps.some((gap: string) => /is missing expected artifact/i.test(gap)
          && (gap.includes(task.id) || gap.includes(task.title)))));
}

export function computeCompletionSignature(
  state: MissionRunState,
  plan: Plan,
  gaps: string[],
): string {
  const allEvidenceTasks = (state.outputs.phases as MissionPhaseOutput[]).flatMap((output) => output.tasks);
  return recoveryProgressSignature({
    gaps,
    completedTaskIds: allEvidenceTasks.filter((t) => t.status === 'completed').map((t) => t.taskId),
    completedTaskStatuses: allEvidenceTasks.map((t) => `${t.taskId}:${t.status}`),
    ...recoveryEvidenceState(allEvidenceTasks, plan.phases.flatMap((phase) =>
      phase.tasks.filter((task) => !/-amendment-\d+|-mission-recovery-\d+/i.test(task.id))
        .flatMap((task) => task.expectedArtifacts || []))),
    outputs: allEvidenceTasks.map((t) => t.output || ''),
  });
}

export function findRecoveryPhase(plan: Plan, gaps: string[]): Phase | undefined {
  return plan.phases.find((phase) =>
    gaps.some((gap: string) =>
      gap.includes(phase.id)
      || gap.includes(phase.name)
      || phase.tasks.some((task) => gap.includes(task.id)),
    ),
  ) || plan.phases.at(-1);
}

export function targetTaskIdsFor(recoveryPhase: Phase, gaps: string[]): string[] {
  return [...new Set(
    recoveryPhase.tasks
      .filter((task) => !task.id.includes('-mission-recovery-') && gaps.some((gap: string) => gap.includes(task.id) || gap.includes(task.title)))
      .map((task) => task.id),
  )];
}

export function buildNoProgressGuidance(madeProgress: boolean, lastRecoveryIssue: string): string {
  return [
    !madeProgress
      ? ' Previous attempts made no observable progress on the same gaps; use a different authorized approach and do not repeat the same recovery steps. If a required value or authorization is missing, ask the user for it and wait.'
      : '',
    lastRecoveryIssue ? ` The previous recovery attempt reported: ${lastRecoveryIssue.slice(0, 1000)}. Address that specific blocker; do not repeat a failed tool call unchanged.` : '',
  ].join('');
}

/** Advances per-artifact attempt counters and builds the incremental-retry guidance. */
export function buildIncrementalGuidance(
  gaps: string[],
  pendingArtifactNames: string[],
  artifactAttempts: Map<string, number>,
): { pendingArtifactNames: string[]; incrementalGuidance: string } {
  const gapArtifactCandidates = artifactNamesFromGaps(gaps)
    .filter((name) => !pendingArtifactNames.includes(name));
  for (const name of [...pendingArtifactNames, ...gapArtifactCandidates]) {
    if (!artifactAttempts.has(name)) artifactAttempts.set(name, 0);
    artifactAttempts.set(name, (artifactAttempts.get(name) || 0) + 1);
  }
  pendingArtifactNames = [...new Set([...pendingArtifactNames, ...gapArtifactCandidates])];
  const artifactInstructions = pendingArtifactNames.map((name) =>
    artifactRecoveryInstruction(name, artifactAttempts.get(name) || 1, true));
  const incrementalGuidance = artifactInstructions.length > 0
    ? ` Produce only the artifacts that are still missing, one deliverable per attempt, using the method given for each: ${artifactInstructions.join(' ')}`
    : '';
  return { pendingArtifactNames, incrementalGuidance };
}

export function computeTargetedExpectedArtifacts(
  recoveryPhase: Phase,
  phaseOutput: MissionPhaseOutput,
  targetTaskIds: string[],
  gaps: string[],
): string[] {
  const availableArtifacts = phaseOutput.tasks
    .filter((task) => task.status === 'completed')
    .flatMap((task) => task.artifacts);
  const gapArtifactNames = artifactNamesFromGaps(gaps);
  const targetedExpectedArtifacts = [...new Set([
    ...recoveryPhase.tasks
      .filter((task) => targetTaskIds.includes(task.id))
      .flatMap((task) => task.expectedArtifacts || []),
    ...gapArtifactNames,
  ])].filter((name) => !availableArtifacts.some((artifact) => missingExpectedArtifacts([artifact], [name]).length === 0));
  const expectedArtifacts = targetedExpectedArtifacts.length > 0
    ? targetedExpectedArtifacts.slice(0, 5)
    : [];
  return expectedArtifacts;
}
