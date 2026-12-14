import {
  logger,
  httpRequest as sharedHttpRequest,
  interServiceTimeoutMs as sharedInterServiceTimeoutMs,
} from '@stage7/shared';
import { WorkflowResult } from '../../types/workflow';
import { PersistedMissionControlRecord } from './MissionPersistence';

export type VisibleMissionStatusFn = (record: PersistedMissionControlRecord) => string;

export interface MissionQueryClientDeps {
  httpRequest?: typeof sharedHttpRequest;
  interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs;
  visibleMissionStatus?: VisibleMissionStatusFn;
}

function defaultVisibleMissionStatus(record: PersistedMissionControlRecord): string {
  if (record.controlState === 'pause_requested') return 'pausing';
  if (record.controlState === 'terminate_requested') return 'canceling';
  if (record.status === 'completed' && record.output?.outputs?.status
    && record.output.outputs.status !== 'completed') {
    const outputsStatus = record.output.outputs.status;
    if (
      outputsStatus === 'awaiting_review'
      || outputsStatus === 'awaiting_clarification'
      || outputsStatus === 'awaiting_user_input'
      || outputsStatus === 'awaiting_permission'
      || outputsStatus === 'rejected_at_phase'
    ) {
      return 'awaiting_review';
    }
    return outputsStatus === 'completed' ? 'completed' : 'incomplete';
  }
  return record.status || 'unknown';
}

export class MissionQueryClient {
  private readonly httpRequest: typeof sharedHttpRequest;
  private readonly interServiceTimeoutMs: typeof sharedInterServiceTimeoutMs;
  private readonly visibleMissionStatus: VisibleMissionStatusFn;

  constructor(deps?: MissionQueryClientDeps);
  constructor(
    httpRequest?: typeof sharedHttpRequest,
    interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs,
    visibleMissionStatus?: VisibleMissionStatusFn,
  );
  constructor(
    depsOrHttpRequest?: MissionQueryClientDeps | typeof sharedHttpRequest,
    interServiceTimeoutMsArg?: typeof sharedInterServiceTimeoutMs,
    visibleMissionStatusArg?: VisibleMissionStatusFn,
  ) {
    const deps: MissionQueryClientDeps = (
      depsOrHttpRequest
      && typeof depsOrHttpRequest === 'object'
    )
      ? depsOrHttpRequest as MissionQueryClientDeps
      : {
          httpRequest: depsOrHttpRequest as typeof sharedHttpRequest | undefined,
          interServiceTimeoutMs: interServiceTimeoutMsArg,
          visibleMissionStatus: visibleMissionStatusArg,
        };
    this.httpRequest = deps.httpRequest ?? sharedHttpRequest;
    this.interServiceTimeoutMs = deps.interServiceTimeoutMs ?? sharedInterServiceTimeoutMs;
    this.visibleMissionStatus = deps.visibleMissionStatus ?? defaultVisibleMissionStatus;
  }

  async getMissionResult(workflowId: string): Promise<WorkflowResult | null> {
    const missionKey = workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
    try {
      const persistenceUrl = process.env.ARTIFACTS_URL;
      if (persistenceUrl) {
        const response = await this.httpRequest(`${persistenceUrl}/api/artifacts/missions/${missionKey}`, { timeoutMs: this.interServiceTimeoutMs() });
        if (response.ok) {
          const data: any = await response.json();
          return {
            missionId: data.missionId || missionKey,
            status: this.visibleMissionStatus(data),
            output: data.output,
            error: data.error,
            startedAt: data.startedAt ? new Date(data.startedAt).getTime() : Date.now(),
            completedAt: data.completedAt ? new Date(data.completedAt).getTime() : undefined,
            input: data.input,
          } as WorkflowResult;
        }
      }
    } catch (error: any) {
      logger.warn({ err: error.message }, 'Failed to get mission result from persistence');
    }

    return null;
  }

  async listMissions(): Promise<Array<{ workflowId: string; status: string; missionId: string; prompt?: string; assistantId?: string; tenantId?: string; createdBy?: string; startedAt?: string; completedAt?: string }>> {
    const results: Array<{ workflowId: string; status: string; missionId: string; prompt?: string; assistantId?: string; tenantId?: string; createdBy?: string; startedAt?: string; completedAt?: string }> = [];

    try {
      const persistenceUrl = process.env.ARTIFACTS_URL;
      if (persistenceUrl) {
        const response = await this.httpRequest(`${persistenceUrl}/api/artifacts/missions`, { timeoutMs: this.interServiceTimeoutMs() });
        if (response.ok) {
          const data: any = await response.json();
          const docs = data.missions || [];
          for (const doc of docs) {
            const missionId = doc.missionId || doc.id || '';
            const workflowId = `mission-${missionId}`;
            const status = this.visibleMissionStatus(doc);
            results.push({
              workflowId,
              status,
              missionId,
              prompt: doc.input?.prompt,
              assistantId: doc.assistantId,
              ...(typeof doc.tenantId === 'string' ? { tenantId: doc.tenantId } : {}),
              ...(typeof doc.createdBy === 'string' ? { createdBy: doc.createdBy } : {}),
              startedAt: doc.startedAt,
              completedAt: doc.completedAt,
            });
          }
        }
      }
    } catch (error: any) {
      logger.warn({ err: error.message }, 'Failed to list missions from persistence');
    }

    return results;
  }
}
