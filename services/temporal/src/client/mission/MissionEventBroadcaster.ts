import {
  logger,
  httpRequest as sharedHttpRequest,
  interServiceTimeoutMs as sharedInterServiceTimeoutMs,
} from '@stage7/shared';

export interface MissionEventBroadcasterDeps {
  httpRequest?: typeof sharedHttpRequest;
  interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs;
}

export class MissionEventBroadcaster {
  private readonly httpRequest: typeof sharedHttpRequest;
  private readonly interServiceTimeoutMs: typeof sharedInterServiceTimeoutMs;

  constructor(deps?: MissionEventBroadcasterDeps);
  constructor(
    httpRequest?: typeof sharedHttpRequest,
    interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs,
  );
  constructor(
    depsOrHttpRequest?: MissionEventBroadcasterDeps | typeof sharedHttpRequest,
    interServiceTimeoutMsArg?: typeof sharedInterServiceTimeoutMs,
  ) {
    const deps: MissionEventBroadcasterDeps = (
      depsOrHttpRequest
      && typeof depsOrHttpRequest === 'object'
    )
      ? depsOrHttpRequest as MissionEventBroadcasterDeps
      : {
          httpRequest: depsOrHttpRequest as typeof sharedHttpRequest | undefined,
          interServiceTimeoutMs: interServiceTimeoutMsArg,
        };
    this.httpRequest = deps.httpRequest ?? sharedHttpRequest;
    this.interServiceTimeoutMs = deps.interServiceTimeoutMs ?? sharedInterServiceTimeoutMs;
  }

  async appendMissionEvent(missionId: string, event: { type: string; timestamp?: number; data?: Record<string, unknown>; [key: string]: unknown }): Promise<any> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      logger.warn('ARTIFACTS_URL not set, skipping event append');
      return;
    }
    try {
      const response = await this.httpRequest(`${persistenceUrl}/api/artifacts/missions/${missionId}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...event,
          missionId,
          timestamp: event.timestamp || Date.now(),
          data: event.data || {},
        }),
        timeoutMs: this.interServiceTimeoutMs(),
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
  async broadcastMissionUpdate(event: Record<string, unknown>, options?: { requirePersistence?: boolean }): Promise<void> {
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
      await this.httpRequest(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
        timeoutMs: this.interServiceTimeoutMs(),
      });
      logger.debug({ event: event.type, missionId }, 'Broadcast mission event');
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'Failed to broadcast mission event');
    }
  }
}
