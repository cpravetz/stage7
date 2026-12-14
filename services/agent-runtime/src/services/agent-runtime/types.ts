import type {
  AgentCollaboration,
  AgentDefinition,
  AgentSpecialization,
  AgentState,
  AgentTask,
} from '../../types'
import type {
  AgentDelegateRequest,
  AgentExecutionCheckpoint,
  AgentExecutor,
} from '../AgentExecutor'

export const MAX_AGENTS_PER_MISSION = 16

/**
 * Transient service errors indicate the backend (Brain / tool executor) is not
 * yet ready after a restart. These should be retried with a short delay instead
 * of immediately failing the mission task.
 */
export const MAX_TRANSIENT_RETRIES = 3
export const TRANSIENT_RETRY_BASE_DELAY_MS = 3000

export type TaskUpdateListener = (task: AgentTask) => void
export type PersistAgentState = (state: AgentState) => Promise<void>
export type SaveExecutionCheckpoint = (
  agentId: string,
  taskId: string,
  checkpoint: AgentExecutionCheckpoint,
) => Promise<void>
export type StartDelegatedAgent = (agentId: string, missionId: string) => Promise<AgentState>
export type ExecuteDelegatedTask = (
  agentId: string,
  taskId: string,
  delegationDepth: number,
) => Promise<AgentTask>
export type DelegateTaskFn = (
  parent: AgentDefinition,
  parentTask: AgentTask,
  request: AgentDelegateRequest,
  delegationDepth: number,
) => Promise<unknown>
export type ExecuteTaskFn = (
  agentId: string,
  taskId: string,
  delegationDepth?: number,
  retryGuidance?: string,
  resumeCheckpoint?: AgentExecutionCheckpoint,
) => Promise<AgentTask>

/**
 * Shared mutable state threaded through every runtime module. The facade owns
 * the maps/sets (keeping their original private field names) and exposes them
 * here by reference, so module functions mutate the facade's own storage.
 */
export interface AgentRuntimeContext {
  agents: Map<string, AgentDefinition>
  missionAgents: Map<string, Map<string, AgentDefinition>>
  states: Map<string, AgentState>
  tasks: Map<string, AgentTask>
  taskUpdateListeners: Map<string, Set<TaskUpdateListener>>
  collaborations: Map<string, AgentCollaboration>
  specializations: Map<string, AgentSpecialization[]>
  activeExecutions: Set<string>
  executor: AgentExecutor
  persistAgentState?: PersistAgentState
  saveExecutionCheckpoint?: SaveExecutionCheckpoint
  startDelegatedAgent?: StartDelegatedAgent
  executeDelegatedTask?: ExecuteDelegatedTask
  delegateTask: DelegateTaskFn
  executeTask: ExecuteTaskFn
}
