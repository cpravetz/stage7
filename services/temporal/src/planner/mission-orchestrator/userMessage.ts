import { DEFAULT_AGENT_EXECUTION_POLICY, Plan, sanitizeAgentMessage } from '@stage7/shared';
import { MissionAgentRuntime } from '../../agent/MissionAgentRuntime';
import { CompletedTaskSummary } from '../../types/workflow';
import type { MissionContext } from '../MissionOrchestrator';

export interface HandleUserMessageDeps {
  getAgentRuntime: () => MissionAgentRuntime | null;
  setAgentRuntime: (agentRuntime: MissionAgentRuntime) => void;
  currentPlan: Plan | null;
  completedTaskSummaries: CompletedTaskSummary[];
}

/**
 * handleUserMessage body: records the user message, ensures a runtime,
 * asks the mission-director agent to classify/respond, and broadcasts the
 * acknowledgement and response. Body verbatim from MissionOrchestrator.
 */
export async function handleUserMessageImpl(
  deps: HandleUserMessageDeps,
  ctx: MissionContext,
  content: string,
): Promise<{ acknowledgement: string; response: string }> {
  (ctx.userMessages ||= []).push(content);
  if (!deps.getAgentRuntime()) {
    const rt = new MissionAgentRuntime({
      missionId: ctx.missionId,
      tenantId: ctx.tenantId || 'tenant-1',
      metadata: ctx.metadata,
      agentRuntimeUrl: ctx.agentRuntimeUrl,
      broadcast: ctx.broadcastAll,
    });
    deps.setAgentRuntime(rt);
  }
  const agentRuntime = deps.getAgentRuntime()!;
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

  const plan = deps.currentPlan;
  const phaseSummary = plan?.phases
    ?.map((p) => `${p.name || p.id}: ${p.status || 'unknown'}`)
    .join('; ') || 'No plan loaded yet';
  const completedTaskCount = deps.completedTaskSummaries.length;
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
  } catch { /* output is not the expected JSON envelope — keep raw text as reply */ }
  if (!response.trim()) response = 'I received your message.';
  const acknowledgementText = sanitizeAgentMessage(acknowledgement, 'Message received.').text;
  const responseText = sanitizeAgentMessage(response, 'I received your message.').text;
  await ctx.broadcast({ type: 'agent_acknowledgement', missionId: ctx.missionId, timestamp: Date.now(), data: { content: acknowledgementText, ...directorIdentity } });
  await ctx.broadcast({ type: 'agent_response', missionId: ctx.missionId, timestamp: Date.now(), data: { content: responseText, ...directorIdentity } });
  return { acknowledgement: acknowledgementText, response: responseText };
}
