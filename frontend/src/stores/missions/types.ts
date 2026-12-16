import type { FeedEvent } from '../feedStore';

export interface MissionRow {
  workflowId: string;
  status: string;
  missionId: string;
  prompt?: string;
  assistantId?: string;
  cronSchedule?: string;
  startedAt?: string;
  completedAt?: string;
  timestamp?: number;
  retriedFrom?: string;
  retryCount?: number;
  retryGuidance?: string;
}

export interface MissionScheduleRow {
  scheduleId: string;
  missionId: string;
  prompt: string;
  tenantId: string;
  assistantId?: string;
  recurrence: { frequency: 'daily' | 'weekly' | 'monthly'; time: string; dayOfWeek?: number; dayOfMonth?: number };
  cronSchedule: string;
  enabled: boolean;
  nextRunAt: string;
  lastRunAt?: string;
}

export interface MissionDetail {
  missionId: string;
  status: string;
  artifacts?: unknown[];
  artifactLoadError?: string;
  planLoadError?: string;
  eventsLoadError?: string;
  persistedEvents?: FeedEvent[];
  output?: {
    plan?: unknown;
    outputs?: {
      phases?: MissionPhaseOutput[];
      status?: string;
      phaseId?: string;
      reason?: string;
      gaps?: string[];
      pendingInteraction?: {
        kind: 'user_input' | 'mcp_permission';
        phaseId: string;
        taskId: string;
        taskTitle: string;
        agentRole: string;
        question?: string;
        credentialRequest?: {
          executionId: string;
          toolId: string;
          toolName: string;
          missingCredentials: Array<{ key: string; label: string }>;
        };
        requestId?: string;
        permission?: {
          toolName: string;
          toolDescription?: string;
          publisher?: string;
          trustTier?: string;
          sideEffectClass?: string;
          dataClasses: string[];
          credentials: { needed: boolean; source?: string; keys: string[] };
          defaultScope: string;
          availableScopes: string[];
          expiresAt?: string;
          explanation: string;
        };
      };
    };
  };
  error?: string;
  startedAt?: number | string;
  completedAt?: number | string;
  input?: {
    prompt?: string;
    missionId?: string;
    tenantId?: string;
    assistantId?: string;
    metadata?: Record<string, unknown>;
  };
}

export interface MissionPhaseOutput {
  phaseId: string;
  name?: string;
  status?: string;
  tasks?: Array<{
    taskId: string;
    status: string;
    output?: string;
    artifacts?: unknown[];
  }>;
}

export interface PendingApproval {
  missionId: string;
  phaseId: string;
  question: string;
  phaseName?: string;
  assistantId?: string;
  tasks?: Array<{
    id: string;
    title: string;
    status: string;
    artifacts?: any[];
  }>;
}

export interface MissionsState {
  missions: MissionRow[];
  missionsLoaded: boolean;
  missionsLoading: boolean;
  missionsError: string | null;
  recurringSchedules: MissionScheduleRow[];
  recurringSchedulesError: string | null;

  details: Record<string, MissionDetail>;
  detailLoading: Record<string, boolean>;
  detailError: Record<string, string | null>;

  pendingApprovals: PendingApproval[];
  pendingApprovalsLoading: boolean;
  pendingApprovalsError: string | null;

  fetchMissions: () => Promise<void>;
  fetchRecurringSchedules: () => Promise<void>;
  fetchMissionDetail: (workflowId: string) => Promise<void>;
  refreshDetail: (workflowId: string) => Promise<void>;
  fetchPendingApprovals: () => Promise<void>;
  deleteMission: (workflowId: string) => Promise<void>;
  deleteMissions: (workflowIds: string[]) => Promise<void>;
  retryMission: (workflowId: string, retryPrompt?: string) => Promise<{ workflowId: string; status: string; retriedFrom: string; retryCount: number }>;
  addMission: (mission: MissionRow) => void;
  updateMissionStatus: (identifier: string, status: string, extra?: Partial<MissionRow>) => void;
  clearDetail: (workflowId: string) => void;
}
