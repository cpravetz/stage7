export interface AgentInfo {
  id: string;
  name?: string;
  role?: string;
  status?: string;
  lastError?: string;
  activeTaskId?: string;
  progress?: { brainCalls?: number; toolCalls?: number; lastAction?: string };
}

export interface PlanTask {
  id: string;
  title: string;
  agentRole?: string;
  dependsOnTaskIds?: string[];
}

export interface PlanPhase {
  id: string;
  tasks: PlanTask[];
}

export interface Plan {
  phases: PlanPhase[];
}

export interface AgentOutputsPanelProps {
  missionId: string;
  missionStatus?: string;
  plan?: Plan | null;
}

export type AgentLike = {
  id: string;
  name?: string;
  role?: string;
  agentRole?: string;
  type?: string;
  status?: string;
  lastError?: string;
  activeTaskId?: string;
  progress?: { brainCalls?: number; toolCalls?: number; lastAction?: string };
  metadata?: Record<string, unknown>;
};

export type GraphView = 'list' | 'graph';
