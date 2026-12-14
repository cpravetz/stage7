import { MissionArtifact, Task } from '@stage7/shared';

/**
 * Per-phase mission result shape shared by the in-process mission engine
 * (MissionOrchestrator) and the completion/stage listeners.
 */
export interface MissionPhaseOutput {
  phaseId: string;
  name: string;
  status: 'completed' | 'incomplete';
  tasks: Array<{
    taskId: string;
    status: 'completed' | 'incomplete' | 'failed' | 'pending';
    artifacts: MissionArtifact[];
    output?: string;
  }>;
}

export interface CompletedTaskSummary {
  taskId: string;
  status?: string;
  output: string;
  artifactNames: string[];
  artifacts?: MissionArtifact[];
  expectedArtifacts?: string[];
  requiredActions?: NonNullable<Task['requiredActions']>;
  requiresExternalAction?: boolean;
  /** Task 7: original unmet requirement(s) this recovery work/evidence targets. */
  resolvesTaskIds?: string[];
  resolvesGaps?: string[];
}

export function completedTaskIdsWithSummaries(
  taskIds: string[],
  summaries: Iterable<Pick<CompletedTaskSummary, 'taskId'>>,
): string[] {
  const summarizedTaskIds = new Set(Array.from(summaries, (summary) => summary.taskId));
  return taskIds.filter((taskId) => summarizedTaskIds.has(taskId));
}

export function recoveryTaskDependencies(
  tasks: Task[],
  summaries: Iterable<Pick<CompletedTaskSummary, 'taskId'>>,
  targetTaskIds: string[],
): string[] {
  const summarized = new Set(Array.from(summaries, (summary) => summary.taskId));
  const completed = tasks.filter((task) => task.status === 'completed' && summarized.has(task.id));
  const original = completed.filter((task) => !/-mission-recovery-\d+/i.test(task.id));
  const targets = new Set(targetTaskIds);
  const prioritized = [...original.filter((task) => targets.has(task.id)), ...original.filter((task) => !targets.has(task.id))];
  const recentRecovery = completed.filter((task) => /-mission-recovery-\d+/i.test(task.id)).slice(-6);
  return [...prioritized.slice(0, 12 - recentRecovery.length), ...recentRecovery].map((task) => task.id);
}

export interface MissionPhaseEvidence {
  phaseId: string;
  status: string;
  tasks: Array<{
    taskId: string;
    status: string;
    artifacts: MissionArtifact[];
    output?: string;
  }>;
}

export function createCompletedTaskSummary(
  taskId: string,
  output: string,
  artifacts: MissionArtifact[],
  requiredActions?: NonNullable<Task['requiredActions']>,
  requiresExternalAction = false,
  expectedArtifacts?: string[],
  resolves?: { taskIds?: string[]; gaps?: string[] },
): CompletedTaskSummary {
  const externalActionRequired = requiresExternalAction
    || (requiredActions || []).some((action) => action.toolId === '__external_action__');
  const normalizedRequiredActions = requiredActions?.filter(
    (action) => action.toolId !== '__external_action__',
  );
  const textLimit = 1_200;
  const receiptLimit = 16_000;
  const artifactLimit = 5;
  const receipts = artifacts.find((artifact) =>
    artifact.name.toLocaleLowerCase() === 'system-action-receipts.json',
  );
  const selectedArtifacts = [
    ...(receipts ? [receipts] : []),
    ...artifacts.filter((artifact) => artifact !== receipts),
  ].slice(0, artifactLimit);
  return {
    taskId,
    output: output.length > textLimit ? `${output.slice(0, textLimit)} [truncated]` : output,
    artifactNames: artifacts.map((artifact) => artifact.name),
    ...(expectedArtifacts ? { expectedArtifacts } : {}),
    artifacts: selectedArtifacts.map((artifact) => {
      if (typeof artifact.content === 'string') {
        const contentLimit = artifact === receipts ? receiptLimit : textLimit;
        const mediaType = artifact.mediaType || artifact.mimeType || artifact.contentType || artifact.type || '';
        const isBinary = artifact.contentEncoding === 'base64'
          || (mediaType.includes('/') && !mediaType.startsWith('text/') && !mediaType.includes('json') && !mediaType.includes('xml'));
        return {
          ...artifact,
          content: isBinary
            ? undefined
            : artifact.content.length > contentLimit
              ? `${artifact.content.slice(0, contentLimit)} [truncated]`
              : artifact.content,
          ...(isBinary ? { contentOmitted: true } : {}),
        };
      }
      if (artifact.content !== undefined) {
        const serialized = JSON.stringify(artifact.content);
        const contentLimit = artifact === receipts ? receiptLimit : textLimit;
        return {
          ...artifact,
          content: serialized.length > contentLimit
            ? `${serialized.slice(0, contentLimit)} [truncated]`
            : artifact.content,
        };
      }
      return artifact;
    }),
    ...(normalizedRequiredActions ? { requiredActions: normalizedRequiredActions } : {}),
    ...(externalActionRequired ? { requiresExternalAction: true } : {}),
    ...(resolves?.taskIds?.length ? { resolvesTaskIds: resolves.taskIds } : {}),
    ...(resolves?.gaps?.length ? { resolvesGaps: resolves.gaps.slice(0, 20) } : {}),
  };
}
