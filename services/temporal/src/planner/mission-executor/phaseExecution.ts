import { Phase } from '@stage7/shared';
import { logger } from '@stage7/shared';
import { MissionStageCompletedListener } from '../../listeners/MissionStageCompletedListener';
import type { MissionPhaseOutput } from '../../types/workflow';
import type { MissionRunState } from '../MissionPersistence';
import type { MissionContext } from '../MissionOrchestrator';
import type { MissionExecutor } from '../MissionExecutor';
import { findUncertainAction } from './helpers';

/**
 * Executes one phase of the adopted plan (the body of the former phase
 * loop): replays checkpointed tasks, runs pending tasks, applies
 * phase-review recovery rounds, and resolves phase approval. Returns the
 * state-machine transition for the driver loop.
 */
export async function executePhaseImpl(
  host: MissionExecutor,
  ctx: MissionContext,
  state: MissionRunState,
  phaseIndex: number,
): Promise<{ kind: 'completed' } | { kind: 'incomplete' } | { kind: 'rejected'; phaseId: string; reason?: string }> {
  const agentRuntime = host.agentRuntime;
    let phase = state.plan!.phases[phaseIndex]!;
    let phaseIsComplete = state.completedPhases.has(phase.id);
    if (phaseIsComplete && phase.tasks.some((task) =>
      !state.completedTasks.has(JSON.stringify([phase.id, task.id])),
    )) {
      logger.warn(
        { missionId: ctx.missionId, phaseId: phase.id },
        'Checkpoint marked a phase complete without all task results; resuming the missing work',
      );
      phaseIsComplete = false;
      state.completedPhases.delete(phase.id);
    }
    if (!phaseIsComplete) {
      await host.broadcast({ type: 'phase_started', missionId: ctx.missionId, timestamp: Date.now(), data: { phaseId: phase.id, phaseName: phase.name } });
      await host.persistence.updatePhase(ctx, phase.id, { status: 'in_progress' });
      phase.status = 'in_progress';
    }
    const phaseOutput: any = {
      phaseId: phase.id,
      name: phase.name,
      status: 'completed',
      tasks: phaseIsComplete
        ? phase.tasks.map((task) => ({
          taskId: task.id,
          status: task.status,
          artifacts: task.artifacts || [],
          output: task.output || '',
        }))
        : [],
    };
    const completedInPhase = new Set<string>();
    // Guidance injected when a completed dependency is reopened for a bounded rerun
    // because it did not produce a declared artifact (a missing input).
    const taskRerunGuidance = new Map<string, string>();
    for (const task of phase.tasks) {
      const savedTask = state.completedTasks.get(JSON.stringify([phase.id, task.id]));
      if (savedTask) await host.executeTaskActivity(ctx, state, phase, phaseOutput, completedInPhase, taskRerunGuidance, task, savedTask);
    }

    await host.runPendingTasks(ctx, state, phase, phaseOutput, completedInPhase, taskRerunGuidance);
    await host.controlCheckpoint?.();
    state.uncertainActionIssue = findUncertainAction(phaseOutput);
    if (state.uncertainActionIssue) {
      phaseOutput.status = 'incomplete';
      state.outputs.phases.push(phaseOutput);
      return { kind: 'incomplete' };
    }
      const phaseRun = { phase };
      let phaseReviewSatisfied = phaseIsComplete;
      if (!phaseIsComplete) {
        phaseReviewSatisfied = await host.recoverPhaseFn!(ctx, state, phaseRun, phaseOutput, completedInPhase, taskRerunGuidance);
      }
      phase = phaseRun.phase;
    if (!phaseReviewSatisfied) {
      logger.error({ missionId: ctx.missionId, phaseId: phase.id }, 'Mission phase was not completed because its review did not confirm the phase goal');
      phaseOutput.status = 'incomplete';
      await host.persistence.updatePhase(ctx, phase.id, { status: 'in_progress' });
      phase.status = 'in_progress';
      state.outputs.phases.push(phaseOutput);
      return { kind: 'incomplete' };
    }
    if (!phaseIsComplete) {
      await agentRuntime.emitMonologue({
        agentRole: 'mission-director',
        phaseId: phase.id,
        thought: `Phase "${phase.name}" review is satisfied: its tasks are completed and the phase reviewer confirmed the phase goal. The phase is complete. I am marking it awaiting_approval so the completion is persisted before the mission continues to the next phase.`,
        text: `Phase "${phase.name}" is complete; moving to awaiting_approval.`,
        data: { phaseId: phase.id, phaseName: phase.name, decision: 'phase_complete_awaiting_approval' },
      });
      await host.persistence.updatePhase(ctx, phase.id, { status: 'awaiting_approval' });
      phase.status = 'awaiting_approval';
      await host.broadcast({ type: 'phase_completed', missionId: ctx.missionId, timestamp: Date.now(), data: { phaseId: phase.id, phaseName: phase.name, artifacts: phaseOutput.tasks.flatMap((t: any) => t.artifacts) } });
    }

    if (phaseIsComplete) {
      state.outputs.phases.push(phaseOutput);
      await new MissionStageCompletedListener().onStageCompleted(
        state.workflowInput,
          state.plan!,
        phaseOutput as MissionPhaseOutput,
      );
      return { kind: 'completed' };
    }
    const approvalOutcome = await resolvePhaseApproval(host, ctx, phase);
    if (approvalOutcome) return approvalOutcome;
    state.completedPhases.add(phase.id);
    host.persistence.checkpoint(ctx, state);
    state.outputs.phases.push(phaseOutput);
    if (phaseOutput.status === 'completed') {
      await new MissionStageCompletedListener().onStageCompleted(
        state.workflowInput,
          state.plan!,
        phaseOutput as MissionPhaseOutput,
      );
    }
    return { kind: 'completed' };
}

async function resolvePhaseApproval(
  host: MissionExecutor,
  ctx: MissionContext,
  phase: Phase,
): Promise<{ kind: 'rejected'; phaseId: string; reason?: string } | undefined> {
  const agentRuntime = host.agentRuntime;
  if (phase.requiresApproval) {
    const question = phase.approvalQuestion || `Phase "${phase.name}" complete. Approve to continue?`;
    const approvalId = `approval-${ctx.missionId}-${phase.id}-${Date.now()}`;
    await agentRuntime.emitMonologue({
      agentRole: 'mission-director',
      phaseId: phase.id,
      thought: `Phase "${phase.name}" is complete and its plan requires explicit approval before the mission continues. I am requesting approval with question: "${question}". The mission will pause here until the user approves or rejects.`,
      text: `Requesting approval for phase "${phase.name}".`,
      data: { phaseId: phase.id, phaseName: phase.name, decision: 'approval_requested' },
    });
    await host.persistence.updatePhase(ctx, phase.id, { approvalQuestion: question });
    phase.approvalQuestion = question;
    await host.broadcast({
      type: 'approval_requested',
      missionId: ctx.missionId,
      timestamp: Date.now(),
      data: { approvalId, phaseId: phase.id, phaseName: phase.name, question },
    });
    const decision = await ctx.waitForApproval(phase.id, question);
    if (!decision.approved) {
      await agentRuntime.emitMonologue({
        agentRole: 'mission-director',
        phaseId: phase.id,
        thought: `The user rejected phase "${phase.name}": ${decision.reason}. I am halting the mission at this phase with status rejected_at_phase; no further phases will execute.`,
        text: `Phase "${phase.name}" rejected by user; mission halted.`,
        data: { phaseId: phase.id, reason: decision.reason, decision: 'approval_rejected' },
      });
      await host.persistence.updatePhase(ctx, phase.id, { status: 'rejected', rejectionReason: decision.reason });
      phase.status = 'rejected';
      phase.rejectionReason = decision.reason;
      await host.broadcast({ type: 'approval_rejected', missionId: ctx.missionId, timestamp: Date.now(), data: { phaseId: phase.id, reason: decision.reason } });
      return { kind: 'rejected', phaseId: phase.id, reason: decision.reason };
    }
    await agentRuntime.emitMonologue({
      agentRole: 'mission-director',
      phaseId: phase.id,
      thought: `The user approved phase "${phase.name}". I am marking the phase approved and the mission will continue to the next phase.`,
      text: `Phase "${phase.name}" approved by user.`,
      data: { phaseId: phase.id, decision: 'approval_approved' },
    });
    await host.persistence.updatePhase(ctx, phase.id, { status: 'approved', approvedAt: Date.now(), approvedBy: 'user' });
    phase.status = 'approved';
    phase.approvedBy = 'user';
    await host.broadcast({ type: 'approval_approved', missionId: ctx.missionId, timestamp: Date.now(), data: { phaseId: phase.id } });
  } else {
    await agentRuntime.emitMonologue({
      agentRole: 'mission-director',
      phaseId: phase.id,
      thought: `Phase "${phase.name}" is complete and does not require separate approval. I am marking it completed and the mission will continue to the next phase.`,
      text: `Phase "${phase.name}" marked completed (no approval required).`,
      data: { phaseId: phase.id, decision: 'phase_auto_completed' },
    });
    await host.persistence.updatePhase(ctx, phase.id, { status: 'completed' });
    phase.status = 'completed';
  }
  return undefined;
}
