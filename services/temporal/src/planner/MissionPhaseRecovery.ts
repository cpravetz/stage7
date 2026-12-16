import {
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
  Plan,
  Phase,
  Task,
  sanitizeAgentMessage,
} from '@stage7/shared';
import { logger } from '@stage7/shared';
import {
  applyPhaseReview,
  MissionAgentRuntime,
} from '../agent/MissionAgentRuntime';
import { applyRuntimeTaskRequirements } from '../agent/TaskRequirements';
import { missingExpectedArtifacts } from '../agent/TaskResultParser';
import {
  CompletedTaskSummary,
  MAX_PHASE_RECOVERY_ROUNDS_SAFETY,
  MAX_NO_PROGRESS_RECOVERY_ATTEMPTS,
  hasEvidenceRecoveryProgress,
  phaseRequirementEvidenceGaps,
  recoveryEvidenceState,
  recoveryProgressSignature,
} from '../types/workflow';
import {
  isFatalServiceError,
  MissionPersistence,
} from './MissionPersistence';
import type { MissionRunState } from './MissionPersistence';
import type { MissionContext } from './MissionOrchestrator';
import {
  findUncertainAction,
  missionPromptWithMessages,
  MissionExecutor,
} from './MissionExecutor';

const DELIVERABLE_FILE_FOR_KIND: Record<string, string> = {
  html_file: 'index.html',
  html: 'index.html',
  css_file: 'styles.css',
  css: 'styles.css',
  javascript_file: 'script.js',
  js_file: 'script.js',
  javascript: 'script.js',
};

/** Concrete file an artifact id maps to, so recovery instructions name a real file. */
function describeDeliverableFile(name: string): string {
  const trimmed = name.trim();
  const alias = DELIVERABLE_FILE_FOR_KIND[trimmed.toLocaleLowerCase()];
  if (alias) return alias;
  return /^[^\s/]+\.[a-z0-9]{1,8}$/i.test(trimmed)
    ? trimmed
    : `${trimmed.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.md`;
}

/** Distinct artifact names quoted in completion gaps, in the order they are reported. */
function artifactNamesFromGaps(gaps: string[]): string[] {
  return [...new Set(gaps.flatMap((gap) => {
    const matches = gap.match(/"([^"]+\.(?:json|md|txt|csv|ya?ml|html|css|js|ts|tsx|jsx|sql|py|sh))"|"([a-z0-9_-]+_file)"/gi) || [];
    return matches
      .map((match) => match.replace(/"/g, ''))
      .filter((name) => name.toLocaleLowerCase() !== 'system-action-receipts.json');
  }))];
}

/**
 * Recovery for one deliverable escalates its method instead of repeating the same request:
 * attempt 1 returns the section, attempt 2 writes the actual file, attempt 3 produces only
 * the still-missing piece. Instructions for different artifacts are never identical.
 */
function artifactRecoveryInstruction(name: string, attempt: number, stillMissing: boolean): string {
  const file = describeDeliverableFile(name);
  const step = (Math.max(attempt, 1) - 1) % 3;
  if (step === 1) {
    return `"${name}" — write the complete ${file} file with the file tool ({ "tool": "file_ops", "args": { "operation": "write", "path": "${file}", "content": "<complete file content>" } }) and then confirm the file name and its contents in one line.`;
  }
  if (step === 2) {
    return `"${name}" — in this attempt produce only this deliverable, returning its complete content under the heading exactly ## ${name}.`;
  }
  return `"${name}" (${stillMissing ? 'still missing — produce only this one' : file}) — return its complete content under the heading exactly ## ${name}.`;
}

/** Structured, per-round phase-recovery context rendered into one prompt fragment. */
interface PhaseRecoveryContext {
  gaps: string[];
  attemptNumber: number;
  pendingArtifacts: string[];
  artifactAttempts: Map<string, number>;
  madeProgress: boolean;
}

/**
 * The single renderer for phase-recovery context. It replaces the previous free-text blob
 * (noProgressGuidance + incrementalGuidance) and additionally lists the approaches that have
 * already failed for each still-missing deliverable, while keeping artifactRecoveryInstruction
 * and its escalation semantics.
 */
function renderRecoveryContext(context: PhaseRecoveryContext): string {
  const parts: string[] = [];
  const gaps = context.gaps.length > 0 ? context.gaps.slice(0, 5).join('; ') : 'unspecified gaps';
  parts.push(`Recovery attempt ${context.attemptNumber} for the remaining gaps: ${gaps}.`);
  if (!context.madeProgress) {
    parts.push('Previous attempts made no observable progress on the same gaps; use a different authorized approach and do not repeat the same recovery steps. If a required value or authorization is missing, ask the user for it and wait.');
  }
  if (context.pendingArtifacts.length > 0) {
    const instructions = context.pendingArtifacts.map((name) => {
      const attempt = Math.max(context.artifactAttempts.get(name) || 1, 1);
      return artifactRecoveryInstruction(name, attempt, attempt > 1);
    });
    parts.push(`Deliverables still missing (use the method given for each): ${instructions.join(' ')}`);
    const failed = context.pendingArtifacts.filter((name) => (context.artifactAttempts.get(name) || 0) > 1);
    if (failed.length > 0) {
      parts.push(`Approaches already tried and failed for: ${failed.join(', ')}; use an authorized alternative rather than repeating them.`);
    }
  }
  return parts.join(' ');
}

/**
 * A terminal Brain model-selection failure. `EXHAUSTED` means every eligible model was tried and
 * failed; `RETRY` means the Agent Runtime already exhausted its in-task routing retries. Both must
 * propagate as a mission-cancelling signal rather than being retried here, because there are no
 * further models to route to.
 */
function isBrainExhaustionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(BRAIN_MODEL_SELECTION_EXHAUSTED)
    || message.includes(BRAIN_MODEL_SELECTION_RETRY);
}

// Replaced fixed cutoffs with progress-aware limits + hard safety ceilings (Task 3).
const MAX_PHASE_RECOVERY_ROUNDS = MAX_PHASE_RECOVERY_ROUNDS_SAFETY;

export interface MissionPhaseRecoveryDeps {
  agentRuntime: MissionAgentRuntime;
  persistence: MissionPersistence;
  executor: MissionExecutor;
  ctx: MissionContext;
  state: MissionRunState;
  /** Mutable plan reference, reassigned by recovery methods. */
  plan: Plan;
  /** Setter invoked whenever the current plan changes. */
  currentPlan: (plan: Plan) => void;
  /** Completed task summaries array reference. */
  completedTaskSummaries: CompletedTaskSummary[];
  broadcast: MissionContext['broadcast'];
  controlCheckpoint: MissionContext['controlCheckpoint'];
  heartbeat: MissionContext['heartbeat'];
}

export class MissionPhaseRecovery {
  private readonly agentRuntime: MissionAgentRuntime;
  private readonly persistence: MissionPersistence;
  private readonly executor: MissionExecutor;
  private readonly ctx: MissionContext;
  private readonly state: MissionRunState;
  private plan: Plan;
  private readonly setCurrentPlan: (plan: Plan) => void;
  private readonly completedTaskSummaries: CompletedTaskSummary[];
  private readonly broadcast: MissionContext['broadcast'];
  private readonly controlCheckpoint: MissionContext['controlCheckpoint'];
  private readonly heartbeat: MissionContext['heartbeat'];

  constructor(deps: MissionPhaseRecoveryDeps) {
    this.agentRuntime = deps.agentRuntime;
    this.persistence = deps.persistence;
    this.executor = deps.executor;
    this.ctx = deps.ctx;
    this.state = deps.state;
    this.plan = deps.plan;
    this.setCurrentPlan = deps.currentPlan;
    this.completedTaskSummaries = deps.completedTaskSummaries;
    this.broadcast = deps.broadcast;
    this.controlCheckpoint = deps.controlCheckpoint;
    this.heartbeat = deps.heartbeat;
  }

  /**
   * Runs the phase-review recovery loop (the former inline review block):
   * reviews the phase goal with the Phase Reviewer, adopts proposed amendment
   * tasks or creates per-gap recovery tasks, and escalates still-missing
   * deliverables across bounded rounds. Returns whether the review was
   * satisfied; the phase is marked incomplete otherwise.
   */
  async recoverPhase(
    ctx: MissionContext,
    state: MissionRunState,
    phaseRun: { phase: Phase },
    phaseOutput: any,
    completedInPhase: Set<string>,
    taskRerunGuidance: Map<string, string>,
  ): Promise<boolean> {
    const agentRuntime = this.agentRuntime;
    let phase = phaseRun.phase;
    let plan = state.plan!;
    const applied0 = applyPhaseReview(plan, phase.id, { satisfied: false, gaps: [] });
    const amendment0 = applied0.amendment;
    if (amendment0) { amendment0.systemPrompt = ''; }
    const existingAmendmentCount = phase.tasks.filter((task) =>
      task.id.startsWith(`${phase.id}-amendment-`),
    ).length;
    let lastReviewSignature: string | undefined;
    let noProgressCount = 0;
    /** Artifacts still missing after the previous amendment round (incremental retries). */
    let amendedPendingArtifacts: string[] = [];
    const amendedArtifactAttempts = new Map<string, number>();
    for (
      let reviewIndex = existingAmendmentCount + 1;
      reviewIndex <= existingAmendmentCount + MAX_PHASE_RECOVERY_ROUNDS;
      reviewIndex++
    ) {
      try {
        // Inner retry-with-backoff for the phase review itself. A transient review failure
        // is retried at the SAME reviewIndex (it must not consume a recovery round); only a
        // terminal Brain model-selection failure or a fatal service error escapes. There is
        // no attempt cap — retries continue until the review succeeds or the Brain is
        // exhausted.
        let review;
        for (;;) {
          try {
            review = await agentRuntime.reviewPhase(
              missionPromptWithMessages(ctx),
              plan,
              phase,
              [...state.completedTaskSummaries.values()],
              reviewIndex,
            );
            break;
          } catch (reviewErr) {
            if (isBrainExhaustionError(reviewErr) || isFatalServiceError(reviewErr)) throw reviewErr;
            logger.error({ missionId: ctx.missionId, phaseId: phase.id, reviewIndex, err: reviewErr instanceof Error ? reviewErr.message : String(reviewErr) }, 'Phase review failed; retrying at the same review index');
            await new Promise((resolve) => setTimeout(
              resolve,
              Math.min(60_000, 1_000 * 2 ** Math.min(reviewIndex - 1, 6)),
            ));
            await ctx.controlCheckpoint?.();
          }
        }
        if (review.satisfied) {
          const evidenceGaps = phaseRequirementEvidenceGaps(plan, phase.id, phaseOutput);
          if (evidenceGaps.length > 0) {
            logger.warn({ missionId: ctx.missionId, phaseId: phase.id, gaps: evidenceGaps }, 'Phase review contradicted required execution evidence');
            review = { satisfied: false, gaps: evidenceGaps };
          }
        }
        // The Mission Director owns how phase-review results are applied.
        // Emit decision BEFORE applying mutations.
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          phaseId: phase.id,
          thought: `Phase review ${reviewIndex} for "${phase.name}" returned ${review.satisfied ? 'satisfied' : 'not satisfied'}. The Phase Reviewer identified ${review.gaps.length} gap(s): ${review.gaps.slice(0, 5).join('; ')}. I will apply this review to the plan${review.followUpTask ? ` and adopt the proposed follow-up task "${review.followUpTask.title}"` : ''}.`,
          text: `Phase review ${reviewIndex}: ${review.satisfied ? 'satisfied' : `${review.gaps.length} gap(s) found`}.`,
          data: { reviewIndex, satisfied: review.satisfied, gaps: review.gaps, followUpTaskTitle: review.followUpTask?.title },
        });
        const applied = applyPhaseReview(plan, phase.id, review);
        const amendment = applied.amendment;
        plan = applied.plan;
          state.plan = plan;
          this.plan = plan;
          this.setCurrentPlan(plan);
          phase = applied.phase;
          phaseRun.phase = phase;
        if (applied.satisfied) {
          return true;
        }
        const reviewSignature = recoveryProgressSignature({
          gaps: applied.gaps,
          completedTaskIds: phase.tasks.filter((t) => t.status === 'completed').map((t) => t.id),
          completedTaskStatuses: phase.tasks.map((t) => `${t.id}:${t.status}`),
          ...recoveryEvidenceState(phaseOutput.tasks, phase.tasks.filter((t) => !t.id.includes('-amendment-'))
            .flatMap((t) => t.expectedArtifacts || [])),
          outputs: [...state.completedTaskSummaries.values()].map((s) => s.output),
        });
        const madeProgress = hasEvidenceRecoveryProgress(lastReviewSignature, reviewSignature);
        lastReviewSignature = reviewSignature;
        noProgressCount = madeProgress ? 0 : noProgressCount + 1;
        if (!madeProgress && noProgressCount >= MAX_NO_PROGRESS_RECOVERY_ATTEMPTS) {
          logger.error(
            { missionId: ctx.missionId, phaseId: phase.id, gaps: applied.gaps, noProgressCount },
            'Mission phase review made no observable progress after approach changes; pausing for review (safety ceiling)',
          );
          return false;
        }
        // Incremental phase recovery: register newly surfaced deliverables and advance each
        // still-missing deliverable's escalation attempt, then render ONE structured recovery
        // context (replaces the previous free-text noProgressGuidance + incrementalGuidance).
        const amendedGapArtifacts = artifactNamesFromGaps(applied.gaps || [])
          .filter((name) => !amendedPendingArtifacts.includes(name));
        amendedPendingArtifacts = [...new Set([...amendedPendingArtifacts, ...amendedGapArtifacts])];
        amendedPendingArtifacts.forEach((name) => {
          amendedArtifactAttempts.set(name, (amendedArtifactAttempts.get(name) || 0) + 1);
        });
        const recoveryContext = renderRecoveryContext({
          gaps: applied.gaps || [],
          attemptNumber: reviewIndex,
          pendingArtifacts: amendedPendingArtifacts,
          artifactAttempts: amendedArtifactAttempts,
          madeProgress,
        });
        if (amendment && recoveryContext) {
          // Director decision: amend the reviewer's system prompt with escalating recovery guidance
          await agentRuntime.emitMonologue({
            agentRole: 'mission-director',
            phaseId: phase.id,
            thought: `I am updating the recovery task's system prompt with structured guidance for the deliverables still missing after review ${reviewIndex}${madeProgress ? '' : ' (no observable progress last round)'}.`,
            text: `Adding escalating recovery guidance to recovery task.`,
            data: { reviewIndex, gaps: applied.gaps, reason: 'recovery_context_updated', pendingArtifacts: amendedPendingArtifacts },
          });
          amendment.systemPrompt = `${amendment.systemPrompt}\n${recoveryContext}`;
          plan = { ...plan, phases: plan.phases.map((p) => p.id === phase.id ? { ...phase, tasks: [...phase.tasks] } : p) };
            state.plan = plan;
            this.plan = plan;
            this.setCurrentPlan(plan);
        }
        if (!amendment) {
          // The Mission Director creates one recovery task PER gap when the Phase Reviewer did
          // not propose an actionable follow-up. Each task is independent (its own description,
          // system prompt, and expected artifacts) so one blocker cannot stall the others.
          logger.error({ missionId: ctx.missionId, phaseId: phase.id, gaps: applied.gaps }, 'Mission phase remains incomplete and reviewer provided no actionable follow-up task');
          const gapsToRecover = (applied.gaps || []).length > 0 ? applied.gaps : ['unspecified gaps'];
          for (const [gapOffset, gap] of gapsToRecover.entries()) {
            const gapArtifacts = artifactNamesFromGaps([gap]);
            const amendmentIndex = phase.tasks.filter((t: any) => t.id.startsWith(`${phase.id}-amendment-`)).length + 1;
            const gapRecoveryContext = renderRecoveryContext({
              gaps: [gap],
              attemptNumber: reviewIndex,
              pendingArtifacts: gapArtifacts,
              artifactAttempts: amendedArtifactAttempts,
              madeProgress,
            });
            await agentRuntime.emitMonologue({
              agentRole: 'mission-director',
              phaseId: phase.id,
              thought: `The Phase Reviewer reported ${applied.gaps.length} gap(s) for phase "${phase.name}" but did not propose an actionable follow-up task. I am creating recovery task ${gapOffset + 1} of ${gapsToRecover.length} to address the gap: ${gap}.`,
              text: `Creating recovery task for unresolved phase gap ${gapOffset + 1}/${gapsToRecover.length}.`,
              data: { reviewIndex, gap, reason: 'reviewer_no_followup' },
            });
            const amendmentTask: Task = {
              id: `${phase.id}-amendment-${amendmentIndex}`,
              title: 'Address the remaining phase requirement',
              description: `Address remaining gap: ${gap}`,
              agentRole: 'mission-executor',
              systemPrompt: `Mission goal: ${ctx.prompt}\nPhase goal: ${phase.name} — ${phase.goal}\nResolve the following gap using the available context and recorded task outputs: ${gap}. Focus only on accomplishing the requested mission outcome or reporting a concrete blocker. Do not invent unrelated work, and do not create or request design documents, plans, or substitute artifacts unless the mission goal explicitly requires them as deliverables.\n${gapRecoveryContext}`,
              dependsOnTaskIds: phase.tasks.map((t: any) => t.id),
              expectedArtifacts: gapArtifacts,
              requiredActions: [],
              status: 'pending',
              artifacts: [],
            } as Task;
            applyRuntimeTaskRequirements(amendmentTask, ctx.prompt);
            await this.scheduleRecoveryTask(ctx, state, phaseRun, phaseOutput, completedInPhase, taskRerunGuidance, amendmentTask, [gap], reviewIndex);
            if (state.uncertainActionIssue) return false;
          }
          if (state.uncertainActionIssue) return false;
          continue;
        }
        const stillMissing = new Set(missingExpectedArtifacts(
          phase.tasks.flatMap((t) => t.status === 'completed' ? (t.artifacts || []) : []),
          amendedPendingArtifacts,
        ));
        amendedPendingArtifacts = amendedPendingArtifacts.filter((name) => stillMissing.has(name));
        if (stillMissing.size === 0) amendedArtifactAttempts.clear();
        // Director decision: adopt the reviewer's proposed amendment and schedule it.
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          phaseId: phase.id,
          thought: `The Phase Reviewer proposed an actionable follow-up task "${amendment.title}" for review ${reviewIndex}. I am adopting this amendment and scheduling it to address the identified gaps: ${applied.gaps.slice(0, 5).join('; ')}.`,
          text: `Adopting reviewer's follow-up task "${amendment.title}".`,
          data: { reviewIndex, amendmentId: amendment.id, amendmentTitle: amendment.title, gaps: applied.gaps, reason: 'reviewer_followup_adopted' },
        });
        await this.scheduleRecoveryTask(ctx, state, phaseRun, phaseOutput, completedInPhase, taskRerunGuidance, amendment, applied.gaps || [], reviewIndex);
        if (state.uncertainActionIssue) return false;
      } catch (err) {
        if (isBrainExhaustionError(err) || isFatalServiceError(err)) throw err;
        logger.error({ missionId: ctx.missionId, phaseId: phase.id, err: err instanceof Error ? err.message : String(err) }, 'Phase review failed');
        await new Promise((resolve) => setTimeout(
          resolve,
          Math.min(60_000, 1_000 * 2 ** Math.min(reviewIndex - 1, 6)),
        ));
        await ctx.controlCheckpoint?.();
      }
    }
    return false;
  }

  /**
   * Schedules a recovery/amendment task for the current phase (the former
   * scheduleRecoveryTask closure): adds it to the phase, persists plan and
   * checkpoint, emits the Mission Director monologue, broadcasts
   * 'phase_plan_amended', runs pending tasks, and records an
   * uncertain-action issue.
   */
  async scheduleRecoveryTask(
    ctx: MissionContext,
    state: MissionRunState,
    phaseRun: { phase: Phase },
    phaseOutput: any,
    completedInPhase: Set<string>,
    taskRerunGuidance: Map<string, string>,
    task: Task,
    gaps: string[],
    recoveryReviewIndex: number,
  ): Promise<void> {
    const agentRuntime = this.agentRuntime;
    const plan = state.plan!;
    const phase = phaseRun.phase;
    if (!phase.tasks.some((existing: Task) => existing.id === task.id)) {
      phase.tasks.push(task);
    }
    plan.phases = plan.phases.map((p: any) => (p.id === phase.id ? phase : p));
    this.plan = plan;
    this.setCurrentPlan(plan);
    this.persistence.checkpoint(ctx, state);
    try {
      await this.persistence.persistPlan(ctx, plan);
    } catch (err) {
      if (isFatalServiceError(err)) throw err;
      logger.error({ missionId: ctx.missionId, err: err instanceof Error ? err.message : String(err) }, 'Failed to persist amended plan');
    }
    await agentRuntime.emitMonologue({
      agentRole: 'mission-director',
      phaseId: phase.id,
      thought: `I am scheduling a recovery task "${task.title}" to address the remaining gaps for phase "${phase.name}": ${gaps.slice(0, 5).join('; ')}.`,
      text: `Scheduling recovery task "${task.title}".`,
      data: { reviewIndex: recoveryReviewIndex, taskId: task.id, gaps, reason: 'schedule_recovery_task' },
    });
    await this.broadcast({
      type: 'phase_plan_amended',
      missionId: ctx.missionId,
      timestamp: Date.now(),
      data: {
        phaseId: phase.id,
        reviewIndex: recoveryReviewIndex,
        gaps: gaps.map((gap) => sanitizeAgentMessage(gap, '').text).filter(Boolean),
        task,
        plan,
        agentId: agentRuntime.getAgentIdForRole('mission-director'),
        agentName: 'Mission Director',
        agentRole: 'mission-director',
      },
    });
    await this.executor.runPendingTasks(ctx, state, phaseRun.phase, phaseOutput, completedInPhase, taskRerunGuidance);
    await this.controlCheckpoint?.();
    state.uncertainActionIssue = findUncertainAction(phaseOutput);
  }
}
