import * as _H from './helpers';
import {
  AgentExecutionPolicy,
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
  MissionArtifact,
  Plan,
  Phase,
  Task,
  sanitizeAgentMessage,
} from '@stage7/shared';
import { logger } from '@stage7/shared';
import {
  MissionAgentRuntime,
  MISSION_TASK_EXECUTION_POLICY,
  TaskExecutionResult,
} from '../../agent/MissionAgentRuntime';
import { applyRuntimeTaskRequirements } from '../../agent/TaskRequirements';
import { missingExpectedArtifacts } from '../../agent/TaskResultParser';
import {
  CompletedTaskSummary,
  MAX_COMPLETION_VERIFICATION_RETRIES,
  MAX_MISSION_RECOVERY_ROUNDS_SAFETY,
  MAX_NO_PROGRESS_RECOVERY_ATTEMPTS,
  createCompletedTaskSummary,
  gapIsDataOrStateIssue,
  hasEvidenceRecoveryProgress,
  MissionPhaseOutput,
  missionExecutionEvidenceGaps,
  recoveryEvidenceState,
  recoveryProgressSignature,
  recoveryTaskDependencies,
} from '../../types/workflow';
import {
  FAILURE_CODES,
  MissionPersistence,
  extractFailureCode,
  isFatalServiceError,
} from '../MissionPersistence';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import {
  MissionExecutor,
  MissionUserInterruptionError,
  agentIdentityForRole,
  missionPromptWithMessages,
} from '../MissionExecutor';

import type { MissionRecovery } from './MissionRecovery';
export async function evaluateMissionCompletionImpl(self: MissionRecovery,
    ctx: Pick<MissionContext, 'missionId' | 'prompt' | 'tenantId' | 'metadata' | 'agentRuntimeUrl' | 'userMessages'>,
    plan: Plan,
    outputs: {
      phases?: Array<{
        phaseId?: string;
        status?: string;
        tasks?: Array<{
          taskId?: string;
          status?: string;
          artifacts?: MissionArtifact[];
          output?: string;
        }>;
      }>;
    },
  ): Promise<{ satisfied: boolean; gaps: string[]; verificationFailed?: boolean }> {
    const phases = outputs?.phases || [];
    if (!plan.phases.length) {
      return { satisfied: false, gaps: ['The mission plan contains no phases.'] };
    }
    const malformedEvidenceGaps: string[] = [];
    const evidencePhases = phases.flatMap((phase) => {
      if (typeof phase.phaseId !== 'string') {
        malformedEvidenceGaps.push('An execution result is missing its phase ID.');
        return [];
      }
      const tasks = (phase.tasks || []).flatMap((task) => {
        if (typeof task.taskId !== 'string') {
          malformedEvidenceGaps.push(`A task result in phase "${phase.phaseId}" is missing its task ID.`);
          return [];
        }
        return [{
          taskId: task.taskId,
          status: task.status || 'unknown',
          artifacts: task.artifacts || [],
          output: task.output,
        }];
      });
      return [{ phaseId: phase.phaseId, status: phase.status || 'unknown', tasks }];
    });
    const evidenceGaps = [
      ...malformedEvidenceGaps,
      ...missionExecutionEvidenceGaps(plan, evidencePhases),
    ];
    if (evidenceGaps.length > 0) {
      logger.warn(
        { missionId: ctx.missionId, gaps: evidenceGaps },
        'Mission completion review refused because planned task evidence is incomplete',
      );
      return { satisfied: false, gaps: evidenceGaps };
    }

    const agentRuntime = self.agentRuntime;
    const plannedTasks = new Map(plan.phases.flatMap((phase) =>
      phase.tasks.map((task) => [JSON.stringify([phase.id, task.id]), task] as const),
    ));
    const completedTaskSummaries: CompletedTaskSummary[] = phases.flatMap((phase, phaseIndex) =>
      (phase.tasks || []).map((task, taskIndex) => {
        const artifacts = task.artifacts || [];
        const taskId = task.taskId || `phase-${phaseIndex + 1}-task-${taskIndex + 1}`;
        return {
          taskId,
          status: task.status,
          output: task.output || '',
          artifactNames: artifacts.map((artifact) => artifact.name),
          artifacts,
          expectedArtifacts: plannedTasks.get(JSON.stringify([phase.phaseId, taskId]))?.expectedArtifacts || [],
          requiredActions: plannedTasks.get(JSON.stringify([phase.phaseId, taskId]))?.requiredActions || [],
          requiresExternalAction: plannedTasks.get(JSON.stringify([phase.phaseId, taskId]))?.requiresExternalAction,
        };
      }),
    );
    const review = await agentRuntime.reviewMissionCompletion(
      missionPromptWithMessages(ctx),
      plan.summary || '',
      completedTaskSummaries,
    );
    // The Mission Evaluator owns the completion-review decision; broadcast it
    // as an attributed monologue so the reasoning is visible in the UI.
    try {
      await agentRuntime.emitMonologue({
        agentRole: 'mission-evaluator',
        thought: review.satisfied
          ? `Mission completion review: I evaluated the observed task outputs and artifacts against the mission goal "${ctx.prompt.slice(0, 120)}" and found all requirements satisfied. The mission may complete.`
          : `Mission completion review: I evaluated the observed task outputs and artifacts against the mission goal "${ctx.prompt.slice(0, 120)}" and found ${review.gaps.length} unmet requirement(s): ${review.gaps.join('; ')}. The mission must not be marked complete.`,
        text: review.satisfied
          ? 'Mission completion review: all requirements satisfied.'
          : `Mission completion review: ${review.gaps.length} unmet requirement(s) found.`,
        kind: 'completion-review',
        data: { satisfied: review.satisfied, gaps: review.gaps },
      });
    } catch (err) {
      logger.warn({ missionId: ctx.missionId, err: err instanceof Error ? err.message : String(err) }, 'Failed to emit completion-review monologue');
    }
    if (!review.satisfied) {
      logger.warn(
        { missionId: ctx.missionId, gaps: review.gaps },
        'Mission completion review identified unmet requirements',
      );
    }
    return review;
  }

