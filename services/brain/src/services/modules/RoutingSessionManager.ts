export const MODEL_ROUTING_SESSION_TTL_MS = 60 * 60 * 1000;
export const MAX_MODEL_ROUTING_SESSIONS = 1000;

export interface ModelRoutingSession {
  attemptedModelIds: Set<string>;
  updatedAt: number;
}

export class RoutingSessionManager {
  private modelRoutingSessions: Map<string, ModelRoutingSession> = new Map();

  getRoutingSession(sessionId: string): ModelRoutingSession {
    const now = Date.now();
    for (const [key, session] of this.modelRoutingSessions) {
      if (now - session.updatedAt > MODEL_ROUTING_SESSION_TTL_MS) {
        this.modelRoutingSessions.delete(key);
      }
    }

    let session = this.modelRoutingSessions.get(sessionId);
    if (!session) {
      if (this.modelRoutingSessions.size >= MAX_MODEL_ROUTING_SESSIONS) {
        const oldest = Array.from(this.modelRoutingSessions.entries())
          .sort((left, right) => left[1].updatedAt - right[1].updatedAt)[0];
        if (oldest) this.modelRoutingSessions.delete(oldest[0]);
      }
      session = { attemptedModelIds: new Set(), updatedAt: now };
      this.modelRoutingSessions.set(sessionId, session);
    }
    session.updatedAt = now;
    return session;
  }

  recordRoutingSessionAttempts(sessionId: string | undefined, modelIds: Iterable<string>): void {
    if (!sessionId) return;
    const session = this.getRoutingSession(sessionId);
    for (const modelId of modelIds) session.attemptedModelIds.add(modelId);
  }

  recordAttemptedModel(sessionId: string, routingKey: string): void {
    const session = this.getRoutingSession(sessionId);
    session.attemptedModelIds.add(routingKey);
  }
}
