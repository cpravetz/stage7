import type { BrainLogEntry } from '../BrainService';
import { httpRequest, interServiceTimeoutMs } from '@stage7/shared';
import { logger } from '../../utils/logger';

export const MAX_LOG_ENTRIES = 200;

export class BrainLogService {
  private brainLog: BrainLogEntry[] = [];

  private getArtifactsUrl(): string {
    return process.env.ARTIFACTS_URL || process.env.PERSISTENCE_URL || 'http://artifacts:4200';
  }

  addLog(entry: Omit<BrainLogEntry, 'timestamp'>): void {
    const logEntry = { timestamp: new Date().toISOString(), ...entry };
    this.brainLog.unshift(logEntry);
    if (this.brainLog.length > MAX_LOG_ENTRIES) {
      this.brainLog = this.brainLog.slice(0, MAX_LOG_ENTRIES);
    }
    this.saveBrainLog(logEntry).catch((e) => logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'Failed to persist brain log'));
  }

  async loadBrainLog(): Promise<void> {
    try {
      const persistenceUrl = this.getArtifactsUrl();
      const res = await httpRequest(`${persistenceUrl}/api/artifacts/brain/logs`, { method: 'GET', timeoutMs: interServiceTimeoutMs() });
      if (!res.ok) return;
      const result = await res.json() as { entries?: BrainLogEntry[] };
      if (Array.isArray(result.entries)) {
        this.brainLog = result.entries.slice(0, MAX_LOG_ENTRIES);
      }
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to load brain log from artifacts');
    }
  }

  async saveBrainLog(entry: BrainLogEntry): Promise<void> {
    try {
      const persistenceUrl = this.getArtifactsUrl();
      const response = await httpRequest(`${persistenceUrl}/api/artifacts/brain/logs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(entry),
        timeoutMs: interServiceTimeoutMs(),
      });
      if (!response.ok) {
        const details = await response.text();
        throw new Error(`Artifacts returned HTTP ${response.status}: ${details.slice(0, 300)}`);
      }
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Failed to save brain log to artifacts');
    }
  }

  getLogs(): BrainLogEntry[] {
    return this.brainLog;
  }
}
