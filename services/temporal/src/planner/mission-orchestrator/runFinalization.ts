import { Plan, sanitizeAgentMessage } from '@stage7/shared';
import { logger } from '@stage7/shared';
import type { MissionAgentRuntime } from '../../agent/MissionAgentRuntime';
import {
  classifyMissionCompletionGaps,
  missionGapTextForUser,
} from '../../types/workflow';
import type { MissionPhaseOutput } from '../../types/workflow';
import { MissionCompletedListener } from '../../listeners/MissionCompletedListener';
import { extractFailureCode } from '../MissionPersistence';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';

/** Outcome of the mission-recovery loop, as returned by recoverMission. */
export interface MissionRecoveryOutcome {
  verified: boolean;
  gaps: string[];
  reason: string;
  verificationFailed: boolean;
  lastRecoveryIssue: string;
}

/** Initial per-run state for MissionOrchestrator.run (verbatim defaults). */
export function createRunState(ctx: MissionContext): MissionRunState {
  return {
    workflowInput: {
      missionId: ctx.missionId,
      tenantId: ctx.tenantId || 'tenant-1',
      assistantId: ctx.assistantId || 'general',
      prompt: ctx.prompt,
      metadata: {
        ...ctx.metadata,
        assistantId: ctx.assistantId || 'general',
        entityId: typeof ctx.metadata?.entityId === 'string' && ctx.metadata.entityId.trim()
          ? ctx.metadata.entityId.trim()
          : ctx.missionId,
      },
    },
    plan: undefined,
    pendingInteraction: ctx.resumeCheckpoint?.pendingInteraction,
    completedTasks: new Map(),
    completedPhases: new Set(),
    completedTaskSummaries: new Map(),
    outputs: { phases: [] },
    compensations: [],
    sharedMissionAgentId: '',
    uncertainActionIssue: '',
    directResponse: false,
    directResponseText: '',
    retryTaskId: undefined,
  };
}

/** Direct conversational-response short-circuit from run(): control checkpoint, broadcast, return. */
export async function broadcastDirectResponse(
  ctx: MissionContext,
  state: MissionRunState,
): Promise<{ plan: Plan; outputs: any; compensations: Array<{ phaseId: string; action: string }> }> {
  await ctx.controlCheckpoint?.();
  const responseText = state.directResponseText || 'The feedback was received and no mission task change was needed.';
  await ctx.broadcast({
    type: 'agent_response',
    missionId: ctx.missionId,
    timestamp: Date.now(),
    data: {
      agentId: 'agent-' + ctx.missionId + '-planner',
      agentName: 'Mission Planner',
      agentRole: 'planner',
      content: responseText,
    },
  });
  return {
    plan: state.plan!,
    outputs: { ...state.outputs, status: 'completed', conversationalResponse: true },
    compensations: state.compensations,
  };
}

export interface ApplyCompletionOutcomeDeps {
  agentRuntime: MissionAgentRuntime;
}

/**
 * Terminal handling after recoverMission: verified missions emit the
 * mission-director monologue and notify the completion listener; unverified
 * missions classify the remaining gaps and record the terminal status.
 * Finally all agents are stopped (unless awaiting review). Bodies verbatim.
 */
export async function applyCompletionOutcome(
  deps: ApplyCompletionOutcomeDeps,
  ctx: MissionContext,
  state: MissionRunState,
  completion: MissionRecoveryOutcome,
): Promise<void> {
  if (completion.verified) {
    await deps.agentRuntime.emitMonologue({
      agentRole: 'mission-director',
      thought: `Mission completion is verified: all completion criteria are met and no gaps remain. I am marking the mission status as completed.`,
      text: `Mission completed: all criteria met.`,
      data: { decision: 'mission_completed' },
    });
    state.outputs.status = 'completed';
    await new MissionCompletedListener().onMissionCompleted(
      state.workflowInput,
      state.plan!,
      state.outputs.phases as MissionPhaseOutput[],
    );
  } else {
    const terminal = completion.verificationFailed
      ? {
          status: 'awaiting_review' as const,
          reason: completion.reason || 'Mission completion could not be automatically verified; the mission needs review.',
          question: undefined as string | undefined,
        }
      : classifyMissionCompletionGaps(ctx.prompt, completion.gaps, { failureCode: extractFailureCode(completion.lastRecoveryIssue) });
    const userFacingGaps = completion.gaps
      .map((gap) => missionGapTextForUser(gap))
      .filter(Boolean);
    state.outputs.status = terminal.status;
    state.outputs.gaps = userFacingGaps.length > 0
      ? [...new Set(userFacingGaps)]
      : ['The remaining work could not be verified from the saved evidence.'];
    state.outputs.reason = sanitizeAgentMessage(
      terminal.status === 'awaiting_review'
        ? 'The mission reached a safe pause. Resume it to retry only the remaining work; completed work will not be repeated.'
        : completion.reason || terminal.reason,
      'The mission needs review before it can finish.',
    ).text;
    if (terminal.status === 'awaiting_review' && terminal.question) {
      (state.outputs as any).question = sanitizeAgentMessage(terminal.question, 'The mission needs your review.').text;
    }
    await deps.agentRuntime.emitMonologue({
      agentRole: 'mission-director',
      thought: terminal.status === 'awaiting_review'
        ? `Mission requires user attention before it can continue: ${terminal.reason}`
        : `Mission could not be completed automatically; remaining issues are agent-execution failures rather than user actions: ${(completion.gaps.slice(0, 5).join('; ') || terminal.reason)}`,
      text: terminal.status === 'awaiting_review' ? 'Mission needs user review/input.' : 'Mission ended incomplete due to unresolved execution issues.',
      data: { decision: terminal.status === 'awaiting_review' ? 'mission_needs_review' : 'mission_incomplete', gaps: completion.gaps, reason: state.outputs.reason },
    });
  }

  try {
    if (deps.agentRuntime && state.outputs.status !== 'awaiting_review') {
      await deps.agentRuntime.stopAllAgents();
    }
  } catch (err) {
    logger.warn({ missionId: ctx.missionId, err: err instanceof Error ? err.message : String(err) }, 'Failed to stop agents on mission completion');
  }
}
