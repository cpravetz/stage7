import { AgentCollaboration, AgentDefinition, AgentSpecialization, AgentState, AgentTask } from '../types'
import { AgentDelegateRequest, AgentExecutionCheckpoint, AgentExecutor } from './AgentExecutor'
import { createCollaboration as createCollaborationFn, getSpecializations as getSpecializationsFn, registerSpecialization as registerSpecializationFn, sendMessage as sendMessageFn } from './agent-runtime/collaboration'
import { delegateTask as delegateTaskFn } from './agent-runtime/delegation'
import { executeTask as executeTaskFn } from './agent-runtime/execution'
import { getAgentState as getAgentStateFn, restoreAgentState as restoreAgentStateFn, startAgent as startAgentFn, stopAgent as stopAgentFn, stopAllAgentsForMission as stopAllAgentsForMissionFn } from './agent-runtime/lifecycle'
import { withoutTaskCheckpoint as withoutTaskCheckpointFn } from './agent-runtime/policy'
import { getAgent as getAgentFn, listAgents as listAgentsFn, listAgentsForMission as listAgentsForMissionFn, registerAgent as registerAgentFn, registerAgentForMission as registerAgentForMissionFn, unregisterAgent as unregisterAgentFn } from './agent-runtime/registry'
import { completeTask as completeTaskFn, failTask as failTaskFn, getTask as getTaskFn, publishTaskUpdate as publishTaskUpdateFn, restoreTask as restoreTaskFn, submitTask as submitTaskFn, subscribeToTaskUpdates as subscribeToTaskUpdatesFn } from './agent-runtime/tasks'
import type { AgentRuntimeContext, ExecuteDelegatedTask, PersistAgentState, SaveExecutionCheckpoint, StartDelegatedAgent, TaskUpdateListener } from './agent-runtime/types'

export class AgentRuntime {
  private agents: Map<string, AgentDefinition> = new Map()
  private missionAgents: Map<string, Map<string, AgentDefinition>> = new Map()
  private states: Map<string, AgentState> = new Map()
  private tasks: Map<string, AgentTask> = new Map()
  private taskUpdateListeners: Map<string, Set<TaskUpdateListener>> = new Map()
  private collaborations: Map<string, AgentCollaboration> = new Map()
  private specializations: Map<string, AgentSpecialization[]> = new Map()
  private activeExecutions: Set<string> = new Set()
  private executor: AgentExecutor
  private persistAgentState?: PersistAgentState
  private saveExecutionCheckpoint?: SaveExecutionCheckpoint
  private startDelegatedAgent?: StartDelegatedAgent
  private executeDelegatedTask?: ExecuteDelegatedTask
  private context: AgentRuntimeContext

  constructor(
    executor: AgentExecutor = new AgentExecutor(),
    persistAgentState?: PersistAgentState,
    saveExecutionCheckpoint?: SaveExecutionCheckpoint,
    startDelegatedAgent?: StartDelegatedAgent,
    executeDelegatedTask?: ExecuteDelegatedTask,
  ) {
    this.executor = executor
    this.persistAgentState = persistAgentState
    this.saveExecutionCheckpoint = saveExecutionCheckpoint
    this.startDelegatedAgent = startDelegatedAgent
    this.executeDelegatedTask = executeDelegatedTask
    const self = this
    this.context = {
      get agents() { return self.agents },
      get missionAgents() { return self.missionAgents },
      get states() { return self.states },
      get tasks() { return self.tasks },
      get taskUpdateListeners() { return self.taskUpdateListeners },
      get collaborations() { return self.collaborations },
      get specializations() { return self.specializations },
      get activeExecutions() { return self.activeExecutions },
      get executor() { return self.executor },
      get persistAgentState() { return self.persistAgentState },
      get saveExecutionCheckpoint() { return self.saveExecutionCheckpoint },
      get startDelegatedAgent() { return self.startDelegatedAgent },
      get executeDelegatedTask() { return self.executeDelegatedTask },
      delegateTask: (parent, parentTask, request, delegationDepth) =>
        delegateTaskFn(self.context, parent, parentTask, request, delegationDepth),
      executeTask: (agentId, taskId, delegationDepth, retryGuidance, resumeCheckpoint) =>
        executeTaskFn(self.context, agentId, taskId, delegationDepth, retryGuidance, resumeCheckpoint),
    }
  }

  registerAgent(definition: AgentDefinition): void {
    registerAgentFn(this.context, definition)
  }

  registerAgentForMission(missionId: string, definition: AgentDefinition): AgentDefinition {
    return registerAgentForMissionFn(this.context, missionId, definition)
  }

  unregisterAgent(agentId: string): boolean {
    return unregisterAgentFn(this.context, agentId)
  }

  getAgent(agentId: string): AgentDefinition | undefined {
    return getAgentFn(this.context, agentId)
  }

  listAgents(tenantId?: string): AgentDefinition[] {
    return listAgentsFn(this.context, tenantId)
  }

  listAgentsForMission(missionId: string): AgentDefinition[] {
    return listAgentsForMissionFn(this.context, missionId)
  }

  startAgent(agentId: string, missionId: string): AgentState {
    return startAgentFn(this.context, agentId, missionId)
  }

  restoreAgentState(state: AgentState): void {
    restoreAgentStateFn(this.context, state)
  }

  stopAgent(agentId: string): void {
    stopAgentFn(this.context, agentId)
  }

  stopAllAgentsForMission(missionId: string): void {
    stopAllAgentsForMissionFn(this.context, missionId)
  }

  getAgentState(agentId: string): AgentState | undefined {
    return getAgentStateFn(this.context, agentId)
  }

  submitTask(
    agentId: string,
    task: Omit<AgentTask, 'agentId' | 'taskId' | 'createdAt'> & { taskId?: string },
  ): AgentTask {
    return submitTaskFn(this.context, agentId, task)
  }

  getTask(taskId: string): AgentTask | undefined {
    return getTaskFn(this.context, taskId)
  }

  subscribeToTaskUpdates(taskId: string, listener: (task: AgentTask) => void): () => void {
    return subscribeToTaskUpdatesFn(this.context, taskId, listener)
  }

  private publishTaskUpdate(task: AgentTask): void {
    publishTaskUpdateFn(this.context, task)
  }

  restoreTask(task: AgentTask): void {
    restoreTaskFn(this.context, task)
  }

  async executeTask(
    agentId: string,
    taskId: string,
    delegationDepth = 0,
    retryGuidance?: string,
    resumeCheckpoint?: AgentExecutionCheckpoint,
  ): Promise<AgentTask> {
    return executeTaskFn(this.context, agentId, taskId, delegationDepth, retryGuidance, resumeCheckpoint)
  }

  private withoutTaskCheckpoint(value: unknown, taskId: string): Record<string, unknown> {
    return withoutTaskCheckpointFn(value, taskId)
  }

  private async delegateTask(
    parent: AgentDefinition,
    parentTask: AgentTask,
    request: AgentDelegateRequest,
    delegationDepth: number,
  ): Promise<unknown> {
    return delegateTaskFn(this.context, parent, parentTask, request, delegationDepth)
  }

  completeTask(taskId: string, result?: any): AgentTask | undefined {
    return completeTaskFn(this.context, taskId, result)
  }

  failTask(taskId: string, error: string): AgentTask | undefined {
    return failTaskFn(this.context, taskId, error)
  }

  createCollaboration(participants: string[]): AgentCollaboration {
    return createCollaborationFn(this.context, participants)
  }

  sendMessage(collaborationId: string, from: string, content: string): AgentCollaboration | undefined {
    return sendMessageFn(this.context, collaborationId, from, content)
  }

  registerSpecialization(agentId: string, specialization: AgentSpecialization): void {
    registerSpecializationFn(this.context, agentId, specialization)
  }

  getSpecializations(agentId: string): AgentSpecialization[] {
    return getSpecializationsFn(this.context, agentId)
  }
}
