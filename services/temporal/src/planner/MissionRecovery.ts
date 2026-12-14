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
} from '../agent/MissionAgentRuntime';
import { applyRuntimeTaskRequirements } from '../agent/TaskRequirements';
import { missingExpectedArtifacts } from '../agent/TaskResultParser';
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
} from '../types/workflow';
import {
  FAILURE_CODES,
  MissionPersistence,
  extractFailureCode,
  isFatalServiceError,
} from './MissionPersistence';
import type { MissionRunState } from './MissionPersistence';
import type { MissionContext } from './MissionOrchestrator';
import {
  MissionExecutor,
  MissionUserInterruptionError,
  agentIdentityForRole,
  missionPromptWithMessages,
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

/**
 * A terminal Brain model-selection failure. `EXHAUSTED` means every eligible model was tried and
 * failed; `RETRY` means the Agent Runtime already exhausted its in-task routing retries. Both must
 * propagate as a mission-cancelling signal rather than being retried here, because there are no
 * further models to route to.
 */
export function isBrainExhaustionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(BRAIN_MODEL_SELECTION_EXHAUSTED)
    || message.includes(BRAIN_MODEL_SELECTION_RETRY);
}

/**
 * A missing input means the source task did not actually succeed. Before a
 * separate recovery task is created, the source task is retried with a
 * different prompt this many times.
 */
const MAX_SOURCE_TASK_RERUNS = 2;

export interface MissionRecoveryDeps {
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

export class MissionRecovery {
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

  constructor(deps: MissionRecoveryDeps) {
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
   * Mission-level recovery (the former inline completion loop): verifies
   * mission completion with the Mission Evaluator, reruns source tasks that
   * did not actually produce their results, and schedules mission-recovery
   * tasks for unmet requirements. Returns the terminal outcome for the driver.
   */
  async recoverMission(
    ctx: MissionContext,
    state: MissionRunState,
  ): Promise<{
    verified: boolean;
    gaps: string[];
    reason: string;
    verificationFailed: boolean;
    lastRecoveryIssue: string;
  }> {
    const agentRuntime = this.agentRuntime;
    const plan = state.plan!;
    let lastCompletionSignature: string | undefined;
    let completionNoProgress = 0;
    let completionVerified = false;
    let completionGaps: string[] = [];
    let reviewReason = '';
    let lastRecoveryIssue = '';
    let recoveryIndex = 0;
    /** Artifacts still missing after the previous recovery round (drives incremental retries). */
    let pendingArtifactNames: string[] = [];
    /** Per-artifact attempt counter, so each round retries that artifact differently. */
    const artifactAttempts = new Map<string, number>();
    let completionVerificationRetries = 0;
    let completionVerificationFailed = false;
    const sourceTaskRerunCounts = new Map<string, number>();
    while (true) {
      if (state.uncertainActionIssue) {
        completionGaps = [state.uncertainActionIssue];
        reviewReason = 'An action outcome is uncertain and must be reconciled before retrying.';
        lastRecoveryIssue = state.uncertainActionIssue;
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }
      recoveryIndex += 1;
      const completionReview = await this.evaluateMissionCompletion(ctx, plan, state.outputs);
      if (completionReview.satisfied) {
        completionVerified = true;
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }

      // A verification failure means the reviewer could not produce a valid
      // verdict (e.g. malformed output after its own retries) — not that the
      // mission is incomplete. This is recoverable: retry the review with a
      // fresh routing session instead of spawning a futile recovery task or
      // aborting the mission.
      if (completionReview.verificationFailed) {
        completionVerificationFailed = true;
        if (completionVerificationRetries < MAX_COMPLETION_VERIFICATION_RETRIES) {
          completionVerificationRetries += 1;
          logger.warn(
            { missionId: ctx.missionId, attempt: completionVerificationRetries, gaps: completionReview.gaps },
            'Mission completion review could not produce a valid verdict; retrying the review',
          );
          await new Promise((resolve) => setTimeout(resolve, 1_000 * completionVerificationRetries));
          continue;
        }
        completionGaps = completionReview.gaps.length
          ? completionReview.gaps
          : ['Mission completion could not be automatically verified.'];
        reviewReason = 'Mission completion could not be automatically verified after repeated review attempts; it needs review rather than being marked incomplete.';
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          thought: `Mission completion could not be automatically verified after ${MAX_COMPLETION_VERIFICATION_RETRIES + 1} review attempts: ${completionGaps.join('; ')}. The mission needs review rather than being marked incomplete.`,
          text: 'Mission needs review: completion could not be automatically verified.',
          data: { decision: 'mission_needs_review', gaps: completionGaps, reason: 'completion_verification_failed' },
        });
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }

      const gaps = completionReview.gaps.length
        ? completionReview.gaps
        : ['Mission completion has not been verified from the recorded task evidence.'];
      completionGaps = gaps;

      // A missing input or incomplete source task means the earlier task did
      // not actually succeed. Data/state problems are not mission failures:
      // retry the source task itself with a different prompt before creating a
      // separate recovery task that lacks the missing input.
      const missingInputSource = plan.phases
        .flatMap((candidatePhase) => candidatePhase.tasks.map((candidateTask) => ({
          phase: candidatePhase,
          task: candidateTask,
        })))
        .find(({ task }) =>
          !/-amendment-\d+|-mission-recovery-\d+/i.test(task.id)
          && ((sourceTaskRerunCounts.get(task.id) ?? 0) < MAX_SOURCE_TASK_RERUNS)
          && gaps.some((gap) => gap.includes(task.id) || gap.includes(task.title))
          && (task.status !== 'completed'
            || gapIsDataOrStateIssue(gaps.find((gap) => gap.includes(task.id) || gap.includes(task.title)) || '')
            || gaps.some((gap) => /is missing expected artifact/i.test(gap)
              && (gap.includes(task.id) || gap.includes(task.title)))));
      if (missingInputSource) {
        const { phase: sourcePhase, task: sourceTask } = missingInputSource;
        const attempt = (sourceTaskRerunCounts.get(sourceTask.id) || 0) + 1;
        sourceTaskRerunCounts.set(sourceTask.id, attempt);
        const previousReason = sanitizeAgentMessage(sourceTask.output || '', '').text.trim();
        const sourceKey = JSON.stringify([sourcePhase.id, sourceTask.id]);
        state.completedTasks.delete(sourceKey);
        state.completedTaskSummaries.delete(sourceTask.id);
        state.completedPhases.delete(sourcePhase.id);
        sourceTask.status = 'pending';
        sourceTask.completedAt = undefined;
        sourcePhase.status = 'in_progress';
        let sourceOutput = (state.outputs.phases as MissionPhaseOutput[])
          .find((candidate) => candidate.phaseId === sourcePhase.id);
        if (!sourceOutput) {
          sourceOutput = { phaseId: sourcePhase.id, name: sourcePhase.name, status: 'incomplete', tasks: [] };
          (state.outputs.phases as MissionPhaseOutput[]).push(sourceOutput);
        }
        sourceOutput.status = 'incomplete';
        sourceOutput.tasks = sourceOutput.tasks.filter((entry) => entry.taskId !== sourceTask.id);
        await this.persistence.updateTask(ctx, sourcePhase.id, sourceTask.id, { status: 'pending' });
        await this.persistence.updatePhase(ctx, sourcePhase.id, { status: 'in_progress' });
        const sourceGuidance = [
          `This task is being retried because its earlier result did not satisfy the mission requirement and a dependent step needs its output.`,
          previousReason ? `The previous attempt reported: ${previousReason.slice(0, 500)}.` : 'The previous attempt produced no usable result.',
          'Use a different approach: produce the required result or deliverable with real content, or work around the obstacle.',
          'Do not return internal data (tool manifests, plans, or receipts) as the task result; report the outcome in plain language.',
          'Do not repeat side-effect actions whose outcome is already recorded or uncertain.',
        ].filter(Boolean).join(' ');
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          phaseId: sourcePhase.id,
          taskId: sourceTask.id,
          thought: `The mission cannot be verified because task "${sourceTask.title}" did not actually produce its result (attempt ${attempt}/${MAX_SOURCE_TASK_RERUNS}). A missing input means the earlier task was not successful, so I am retrying that source task with a different prompt rather than failing the mission.`,
          text: `Retrying source task "${sourceTask.title}" to produce the missing result.`,
          data: { rerunTaskId: sourceTask.id, attempt, reason: 'missing_input_retry_source_task', gaps },
        });
        try {
          const rerunResult = await agentRuntime.executeTask(
            state.sharedMissionAgentId,
            sourceTask,
            sourcePhase,
            plan,
            false,
            ctx.executionPolicy || MISSION_TASK_EXECUTION_POLICY,
            [...state.completedTaskSummaries.values()],
            sourceGuidance,
            undefined,
            ctx.prompt,
            ctx.userMessages,
          );
          if (rerunResult.interruption) {
            const interruption = rerunResult.interruption;
            state.pendingInteraction = {
              kind: interruption.kind,
              phaseId: sourcePhase.id,
              taskId: sourceTask.id,
              taskTitle: sourceTask.title,
              agentRole: sourceTask.agentRole,
              ...(interruption.question ? { question: interruption.question } : {}),
              ...(interruption.credentialRequest ? { credentialRequest: interruption.credentialRequest } : {}),
              ...(interruption.requestId ? { requestId: interruption.requestId } : {}),
              ...(interruption.permission ? { permission: interruption.permission } : {}),
              actionReceipts: rerunResult.actionReceipts || [],
              resumeCount: 0,
            };
            sourceTask.status = 'pending';
            sourceTask.output = interruption.question || interruption.permission?.explanation || 'Mission is waiting for your response.';
            await this.persistence.updateTask(ctx, sourcePhase.id, sourceTask.id, {
              status: 'pending',
              output: sourceTask.output,
            });
            sourceOutput.tasks.push({
              taskId: sourceTask.id,
              status: 'pending',
              artifacts: rerunResult.artifacts,
              output: sourceTask.output,
            });
            await this.persistence.persistMissionStateOnInterruption(ctx, plan, state.outputs, state.pendingInteraction, sourceTask.startedAt || Date.now());
            await this.broadcast({
              type: interruption.kind === 'user_input' ? 'question_asked' : 'permission_required',
              missionId: ctx.missionId,
              timestamp: Date.now(),
              data: {
                phaseId: sourcePhase.id,
                taskId: sourceTask.id,
                taskTitle: sourceTask.title,
                agentRole: sourceTask.agentRole,
                ...(interruption.question ? { question: interruption.question } : {}),
                ...(interruption.requestId ? { requestId: interruption.requestId } : {}),
                ...(interruption.credentialRequest ? { credentialRequest: interruption.credentialRequest } : {}),
                ...(interruption.permission ? { permission: interruption.permission } : {}),
              },
            });
            throw new MissionUserInterruptionError({
              plan,
              outputs: {
                ...state.outputs,
                status: interruption.kind === 'user_input' ? 'awaiting_user_input' : 'awaiting_permission',
                pendingInteraction: state.pendingInteraction,
              },
              compensations: state.compensations,
            });
          }
          const rerunStatus = rerunResult.incompleteReason ? 'incomplete' : 'completed';
          const completedAt = Date.now();
          sourceTask.status = rerunStatus;
          sourceTask.completedAt = completedAt;
          sourceTask.output = rerunResult.output;
          sourceTask.artifacts = rerunResult.artifacts;
          await this.persistence.updateTask(ctx, sourcePhase.id, sourceTask.id, {
            status: rerunStatus,
            completedAt,
            output: rerunResult.output,
            artifacts: rerunResult.artifacts,
          });
          sourceOutput.tasks.push({
            taskId: sourceTask.id,
            status: rerunStatus,
            artifacts: rerunResult.artifacts,
            output: rerunResult.output,
          });
          if (rerunStatus === 'completed') {
            state.completedTasks.set(sourceKey, { phaseId: sourcePhase.id, taskId: sourceTask.id });
            sourcePhase.status = 'completed';
            sourceOutput.status = 'completed';
            state.completedPhases.add(sourcePhase.id);
          }
          state.completedTaskSummaries.set(
            sourceTask.id,
            createCompletedTaskSummary(
              sourceTask.id,
              rerunResult.output,
              rerunResult.artifacts,
              sourceTask.requiredActions,
              sourceTask.requiresExternalAction,
            ),
          );
          await this.broadcast({
            type: rerunStatus === 'completed' ? 'task_completed' : 'task_incomplete',
            missionId: ctx.missionId,
            timestamp: completedAt,
            data: {
              phaseId: sourcePhase.id,
              taskId: sourceTask.id,
              taskTitle: sourceTask.title,
              ...agentIdentityForRole(agentRuntime, sourceTask.agentRole),
              artifacts: rerunResult.artifacts,
              output: sanitizeAgentMessage(rerunResult.output, '').text.slice(0, 4_000),
              ...(rerunResult.incompleteReason
                ? { error: sanitizeAgentMessage(rerunResult.incompleteReason, 'The Agent did not produce a readable result.').text }
                : {}),
              tokensUsed: rerunResult.tokensUsed,
            },
          });
          lastRecoveryIssue = rerunResult.incompleteReason || '';
        } catch (rerunError) {
          if (rerunError instanceof MissionUserInterruptionError) throw rerunError;
          if (isFatalServiceError(rerunError)) throw rerunError;
          lastRecoveryIssue = rerunError instanceof Error ? rerunError.message : String(rerunError);
        }
        this.persistence.checkpoint(ctx, state);
        await this.controlCheckpoint?.();
        continue;
      }

      if (recoveryIndex > MAX_MISSION_RECOVERY_ROUNDS_SAFETY) {
        reviewReason = 'Automatic recovery reached its safety limit.';
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          thought: `Mission completion recovery reached its safety limit with unresolved gaps: ${gaps.join('; ')}. The mission needs review.`,
          text: 'Mission needs review: recovery reached its safety limit.',
          data: { decision: 'mission_needs_review', gaps, reason: 'recovery_safety_ceiling' },
        });
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }
      const allEvidenceTasks = (state.outputs.phases as MissionPhaseOutput[]).flatMap((output) => output.tasks);
      const completionSignature = recoveryProgressSignature({
        gaps,
        completedTaskIds: allEvidenceTasks.filter((t) => t.status === 'completed').map((t) => t.taskId),
        completedTaskStatuses: allEvidenceTasks.map((t) => `${t.taskId}:${t.status}`),
        ...recoveryEvidenceState(allEvidenceTasks, plan.phases.flatMap((phase) =>
          phase.tasks.filter((task) => !/-amendment-\d+|-mission-recovery-\d+/i.test(task.id))
            .flatMap((task) => task.expectedArtifacts || []))),
        outputs: allEvidenceTasks.map((t) => t.output || ''),
      });
      const madeProgress = hasEvidenceRecoveryProgress(lastCompletionSignature, completionSignature);
      lastCompletionSignature = completionSignature;
      completionNoProgress = madeProgress ? 0 : completionNoProgress + 1;
      const recoveryPhase = plan.phases.find((phase) =>
        gaps.some((gap) =>
          gap.includes(phase.id)
          || gap.includes(phase.name)
          || phase.tasks.some((task) => gap.includes(task.id)),
        ),
      ) || plan.phases.at(-1);
      if (!recoveryPhase) {
        reviewReason = 'No phase is available to address the remaining issues.';
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          thought: `No phase is available to address the unmet requirements (${gaps.join('; ')}). The mission needs review.`,
          text: 'Mission needs review: no recovery phase is available.',
          data: { decision: 'mission_needs_review', gaps, reason: 'no_recovery_phase' },
        });
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }
      let phaseOutput = (state.outputs.phases as MissionPhaseOutput[])
        .find((candidate) => candidate.phaseId === recoveryPhase.id);
      if (!phaseOutput) {
        phaseOutput = { phaseId: recoveryPhase.id, name: recoveryPhase.name, status: 'completed', tasks: [] };
        (state.outputs.phases as MissionPhaseOutput[]).push(phaseOutput);
      }
      // Task 7 linkage: identify original unmet requirements (planned tasks referenced by gaps)
      // so recovery work/evidence is credited against the original requirement.
      const targetTaskIds = [...new Set(
        recoveryPhase.tasks
          .filter((task) => !task.id.includes('-mission-recovery-') && gaps.some((gap) => gap.includes(task.id) || gap.includes(task.title)))
          .map((task) => task.id),
      )];

      if (completionNoProgress >= MAX_NO_PROGRESS_RECOVERY_ATTEMPTS) {
        reviewReason = 'Automatic recovery could not resolve the issues after several approaches.';
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          thought: `Mission completion recovery has not resolved the gaps after ${MAX_NO_PROGRESS_RECOVERY_ATTEMPTS} attempts: ${gaps.join('; ')}. The mission needs review.`,
          text: 'Mission needs review: recovery has not resolved the remaining gaps.',
          data: { decision: 'mission_needs_review', gaps, reason: 'no_progress_ceiling', completionNoProgress },
        });
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }
      const noProgressGuidance = [
        !madeProgress
          ? ' Previous attempts made no observable progress on the same gaps; use a different authorized approach and do not repeat the same recovery steps. If a required value or authorization is missing, ask the user for it and wait.'
          : '',
        lastRecoveryIssue ? ` The previous recovery attempt reported: ${lastRecoveryIssue.slice(0, 1000)}. Address that specific blocker; do not repeat a failed tool call unchanged.` : '',
      ].join('');

      // Incremental recovery: retry only the artifacts still missing, each with the next
      // strategy in its escalation, instead of re-asking for the whole deliverable set.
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
      const taskIds = recoveryTaskDependencies(
        recoveryPhase.tasks,
        state.completedTaskSummaries.values(),
        targetTaskIds,
      );
      const existingTaskIds = new Set(plan.phases.flatMap((phase) => phase.tasks.map((task) => task.id)));
      let taskNumber = recoveryIndex;
      while (existingTaskIds.has(`${recoveryPhase.id}-mission-recovery-${taskNumber}`)) taskNumber++;
      const taskId = `${recoveryPhase.id}-mission-recovery-${taskNumber}`;
      // The Mission Director decides to create a recovery task with visible
      // rationale: the Mission Evaluator reported unmet requirements.
      await agentRuntime.emitMonologue({
        agentRole: 'mission-director',
        phaseId: recoveryPhase.id,
        thought: `The Mission Evaluator reported ${gaps.length} unmet mission completion requirement(s) in phase "${recoveryPhase.name}": ${gaps.slice(0, 5).join('; ')}. I am creating a recovery task (attempt ${recoveryIndex}) to resolve these gaps before the mission can complete.`,
        text: `Creating mission recovery task (attempt ${recoveryIndex}) for ${gaps.length} gap(s).`,
        data: { recoveryIndex, gaps, targetTaskIds, reason: 'completion_gaps' },
      });
      const recoveryTask: Task = {
        id: taskId,
        title: 'Complete the remaining mission requirements',
        description: `Resolve missing deliverables: ${expectedArtifacts.join(', ') || 'required artifacts'}.`,
        agentRole: 'mission-executor',
        systemPrompt: `Resolve the remaining gaps for tasks: ${targetTaskIds.join(', ') || 'none identified'}. Mission goal: "${ctx.prompt}". Phase: "${recoveryPhase.name}". Produce ${expectedArtifacts.join(', ') || 'the required results'}. Use recorded task state.outputs as context. Perform the work yourself; use tools when needed, but do not substitute a plan or ask the user to produce the deliverable.${incrementalGuidance}${noProgressGuidance}`,
        dependsOnTaskIds: taskIds,
        expectedArtifacts,
        requiredActions: [],
        status: 'pending',
        artifacts: [],
      };
      applyRuntimeTaskRequirements(recoveryTask, ctx.prompt);
      recoveryPhase.tasks.push(recoveryTask);
      recoveryPhase.status = 'in_progress';
      state.completedPhases.delete(recoveryPhase.id);
      phaseOutput.status = 'incomplete';
      this.plan = plan;
      this.setCurrentPlan(plan);
      this.persistence.checkpoint(ctx, state);
      await this.persistence.updatePhase(ctx, recoveryPhase.id, { status: 'in_progress' });
      await this.persistence.persistPlan(ctx, plan);
      await this.broadcast({
        type: 'phase_plan_amended',
        missionId: ctx.missionId,
        timestamp: Date.now(),
        data: {
          phaseId: recoveryPhase.id,
          reviewIndex: recoveryIndex,
          gaps: gaps.map((gap) => sanitizeAgentMessage(gap, '').text).filter(Boolean),
          task: recoveryTask,
          plan,
          agentId: agentRuntime.getAgentIdForRole('mission-director'),
          agentName: 'Mission Director',
          agentRole: 'mission-director',
        },
      });

      const startedAt = Date.now();
      await this.persistence.updateTask(ctx, recoveryPhase.id, recoveryTask.id, { status: 'in_progress', startedAt });
      let result: TaskExecutionResult | undefined;
      let failure = '';
      let failureCode: string | undefined;
      let recoveryAttempted = false;
      try {
        const agentId = state.sharedMissionAgentId;
        const args: [
          string,
          Task,
          Phase,
          Plan,
          boolean,
          AgentExecutionPolicy,
          CompletedTaskSummary[],
        ] = [
          agentId,
          recoveryTask,
          recoveryPhase,
          plan,
          false,
          ctx.executionPolicy || MISSION_TASK_EXECUTION_POLICY,
          [...state.completedTaskSummaries.values()],
        ];
        try {
          result = await agentRuntime.executeTask(...args, undefined, undefined, ctx.prompt, ctx.userMessages);
        } catch (error) {
          failureCode = extractFailureCode(error) || undefined;
          if (failureCode === FAILURE_CODES.OUTCOME_UNKNOWN || failureCode === FAILURE_CODES.MODEL_EXHAUSTED
            || failureCode === FAILURE_CODES.CREDENTIAL_REQUIRED) throw error;
          if (isFatalServiceError(error)) throw error;
          const firstError = error instanceof Error ? error.message : String(error);
          // Adapt recovery guidance based on failure classification.
          const retryGuidance = failureCode === FAILURE_CODES.REQUEST_TOO_LARGE
            ? `The previous attempt failed: ${firstError}. Reduce the task scope and context size; do not repeat the full request. Continue from recorded state.outputs, do not repeat successful or uncertain side effects, and use a smaller, more focused approach.`
            : failureCode === FAILURE_CODES.TOOL_MISSING
              ? `The previous attempt failed: ${firstError}. A required tool or capability is missing. Search the live tool catalog, use an authorized alternative, or create a compatible tool. Do not repeat the exact same failing call.`
              : failureCode === FAILURE_CODES.CREDENTIAL_REQUIRED
                ? `The previous attempt failed: ${firstError}. A required secret or authorization is missing. Ask the user for the exact named value or permission and wait; never ask the user to choose, install, or configure tools.`
                : failureCode === FAILURE_CODES.OUTCOME_UNKNOWN
                  ? `The previous attempt failed: ${firstError}. The outcome of a side effect is unknown and must not be repeated. Use recorded receipts to verify what happened, and use another authorized approach if one path is blocked.`
                  : failureCode === FAILURE_CODES.TRANSIENT_SERVICE_ERROR
                    ? `The previous attempt failed: ${firstError}. A transient service error occurred. Retry with a different approach after a brief delay; do not repeat the identical failing call.`
                    : `The previous attempt failed: ${firstError}. Continue from recorded state.outputs, do not repeat successful or uncertain side effects, and use another authorized approach.`;
          result = await agentRuntime.executeTask(
            ...args,
            retryGuidance,
            undefined,
            ctx.prompt,
            ctx.userMessages,
          );
          recoveryAttempted = true;
        };
      } catch (error) {
        failureCode = extractFailureCode(error) || failureCode;
        if (isFatalServiceError(error) && failureCode !== FAILURE_CODES.OUTCOME_UNKNOWN
          && failureCode !== FAILURE_CODES.CREDENTIAL_REQUIRED) throw error;
        failure = error instanceof Error ? error.message : String(error);
      }

      if (result?.interruption) {
        const interruption = result.interruption;
        state.pendingInteraction = {
          kind: interruption.kind,
          phaseId: recoveryPhase.id,
          taskId: recoveryTask.id,
          taskTitle: recoveryTask.title,
          agentRole: recoveryTask.agentRole,
          ...(interruption.question ? { question: interruption.question } : {}),
          ...(interruption.credentialRequest ? { credentialRequest: interruption.credentialRequest } : {}),
          ...(interruption.requestId ? { requestId: interruption.requestId } : {}),
          ...(interruption.permission ? { permission: interruption.permission } : {}),
          actionReceipts: result.actionReceipts || [],
          resumeCount: 0,
        };
        recoveryTask.status = 'pending';
        recoveryTask.output = interruption.question || interruption.permission?.explanation || 'Mission is waiting for your response.';
        await this.persistence.updateTask(ctx, recoveryPhase.id, recoveryTask.id, {
          status: 'pending',
          output: recoveryTask.output,
        });
        phaseOutput.tasks.push({
          taskId: recoveryTask.id,
          status: 'pending',
          artifacts: result.artifacts,
          output: recoveryTask.output,
        });
        this.persistence.checkpoint(ctx, state);
        // Persist mission state with state.pendingInteraction BEFORE broadcasting the question,
        // so the frontend can immediately fetch the interaction details.
        const missionStartedAt = recoveryTask.startedAt || Date.now();
        await this.persistence.persistMissionStateOnInterruption(ctx, plan, state.outputs, state.pendingInteraction, missionStartedAt);
        await this.broadcast({
          type: interruption.kind === 'user_input' ? 'question_asked' : 'permission_required',
          missionId: ctx.missionId,
          timestamp: Date.now(),
          data: {
            phaseId: recoveryPhase.id,
            taskId: recoveryTask.id,
            taskTitle: recoveryTask.title,
            agentRole: recoveryTask.agentRole,
            ...(interruption.question ? { question: interruption.question } : {}),
            ...(interruption.requestId ? { requestId: interruption.requestId } : {}),
            ...(interruption.credentialRequest ? { credentialRequest: interruption.credentialRequest } : {}),
            ...(interruption.permission ? { permission: interruption.permission } : {}),
          },
        });
        throw new MissionUserInterruptionError({
          plan,
          outputs: {
            ...state.outputs,
            status: interruption.kind === 'user_input' ? 'awaiting_user_input' : 'awaiting_permission',
            pendingInteraction: state.pendingInteraction,
          },
          compensations: state.compensations,
        });
      }

      const completedAt = Date.now();
      recoveryTask.status = result ? (result.incompleteReason ? 'incomplete' : 'completed') : 'failed';
      recoveryTask.completedAt = completedAt;
      recoveryTask.output = result?.output || failure;
      lastRecoveryIssue = failure || result?.incompleteReason || '';
      recoveryTask.artifacts = result?.artifacts || [];
      // Track which artifacts the attempt actually produced so the next round is
      // incremental: resolved artifacts drop out, the rest escalate their method.
      const stillMissing = new Set(missingExpectedArtifacts(recoveryTask.artifacts, expectedArtifacts));
      pendingArtifactNames = pendingArtifactNames.filter((name) => stillMissing.has(name));
      if (stillMissing.size === 0) artifactAttempts.clear();
      await this.persistence.updateTask(ctx, recoveryPhase.id, recoveryTask.id, {
        status: recoveryTask.status,
        completedAt,
        output: recoveryTask.output,
        artifacts: recoveryTask.artifacts,
      });
      const taskEvidence = {
        taskId: recoveryTask.id,
        status: recoveryTask.status,
        artifacts: recoveryTask.artifacts,
        output: recoveryTask.output,
      };
      phaseOutput.tasks.push(taskEvidence);
      if (recoveryTask.status === 'completed') {
        recoveryPhase.status = 'completed';
        phaseOutput.status = 'completed';
        state.completedPhases.add(recoveryPhase.id);
        state.completedTasks.set(JSON.stringify([recoveryPhase.id, recoveryTask.id]), {
          phaseId: recoveryPhase.id,
          taskId: recoveryTask.id,
        });
        state.completedTaskSummaries.set(
          recoveryTask.id,
          createCompletedTaskSummary(
            recoveryTask.id,
            recoveryTask.output || '',
            recoveryTask.artifacts,
            recoveryTask.requiredActions,
            recoveryTask.requiresExternalAction,
            undefined,
            { taskIds: targetTaskIds, gaps },
          ),
        );
      } else {
        recoveryPhase.status = 'in_progress';
        phaseOutput.status = 'incomplete';
        state.completedTasks.delete(JSON.stringify([recoveryPhase.id, recoveryTask.id]));
      }
      this.persistence.checkpoint(ctx, state);
      await this.persistence.updatePhase(ctx, recoveryPhase.id, { status: 'completed' });
      await this.broadcast({
        type: recoveryTask.status === 'completed' ? 'task_completed' : recoveryTask.status === 'incomplete' ? 'task_incomplete' : 'task_failed',
        missionId: ctx.missionId,
        timestamp: completedAt,
        data: {
          phaseId: recoveryPhase.id,
          taskId: recoveryTask.id,
          taskTitle: recoveryTask.title,
          ...agentIdentityForRole(agentRuntime, recoveryTask.agentRole),
          ...(result
            ? {
              artifacts: result.artifacts,
              output: sanitizeAgentMessage(result.output, '').text.slice(0, 4_000),
              tokensUsed: result.tokensUsed,
              ...(result.incompleteReason
                ? { error: sanitizeAgentMessage(result.incompleteReason, 'The Agent did not produce a readable result.').text }
                : {}),
            }
            : { error: sanitizeAgentMessage(failure, 'The Agent did not produce a readable result.').text }),
        },
      });
      await this.controlCheckpoint?.();
      if (failureCode === FAILURE_CODES.MODEL_EXHAUSTED
        || (result?.incompleteReason && /\bmodel exhausted\b|all models unavailable|model selection exhausted/i.test(result.incompleteReason))) {
        // Loss of the Brain is fatal, not a recoverable mission outcome.
        throw new Error(`Mission recovery aborted because the Brain is unavailable: ${lastRecoveryIssue || result?.incompleteReason || 'model exhausted'}`);
      }
      if (failureCode === FAILURE_CODES.OUTCOME_UNKNOWN
        || failureCode === FAILURE_CODES.CREDENTIAL_REQUIRED
        || (result?.incompleteReason && /\buncertain\b|outcome.?unknown/i.test(result.incompleteReason))) {
        reviewReason = 'Automatic recovery stopped because a blocker needs attention.';
        completionGaps = [...gaps, `Recovery task "${recoveryTask.id}" requires review: ${lastRecoveryIssue || 'unresolved blocker'}`];
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          thought: `Recovery cannot safely continue: ${lastRecoveryIssue || 'unresolved blocker'}`,
          text: failureCode === FAILURE_CODES.CREDENTIAL_REQUIRED ? 'Mission needs review: a required secret or authorization is missing.' : 'Mission stopped: recovery is blocked by an unresolved execution issue.',
          data: { decision: failureCode === FAILURE_CODES.CREDENTIAL_REQUIRED ? 'mission_needs_review' : 'mission_incomplete', gaps: completionGaps, failureCode },
        });
        return { verified: completionVerified, gaps: completionGaps, reason: reviewReason, verificationFailed: completionVerificationFailed, lastRecoveryIssue };
      }
      if (recoveryTask.status !== 'completed') {
        const review = await this.evaluateMissionCompletion(ctx, plan, state.outputs);
        await agentRuntime.emitMonologue({
          agentRole: 'mission-director',
          thought: `The mission recovery task "${recoveryTask.id}" did not complete successfully (status: ${recoveryTask.status}). Continuing auto-recovery with another approach rather than awaiting review.`,
          text: `Continuing auto-recovery: recovery task did not complete.`,
          data: { decision: 'mission_autorecover', gaps: review.gaps, reason: 'recovery_failed', recoveryTaskId: recoveryTask.id },
        });
        continue;
      }
    }
    throw new Error('Mission recovery loop exited unexpectedly');
  }

  async evaluateMissionCompletion(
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

    const agentRuntime = this.agentRuntime;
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
}
