import { HeuristicEntry } from '@stage7/shared';
import { MissionPendingInteraction, WorkflowInput, WorkflowResult } from '../../../types/workflow';
import { DistillationKnowledgeStore } from '../../../services/DistillationKnowledgeStore';
import { MissionStarterDeps } from './deps';
import { reviewGapSummary } from './mission-status';
import { persistFinalState } from './persistence';

export async function broadcastDirectCompletion(
  deps: MissionStarterDeps,
  input: WorkflowInput,
  result: WorkflowResult,
  workflowId: string,
): Promise<void> {
  const { eventBroadcaster } = deps;
  const completionType = result.status === 'awaiting_review'
    ? 'mission_needs_review'
    : result.status === 'incomplete'
      ? 'mission_incomplete'
      : 'mission_completed';
  const outputDetails = result.output && typeof result.output === 'object'
    ? (result.output as { outputs?: {
      status?: string;
      gaps?: unknown;
      reason?: unknown;
      pendingInteraction?: MissionPendingInteraction;
    } }).outputs
    : undefined;
  const incompleteGaps = Array.isArray(outputDetails?.gaps)
    ? outputDetails.gaps.filter((gap): gap is string => typeof gap === 'string' && gap.trim().length > 0)
    : [];
  const reviewGaps = [...new Set(incompleteGaps.map(reviewGapSummary).filter(Boolean))];
  await eventBroadcaster.broadcastMissionUpdate({
    type: completionType,
    missionId: input.missionId,
    workflowId,
    status: result.status,
    ...(result.status === 'awaiting_review'
      ? {
        data: {
          reviewStatus: outputDetails?.status || 'awaiting_review',
          gaps: reviewGaps.slice(0, 8),
          omittedGapCount: Math.max(0, incompleteGaps.length - reviewGaps.slice(0, 8).length),
          ...(incompleteGaps.some((gap) => /\buncertain\b|outcome.?unknown/i.test(gap))
            ? { outcomeUncertain: true }
            : {}),
          ...(typeof outputDetails?.reason === 'string'
            ? { reason: reviewGapSummary(outputDetails.reason) }
            : {}),
          ...(outputDetails?.pendingInteraction?.taskTitle
            ? { taskTitle: outputDetails.pendingInteraction.taskTitle }
            : {}),
          ...(outputDetails?.pendingInteraction?.permission?.toolName
            ? { toolName: outputDetails.pendingInteraction.permission.toolName }
            : {}),
        },
      }
      : result.status === 'incomplete'
      ? {
        data: {
          reason: reviewGaps.length > 0
            ? reviewGaps.join('; ')
            : 'Produced outputs did not satisfy the mission goal',
          ...(reviewGaps.length > 0 ? { gaps: reviewGaps } : {}),
        },
      }
      : {}),
    output: result.output,
    timestamp: result.completedAt || Date.now(),
  });
}

export function triggerDistillation(deps: MissionStarterDeps, input: WorkflowInput): void {
  const { httpRequest, interServiceTimeoutMs, llmCallTimeoutMs, getBrainUrl } = deps;
  try {
    const brainUrl = getBrainUrl();
    const artifacts = (process.env.ARTIFACTS_URL || process.env.PERSISTENCE_URL || 'http://artifacts:4200');
    // Fetch assistant and trigger distillation via Brain service
    httpRequest(`${artifacts}/api/artifacts/assistants/${encodeURIComponent(input.assistantId || '')}`, { timeoutMs: interServiceTimeoutMs() })
      .then(async (res) => {
        if (!res.ok) return;
        const assistant = await res.json();
        // Ask brain to distill and persist whatever it returns so the
        // learning survives mission completion; prompt assembly reads
        // these entries through the knowledge store.
        const distillRes = await httpRequest(`${brainUrl}/api/brain/distillation/trigger`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assistantId: input.assistantId,
            tenantId: input.tenantId,
            missionId: input.missionId,
          }),
          timeoutMs: llmCallTimeoutMs(),
        });
        if (distillRes.ok && input.assistantId) {
          const { heuristics } = (await distillRes.json()) as { heuristics?: unknown };
          if (Array.isArray(heuristics) && heuristics.length) {
            await DistillationKnowledgeStore.getInstance().persist({
              assistantId: input.assistantId,
              tenantId: input.tenantId,
              missionId: input.missionId,
              heuristics: heuristics as HeuristicEntry[],
            });
          }
        }
      })
      .catch(() => {});
  } catch (e) {
    // best-effort, ignore
  }
}

export async function handleDirectCompletion(
  deps: MissionStarterDeps,
  input: WorkflowInput,
  result: WorkflowResult,
  startTime: number,
  workflowId: string,
  controlCheckpoint: () => Promise<unknown>,
): Promise<void> {
  await controlCheckpoint();
  await persistFinalState(deps, input, result, startTime);
  await broadcastDirectCompletion(deps, input, result, workflowId);
  triggerDistillation(deps, input);
}
