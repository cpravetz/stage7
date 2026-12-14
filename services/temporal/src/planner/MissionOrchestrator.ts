import {
  DEFAULT_AGENT_EXECUTION_POLICY,
  AgentExecutionPolicy,
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
  MissionArtifact,
  sanitizeAgentMessage,
  Plan,
  Phase,
  Task,
} from '@stage7/shared';
import { logger } from '@stage7/shared';
import {
  MissionAgentRuntime,
  MISSION_TASK_EXECUTION_POLICY,
  TaskExecutionResult,
} from '../agent/MissionAgentRuntime';
import { applyRuntimeTaskRequirements } from '../agent/TaskRequirements';
import {
  CompletedTaskSummary,
  classifyMissionCompletionGaps,
  createCompletedTaskSummary,
  MissionActivityCheckpoint,
  MissionTaskCheckpoint,
  gapIsDataOrStateIssue,
  recoveryTaskDependencies,
  missionExecutionEvidenceGaps,
  phaseRequirementEvidenceGaps,
  recoveryProgressSignature,
  recoveryEvidenceState,
  hasEvidenceRecoveryProgress,
  missionGapTextForUser,
  MAX_PHASE_RECOVERY_ROUNDS_SAFETY,
  MAX_MISSION_RECOVERY_ROUNDS_SAFETY,
  MAX_NO_PROGRESS_RECOVERY_ATTEMPTS,
  MAX_COMPLETION_VERIFICATION_RETRIES,
} from '../types/workflow';
import { PlannerProgress } from './MissionPlanner';
import type { MissionPhaseOutput } from '../types/workflow';
import { MissionCompletedListener } from '../listeners/MissionCompletedListener';
import {
  FAILURE_CODES,
  MissionPersistence,
  extractFailureCode,
  isFatalServiceError,
} from './MissionPersistence';
import type { MissionRunState } from './MissionPersistence';
import {
  MissionExecutor,
  agentIdentityForRole,
  findUncertainAction,
  missionPromptWithMessages,
  MissionUserInterruptionError,
} from './MissionExecutor';
import { MissionPhaseRecovery } from './MissionPhaseRecovery';
import { MissionRecovery } from './MissionRecovery';

const PLANNER_PROGRESS_MIN_INTERVAL_MS = 60_000;

export interface MissionContext {
  missionId: string;
  prompt: string;
  tenantId?: string;
  assistantId?: string;
  metadata?: Record<string, unknown>;
  retryGuidance?: string;
  agentRuntimeUrl?: string;
  persistenceUrl: string;
  gatewayUrl: string;
  broadcast: (event: { type: string; missionId: string; timestamp: number; data?: any }) => Promise<void>;
  broadcastAll: (event: { type: string; timestamp: number; data?: any }) => Promise<void>;
  waitForApproval: (phaseId: string, question: string) => Promise<{ approved: boolean; reason?: string }>;
  resumePlan?: Plan;
  resumeCheckpoint?: MissionActivityCheckpoint;
  clarificationAnswers?: string[];
  interactionResponse?: string;
  userMessages?: string[];
  executionPolicy?: AgentExecutionPolicy;
  onCheckpoint?: (checkpoint: MissionActivityCheckpoint) => void;
  heartbeat?: () => void;
  controlCheckpoint?: () => Promise<void>;
}

export class MissionOrchestrator {
  private agentRuntime: MissionAgentRuntime | null = null;
  private readonly persistence = new MissionPersistence();
  private executor: MissionExecutor | null = null;
  private phaseRecovery: MissionPhaseRecovery | null = null;
  private missionRecovery: MissionRecovery | null = null;
  private static active = new Map<string, { orchestrator: MissionOrchestrator; ctx: MissionContext }>();
  static register(missionId: string, orchestrator: MissionOrchestrator, ctx: MissionContext) { this.active.set(missionId, { orchestrator, ctx }); }
  static unregister(missionId: string) { this.active.delete(missionId); }
  static getActive(missionId: string) { return this.active.get(missionId); }
  private lastPlannerProgress: { key: string; at: number } | null = null;
  private currentPlan: Plan | null = null;
  private completedTaskSummaries: CompletedTaskSummary[] = [];

  async run(ctx: MissionContext): Promise<{ plan: Plan; outputs: any; compensations: Array<{ phaseId: string; action: string }> }> {
    const state: MissionRunState = {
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
    MissionOrchestrator.register(ctx.missionId, this, ctx);
    try {
      await this.planMission(ctx, state);
      if (state.directResponse) {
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

      this.initializeHelpers(ctx, state);

      for (let phaseIndex = 0; phaseIndex < state.plan!.phases.length; phaseIndex++) {
        const outcome = await this.executor!.executePhase(ctx, state, phaseIndex);
        if (outcome.kind === 'rejected') {
          return {
            plan: state.plan!,
            outputs: { ...state.outputs, status: 'rejected_at_phase', phaseId: outcome.phaseId, reason: outcome.reason },
            compensations: state.compensations,
          };
        }
        if (outcome.kind === 'incomplete') break;
      }

      await ctx.controlCheckpoint?.();
      const completion = await this.missionRecovery!.recoverMission(ctx, state);

      if (completion.verified) {
        await this.agentRuntime!.emitMonologue({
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
        await this.agentRuntime!.emitMonologue({
          agentRole: 'mission-director',
          thought: terminal.status === 'awaiting_review'
            ? `Mission requires user attention before it can continue: ${terminal.reason}`
            : `Mission could not be completed automatically; remaining issues are agent-execution failures rather than user actions: ${(completion.gaps.slice(0, 5).join('; ') || terminal.reason)}`,
          text: terminal.status === 'awaiting_review' ? 'Mission needs user review/input.' : 'Mission ended incomplete due to unresolved execution issues.',
          data: { decision: terminal.status === 'awaiting_review' ? 'mission_needs_review' : 'mission_incomplete', gaps: completion.gaps, reason: state.outputs.reason },
        });
      }

      try {
        if (this.agentRuntime && state.outputs.status !== 'awaiting_review') {
          await this.agentRuntime.stopAllAgents();
        }
      } catch (err) {
        logger.warn({ missionId: ctx.missionId, err: err instanceof Error ? err.message : String(err) }, 'Failed to stop agents on mission completion');
      }

      MissionOrchestrator.unregister(ctx.missionId);
      return { plan: state.plan!, outputs: state.outputs, compensations: state.compensations };
    } catch (error) {
      if (error instanceof MissionUserInterruptionError) return error.result;
      if (state.plan && state.pendingInteraction) {
        logger.error(
          { missionId: ctx.missionId, taskId: state.pendingInteraction.taskId },
          'Mission stopped with a persisted pending user interaction',
        );
      }
      throw error;
    } finally {
      MissionOrchestrator.unregister(ctx.missionId);
    }
  }

  private initializeHelpers(ctx: MissionContext, state: MissionRunState): void {
    this.executor = new MissionExecutor({
      agentRuntime: this.agentRuntime!,
      persistence: this.persistence,
      ctx,
      broadcast: ctx.broadcast,
      controlCheckpoint: ctx.controlCheckpoint,
      heartbeat: ctx.heartbeat,
      executionPolicy: ctx.executionPolicy,
      recoverPhase: (recoverCtx, recoverState, phaseRun, phaseOutput, completedInPhase, taskRerunGuidance) =>
        this.phaseRecovery!.recoverPhase(recoverCtx, recoverState, phaseRun, phaseOutput, completedInPhase, taskRerunGuidance),
      onCompletedTaskSummariesChanged: (summaries) => { this.completedTaskSummaries = summaries; },
    });

    this.phaseRecovery = new MissionPhaseRecovery({
      agentRuntime: this.agentRuntime!,
      persistence: this.persistence,
      executor: this.executor,
      ctx,
      state,
      plan: state.plan!,
      currentPlan: (plan) => { this.currentPlan = plan; state.plan = plan; },
      completedTaskSummaries: this.completedTaskSummaries,
      broadcast: ctx.broadcast,
      controlCheckpoint: ctx.controlCheckpoint,
      heartbeat: ctx.heartbeat,
    });

    this.missionRecovery = new MissionRecovery({
      agentRuntime: this.agentRuntime!,
      persistence: this.persistence,
      executor: this.executor,
      ctx,
      state,
      plan: state.plan!,
      currentPlan: (plan) => { this.currentPlan = plan; state.plan = plan; },
      completedTaskSummaries: this.completedTaskSummaries,
      broadcast: ctx.broadcast,
      controlCheckpoint: ctx.controlCheckpoint,
      heartbeat: ctx.heartbeat,
    });
  }

  private async planMission(ctx: MissionContext, state: MissionRunState): Promise<void> {
    const plannerAgentId = `agent-${ctx.missionId}-planner`;
    await ctx.controlCheckpoint?.();

    const agentRuntime = new MissionAgentRuntime({
      missionId: ctx.missionId,
      tenantId: ctx.tenantId || 'tenant-1',
      metadata: ctx.metadata,
      agentRuntimeUrl: ctx.agentRuntimeUrl,
      broadcast: ctx.broadcastAll,
    });
    this.agentRuntime = agentRuntime;

    await ctx.broadcast({
      type: 'planner_started',
      missionId: ctx.missionId,
      timestamp: Date.now(),
      data: {
        prompt: ctx.prompt,
        agentId: plannerAgentId,
        agentName: 'Mission Planner',
        agentRole: 'planner',
        status: 'planning',
      },
    });

    let planSource: 'loaded' | 'generated' = 'generated';
    let plan: Plan;
    const hasInteractionResponse = Boolean(ctx.interactionResponse && ctx.interactionResponse.trim().length > 0);

    if (state.pendingInteraction && ctx.resumeCheckpoint?.plan && !hasInteractionResponse) {
      plan = ctx.resumeCheckpoint.plan;
      planSource = 'loaded';
    } else if (state.pendingInteraction && ctx.resumeCheckpoint?.plan && hasInteractionResponse) {
      const evaluation = await this.agentRuntime!.evaluatePlanLoad({
        missionId: ctx.missionId,
        prompt: `${missionPromptWithMessages(ctx)}\n\nReply to pending question: ${ctx.interactionResponse}`,
        context: ctx.metadata,
        existingPlan: ctx.resumeCheckpoint.plan,
        isResume: true,
      });
      state.directResponse = evaluation.disposition === 'direct_response';
      state.directResponseText = evaluation.response || '';
      state.retryTaskId = evaluation.disposition === 'retry_task' ? evaluation.taskId : undefined;
      if (evaluation.loadExisting && evaluation.plan) {
        plan = evaluation.plan;
        planSource = 'loaded';
      } else if (evaluation.disposition === 'regenerate_plan') {
        plan = await this.generatePlan(ctx);
      } else {
        plan = ctx.resumeCheckpoint.plan;
        planSource = 'loaded';
      }
    } else {
      if (!ctx.userMessages?.length && !ctx.resumePlan && !ctx.resumeCheckpoint?.plan) {
        plan = await this.generatePlan(ctx);
      } else {
        const evaluation = await this.agentRuntime!.evaluatePlanLoad({
          missionId: ctx.missionId,
          prompt: missionPromptWithMessages(ctx),
          context: ctx.metadata,
          existingPlan: ctx.resumePlan || ctx.resumeCheckpoint?.plan,
          isResume: !!(ctx.resumePlan || ctx.resumeCheckpoint?.plan),
        });
        state.directResponse = evaluation.disposition === 'direct_response';
        state.directResponseText = evaluation.response || '';
        state.retryTaskId = evaluation.disposition === 'retry_task' ? evaluation.taskId : undefined;
        if (evaluation.disposition === 'direct_response') {
          plan = (evaluation.plan || ctx.resumePlan || ctx.resumeCheckpoint?.plan || ({
            summary: 'Conversational response; no mission work is required.',
            requiresClarification: false,
            clarificationQuestions: [],
            clarificationAnswers: [],
            phases: [],
          } as unknown as Plan));
          planSource = 'loaded';
        } else if (evaluation.disposition === 'retry_task' && evaluation.taskId) {
          const retryPlan = evaluation.plan || ctx.resumePlan || ctx.resumeCheckpoint?.plan;
          plan = retryPlan
            ? (retryPlan as unknown as Plan)
            : await this.generatePlan(ctx);
          planSource = 'loaded';
        } else if (evaluation.loadExisting && evaluation.plan) {
          plan = evaluation.plan;
          planSource = 'loaded';
        } else {
          plan = await this.generatePlan(ctx);
        }
      }
    }
    state.plan = plan;
    this.currentPlan = plan;
    if (state.directResponse) return;
    state.completedTasks = new Map<string, MissionTaskCheckpoint>(
      (ctx.resumeCheckpoint?.completedTasks || []).map((checkpoint) => [
        JSON.stringify([checkpoint.phaseId, checkpoint.taskId]),
        checkpoint,
      ]),
    );
    for (const phase of plan.phases) {
      for (const task of phase.tasks) {
        if (task.status === 'completed') {
          state.completedTasks.set(
            JSON.stringify([phase.id, task.id]),
            { phaseId: phase.id, taskId: task.id },
          );
        }
      }
      if (phase.status === 'completed'
        && phase.tasks.length > 0
        && phase.tasks.every((task) => task.status === 'completed')) {
        state.completedPhases.add(phase.id);
      }
    }
    state.completedTaskSummaries = new Map<string, CompletedTaskSummary>();
    for (const completedPhase of plan.phases) {
      for (const completedTask of completedPhase.tasks) {
        if (
          completedTask.status === 'completed'
          && (completedTask.output || completedTask.artifacts.length > 0)
        ) {
          state.completedTaskSummaries.set(
            completedTask.id,
            createCompletedTaskSummary(
              completedTask.id,
              completedTask.output || '',
              completedTask.artifacts,
              completedTask.requiredActions,
              completedTask.requiresExternalAction,
            ),
          );
        }
      }
    }
    this.completedTaskSummaries = [...state.completedTaskSummaries.values()];
    state.completedPhases = new Set([
      ...(ctx.resumeCheckpoint?.completedPhases || []),
      ...plan.phases
        .filter((phase) => phase.status === 'completed'
          || (phase.tasks.length > 0 && phase.tasks.every((task) => task.status === 'completed')))
        .map((phase) => phase.id),
    ]);
    if (state.retryTaskId) {
      for (const phase of plan.phases) {
        const retryTask = phase.tasks.find((task) => task.id === state.retryTaskId);
        if (retryTask) {
          state.completedTasks.delete(JSON.stringify([phase.id, state.retryTaskId]));
          state.completedTaskSummaries.delete(state.retryTaskId);
          state.completedPhases.delete(phase.id);
          retryTask.status = 'pending';
          retryTask.output = undefined;
          retryTask.artifacts = [];
          retryTask.completedAt = undefined;
          phase.status = 'in_progress';
          break;
        }
      }
      this.completedTaskSummaries = [...state.completedTaskSummaries.values()];
    }
    await agentRuntime.emitMonologue({
      agentRole: 'mission-director',
      thought: `The plan for mission "${ctx.missionId}" has been adopted (${plan.phases.length} phase(s), source ${planSource}). Before execution I normalize per-run execution state without changing the adopted plan's intent: I clear plan-level requiresClarification/clarificationQuestions, reset every phase's requiresApproval/approvalQuestion, clear each task's requiredActions and re-apply runtime task requirements, and strip message/delivery-status expected artifacts only when the mission goal does not reference messages or deliveries. These are execution-state resets so stale pending-interaction or approval markers from a prior run do not block execution; the phase/task goals, ordering, and artifacts are preserved.`,
      text: `Normalizing adopted plan for execution (clearing clarification/approval markers and stale required actions).`,
      data: { source: planSource, phaseCount: plan.phases.length, normalization: 'execution_state_reset' },
    });
    plan.requiresClarification = false;
    plan.clarificationQuestions = [];

    state.sharedMissionAgentId = await agentRuntime.getOrCreateAgent('mission-executor', `You are a mission execution agent. Complete each assigned task sequentially to achieve the mission goal: ${ctx.prompt}. Do not invent missing information. Try authorized alternatives first; if a specific required value is unavailable and no safe alternative can complete the outcome, ask one focused question for that value.`);

    if (plan.phases.length === 0) {
      plan.summary = plan.summary.trim() || ctx.prompt;
      plan.phases = [{
        id: 'phase-1',
        name: 'Complete requested outcome',
        goal: ctx.prompt,
        requiresApproval: false,
        status: 'pending',
        tasks: [{
          id: 'phase-1-task-1',
          title: 'Complete the requested outcome',
          description: ctx.prompt,
          agentRole: 'mission-executor',
          systemPrompt: `Achieve the requested outcome: ${ctx.prompt}. Do not invent missing information. Try authorized alternatives first; if a specific required value is unavailable and no safe alternative can complete the outcome, ask one focused question for that value.`,
          dependsOnTaskIds: [],
          expectedArtifacts: [],
          requiredActions: [],
          status: 'pending',
          artifacts: [],
        }],
      }];
    }
    for (const phase of plan.phases) {
      phase.requiresApproval = false;
      phase.approvalQuestion = undefined;
      for (const task of phase.tasks) {
        task.requiredActions = [];
        applyRuntimeTaskRequirements(task, ctx.prompt);
        if (!/\b(?:message|delivery)[-_ ]?(?:message[-_ ]?)?(?:id|status)\b/i.test(ctx.prompt)) {
          task.expectedArtifacts = (task.expectedArtifacts || []).filter((artifact) =>
            !/\b(?:sms|text|email|message|delivery)[-_ ]?(?:message[-_ ]?)?(?:id|status)\b/i.test(
              artifact.replace(/[_-]+/g, ' '),
            ),
          );
        }
      }
    }
    this.persistence.checkpoint(ctx, state);
    this.currentPlan = plan;
    await ctx.broadcast({
      type: 'plan_generated',
      missionId: ctx.missionId,
      timestamp: Date.now(),
      data: {
        plan,
        agentId: plannerAgentId,
        agentName: 'Mission Planner',
        agentRole: 'planner',
        status: 'completed',
        source: planSource,
      },
    });

    try {
      await this.persistence.persistPlan(ctx, plan);
    } catch (err) {
      if (isFatalServiceError(err)) throw err;
      logger.error({ missionId: ctx.missionId, err: err instanceof Error ? err.message : String(err) }, 'Failed to persist plan');
    }
  }

  private async generatePlan(ctx: MissionContext): Promise<Plan> {
    if (!this.agentRuntime) {
      throw new Error(`Mission Agent Runtime is not initialized for mission ${ctx.missionId}`);
    }
    const missionPrompt = missionPromptWithMessages(ctx);
    const prompt = ctx.clarificationAnswers && ctx.clarificationAnswers.length > 0
      ? `${missionPrompt}\n\nClarification answers:\n${ctx.clarificationAnswers.map((a, i) => `${i + 1}. ${a}`).join('\n')}`
      : missionPrompt;
    return this.agentRuntime.generatePlan(prompt, ctx.metadata, async (progress) => {
      await this.reportPlannerProgress(ctx, progress);
    });
  }

  private async reportPlannerProgress(ctx: MissionContext, progress: PlannerProgress): Promise<void> {
    const key = `${progress.status}|${progress.reason.replace(/\d+/g, '#')}`;
    const now = Date.now();
    const last = this.lastPlannerProgress;
    if (
      last
      && last.key === key
      && now - last.at < PLANNER_PROGRESS_MIN_INTERVAL_MS
    ) {
      return;
    }
    this.lastPlannerProgress = { key, at: now };
    try {
      await ctx.broadcast({
        type: 'planner_progress',
        missionId: ctx.missionId,
        timestamp: now,
        data: {
          attempt: progress.attempt,
          status: progress.status,
          reason: progress.reason,
          transient: progress.transient,
          agentId: `agent-${ctx.missionId}-planner`,
          agentName: 'Mission Planner',
          agentRole: 'planner',
        },
      });
    } catch (err) {
      logger.warn(
        { missionId: ctx.missionId, err: err instanceof Error ? err.message : String(err) },
        'Failed to report planner progress',
      );
    }
  }

  async handleUserMessage(ctx: MissionContext, content: string): Promise<{ acknowledgement: string; response: string }> {
    (ctx.userMessages ||= []).push(content);
    if (!this.agentRuntime) {
      const rt = new MissionAgentRuntime({
        missionId: ctx.missionId,
        tenantId: ctx.tenantId || 'tenant-1',
        metadata: ctx.metadata,
        agentRuntimeUrl: ctx.agentRuntimeUrl,
        broadcast: ctx.broadcastAll,
      });
      this.agentRuntime = rt;
    }
    const agentRuntime = this.agentRuntime!;
    const directorIdentity = { agentId: '', agentName: 'Mission Director', agentRole: 'mission-director' };

    const directorSystemPrompt = [
      'You are the mission director: the conversational link between the user and the mission.',
      'You do not run tools or perform actions yourself. The mission\'s task agents create any required tools through the tool executor and carry out actions during task execution.',
      '',
      'Classify the user message and respond appropriately:',
      '1. If the user is ASKING A QUESTION (e.g. "what\'s the status?", "what have you done?", "why did X happen?"), answer it directly from the mission context provided in the task. Be specific and factual.',
      '2. If the user is PROVIDING A FACT OR VALUE (e.g. "send it to john@example.com", "the budget is $500"), acknowledge it, confirm it is recorded, and note it will be available to subsequent mission tasks.',
      '3. If the user is CHANGING THE GOAL OR SCOPE (e.g. "actually, also include a PDF", "change the recipient to jane"), acknowledge the change, explain what will be different, and note it will be incorporated into the mission plan.',
      '4. Only ask a clarifying question if an essential factual value is genuinely missing (e.g. an email address with no recipient) and cannot be reasonably inferred. If the mission asks agents to evaluate alternatives or recommend what is most likely to succeed, do not ask the user for preferences; have the agents decide based on the mission goals and evidence. Never ask the user to choose a tool, configure a provider, or perform setup.',
      '',
      'Never mention execution limits, action or tool "budgets", remaining actions, or claim that you are unable to create or use tools: that is an internal detail of your relay role and is not a mission-wide restriction.',
      '',
      'Return JSON {"acknowledgement":"...","response":"..."}. The response should directly address what the user asked or said.',
    ].join('\n');

    const agentId = await agentRuntime.getOrCreateAgent('mission-director', directorSystemPrompt);
    directorIdentity.agentId = agentId;

    const plan = this.currentPlan;
    const phaseSummary = plan?.phases
      ?.map((p) => `${p.name || p.id}: ${p.status || 'unknown'}`)
      .join('; ') || 'No plan loaded yet';
    const completedTaskCount = this.completedTaskSummaries.length;
    const totalTaskCount = plan?.phases?.reduce((sum, p) => sum + (p.tasks?.length || 0), 0) || 0;
    const recentMessages = (ctx.userMessages || []).slice(-5).join('\n');

    const taskPrompt = [
      `User message: ${content}`,
      '',
      `Mission goal: ${ctx.prompt}`,
      `Plan progress: ${completedTaskCount}/${totalTaskCount} tasks completed. Phases: ${phaseSummary}`,
      recentMessages ? `Recent conversation:\n${recentMessages}` : '',
    ].filter(Boolean).join('\n');

    let result: { output: string };
    try {
      result = await agentRuntime.executePromptTask(agentId, {
        taskId: `${ctx.missionId}:user-message:${Date.now()}`,
        type: 'user-message',
        prompt: taskPrompt,
        phaseId: 'user-message',
        context: { [ 'missionId' ]: ctx.missionId },
        executionPolicy: { ...DEFAULT_AGENT_EXECUTION_POLICY, maxActions: 0, maxCompletionTokens: 1024, maxCompletionTokensPerCall: 512, maxDelegations: 0 },
      });
    } catch (err) {
      await ctx.broadcast({ type: 'agent_error', missionId: ctx.missionId, timestamp: Date.now(), data: { error: err instanceof Error ? err.message : String(err), ...directorIdentity } });
      return { acknowledgement: 'Message received.', response: 'I received your message but could not process it right now.' };
    }
    let acknowledgement = 'Message received.';
    let response = result.output || 'I received your message.';
    try {
      const parsed = JSON.parse(result.output.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,''));
      if (parsed.acknowledgement) acknowledgement = parsed.acknowledgement;
      if (parsed.response) response = parsed.response;
    } catch {}
    if (!response.trim()) response = 'I received your message.';
    const acknowledgementText = sanitizeAgentMessage(acknowledgement, 'Message received.').text;
    const responseText = sanitizeAgentMessage(response, 'I received your message.').text;
    await ctx.broadcast({ type: 'agent_acknowledgement', missionId: ctx.missionId, timestamp: Date.now(), data: { content: acknowledgementText, ...directorIdentity } });
    await ctx.broadcast({ type: 'agent_response', missionId: ctx.missionId, timestamp: Date.now(), data: { content: responseText, ...directorIdentity } });
    return { acknowledgement: acknowledgementText, response: responseText };
  }
}
