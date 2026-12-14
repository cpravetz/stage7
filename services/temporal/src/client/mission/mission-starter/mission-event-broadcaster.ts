export interface MissionEventBroadcaster {
  broadcastMissionUpdate(event: Record<string, unknown>, options?: { requirePersistence?: boolean }): Promise<void>;
}
