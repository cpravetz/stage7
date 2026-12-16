import { logger, httpRequest, interServiceTimeoutMs } from '@stage7/shared';
import { MissionPendingInteraction, WorkflowInput } from '../../types/workflow';
import { MissionTerminationRequestedError } from '../../types/missionControl';

export const DIRECT_MISSION_CONTROL_POLL_MS = 2000;

export interface PersistedMissionControlRecord {
  missionId?: string;
  status?: string;
  controlState?: 'running' | 'pause_requested' | 'paused' | 'terminate_requested' | 'terminated';
  pendingDeletion?: boolean;
  input?: WorkflowInput;
  output?: { outputs?: { status?: string; pendingInteraction?: MissionPendingInteraction } };
}

export interface MissionPersistenceDeps {
  broadcastMissionUpdate?: (event: Record<string, unknown>, options?: { requirePersistence?: boolean }) => Promise<void>;
}

export class MissionPersistence {
  private readonly deps: MissionPersistenceDeps;

  constructor(deps: MissionPersistenceDeps = {}) {
    this.deps = deps;
  }

  async isPersistedScheduledOccurrence(input: WorkflowInput): Promise<boolean> {
    const scheduleId = input.metadata?.scheduleId;
    const scheduledFor = input.metadata?.scheduledFor;
    if (typeof scheduleId !== 'string' || typeof scheduledFor !== 'string') {
      throw new Error('Scheduled missions require scheduleId and scheduledFor metadata');
    }
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      throw new Error('Scheduled missions require ARTIFACTS_URL for durable idempotency');
    }
    const response = await this.fetchArtifactsWithRetry(
      `${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(input.missionId)}`,
    );
    if (response.status === 404) return false;
    if (!response.ok) {
      throw new Error(`Could not check scheduled mission idempotency (${response.status})`);
    }
    const existing = await response.json() as {
      missionId?: unknown;
      input?: { metadata?: Record<string, unknown> };
    };
    return existing.missionId === input.missionId
      && existing.input?.metadata?.scheduled === true
      && existing.input.metadata.scheduleId === scheduleId
      && existing.input.metadata.scheduledFor === scheduledFor;
  }

  async getPersistedMissionControlRecord(missionId: string): Promise<PersistedMissionControlRecord | null> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      throw new Error('Mission controls require ARTIFACTS_URL');
    }
    const response = await httpRequest(`${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}`, { timeoutMs: interServiceTimeoutMs() });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`Could not load mission control state (${response.status})`);
    }
    const record = await response.json() as unknown;
    if (!record || typeof record !== 'object') {
      throw new Error('Artifacts returned an invalid mission control record');
    }
    return record as PersistedMissionControlRecord;
  }

  async updatePersistedMissionControl(
    missionId: string,
    status: string,
    controlState: NonNullable<PersistedMissionControlRecord['controlState']>,
    input?: WorkflowInput,
    output?: PersistedMissionControlRecord['output'],
  ): Promise<void> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      throw new Error('Mission controls require ARTIFACTS_URL');
    }
    const response = await httpRequest(`${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status,
        controlState,
        ...(input ? { input } : {}),
        ...(output ? { output } : {}),
        updatedAt: Date.now(),
      }),
      timeoutMs: interServiceTimeoutMs(),
    });
    if (!response.ok) {
      const details = (await response.text()).slice(0, 500);
      throw new Error(`Could not update mission control state (${response.status}): ${details}`);
    }
  }

  async awaitDirectMissionControl(missionId: string): Promise<void> {
    if (!process.env.ARTIFACTS_URL) return;
    let record = await this.getPersistedMissionControlRecord(missionId);
    if (!record) throw new Error(`Mission ${missionId} disappeared during execution`);

    if (
      record.status === 'canceled'
      || record.controlState === 'terminate_requested'
      || record.controlState === 'terminated'
    ) {
      throw new MissionTerminationRequestedError();
    }
    if (record.controlState !== 'pause_requested' && record.controlState !== 'paused' && record.status !== 'paused') {
      return;
    }

    if (record.status !== 'paused' || record.controlState !== 'paused') {
      await this.updatePersistedMissionControl(missionId, 'paused', 'paused');
      await this.broadcastMissionUpdate({
        type: 'mission_paused',
        missionId,
        workflowId: `mission-${missionId}`,
        status: 'paused',
        timestamp: Date.now(),
      });
    }

    while (true) {
      await new Promise((resolve) => setTimeout(resolve, DIRECT_MISSION_CONTROL_POLL_MS));
      record = await this.getPersistedMissionControlRecord(missionId);
      if (!record) throw new Error(`Mission ${missionId} disappeared while paused`);
      if (
        record.status === 'canceled'
        || record.controlState === 'terminate_requested'
        || record.controlState === 'terminated'
      ) {
        throw new MissionTerminationRequestedError();
      }
      if (record.status === 'running' && record.controlState === 'running') break;
    }

    await this.broadcastMissionUpdate({
      type: 'mission_resumed',
      missionId,
      workflowId: `mission-${missionId}`,
      status: 'running',
      timestamp: Date.now(),
    });
  }

  /**
   * Persists a mission state to the persistence service.
   * Uses POST (upsert) — the persistence store replaces existing state by missionId.
   */
  async persistMissionState(state: {
    missionId: string;
    tenantId: string;
    assistantId: string;
    status: string;
    controlState?: PersistedMissionControlRecord['controlState'];
    pendingDeletion?: boolean;
    currentStep: number;
    totalSteps: number;
    history: Array<{
      step: number;
       status: 'pending' | 'running' | 'completed' | 'failed' | 'canceled' | 'awaiting_review' | 'incomplete';
      startedAt?: number;
      completedAt?: number;
      result?: unknown;
      error?: string;
    }>;
    input: WorkflowInput;
    output?: unknown;
    error?: string;
    startedAt: number;
    completedAt?: number;
    createdAt?: number;
    updatedAt?: number;
  }): Promise<void> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      logger.warn('ARTIFACTS_URL not set, skipping state persistence');
      return;
    }

    const response = await httpRequest(`${persistenceUrl}/api/artifacts/missions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        missionId: state.missionId,
        tenantId: state.tenantId || '',
        assistantId: state.assistantId || '',
        // The creator rides on the persisted record so scoped reads can filter
        // by owner (multi-tenancy); undefined for a service-dispatched mission.
        ...(state.input && typeof state.input === 'object' && (state.input as { createdBy?: unknown }).createdBy
          ? { createdBy: (state.input as { createdBy: unknown }).createdBy }
          : {}),
        status: state.status,
        controlState: state.controlState,
        pendingDeletion: state.pendingDeletion,
        currentStep: state.currentStep,
        totalSteps: state.totalSteps,
        history: state.history,
        input: state.input,
        output: state.output,
        error: state.error,
        startedAt: state.startedAt,
        completedAt: state.completedAt,
        createdAt: state.createdAt,
        updatedAt: state.updatedAt,
      }),
      timeoutMs: interServiceTimeoutMs(),
    });
    if (!response.ok) {
      const details = (await response.text()).slice(0, 500);
      throw new Error(`Could not persist mission state (${response.status}): ${details}`);
    }
    logger.debug({ missionId: state.missionId, status: state.status }, 'Mission state persisted');
  }

  private async appendMissionEvent(missionId: string, event: { type: string; timestamp?: number; data?: Record<string, unknown>; [key: string]: unknown }): Promise<any> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      logger.warn('ARTIFACTS_URL not set, skipping event append');
      return;
    }
    try {
      const response = await httpRequest(`${persistenceUrl}/api/artifacts/missions/${missionId}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...event,
          missionId,
          timestamp: event.timestamp || Date.now(),
          data: event.data || {},
        }),
        timeoutMs: interServiceTimeoutMs(),
      });
      if (response.ok) {
        try { return await response.json(); } catch { return null; }
      }
      return null;
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'Failed to append mission event');
      return null;
    }
  }

  /**
   * Broadcasts a mission event to WebSocket clients subscribed to the mission via the gateway.
   */
  private async broadcastMissionUpdate(event: Record<string, unknown>, options?: { requirePersistence?: boolean }): Promise<void> {
    if (this.deps.broadcastMissionUpdate) {
      return this.deps.broadcastMissionUpdate(event, options);
    }
    // Persist event to artifacts service
    const missionId = event.missionId as string | undefined;
    if (missionId) {
      // The mission output is persisted as the mission state, so it is not
      // repeated in the event. Everything else, including the failure reason,
      // is persisted so a reloaded mission still explains what happened.
      const { output: _output, ...rest } = event;
      const persisted: any = await this.appendMissionEvent(missionId, {
        ...rest,
        type: event.type as string,
        timestamp: (event.timestamp as number) || Date.now(),
        data: (event.data as Record<string, unknown>) || {},
      });
      if (options?.requirePersistence && !persisted) {
        throw new Error('Could not persist the mission message in Artifacts');
      }
      if (persisted && persisted.id) {
        event = { ...persisted, ...(event.output !== undefined ? { output: event.output } : {}) };
      }
      else if (options?.requirePersistence) {
        throw new Error('Cannot persist a mission message without a mission ID');
      }
    }

    // Broadcast to WebSocket clients via gateway
    const gatewayUrl = process.env.GATEWAY_URL;
    if (!gatewayUrl) {
      logger.debug('GATEWAY_URL not set, skipping broadcast');
      return;
    }

    let endpoint = `${gatewayUrl}/api/gateway/broadcast`;

    if (missionId) {
      endpoint = `${gatewayUrl}/api/gateway/broadcast/mission/${missionId}`;
    } else {
      logger.warn({ event: event.type }, 'Missing missionId in event, falling back to general broadcast');
    }

    try {
      await httpRequest(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
        timeoutMs: interServiceTimeoutMs(),
      });
      logger.debug({ event: event.type, missionId }, 'Broadcast mission event');
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'Failed to broadcast mission event');
    }
  }

  private async fetchArtifactsWithRetry(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<Response> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const response = await httpRequest(url, { ...init, timeoutMs: interServiceTimeoutMs() });
        if (response.status < 500 || attempt === 4) return response;
        lastError = new Error(`Artifacts returned HTTP ${response.status}`);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === 4) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
    }
    throw new Error(`Artifacts request failed after retries: ${lastError?.message || url}`);
  }
}
