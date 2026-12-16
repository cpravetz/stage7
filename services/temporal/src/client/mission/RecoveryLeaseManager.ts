import { randomUUID } from 'node:crypto';
import { logger, httpRequest, interServiceTimeoutMs } from '@stage7/shared';

const DIRECT_RECOVERY_LEASE_DURATION_MS = 90_000;
const DIRECT_RECOVERY_LEASE_RENEWAL_MS = 30_000;

export class RecoveryLeaseManager {
  private readonly recoveryLeaseOwnerId: string;
  private readonly recoveryLeaseRenewals = new Map<string, NodeJS.Timeout>();

  constructor(recoveryLeaseOwnerId?: string) {
    this.recoveryLeaseOwnerId = recoveryLeaseOwnerId || randomUUID();
  }

  async claimDirectRecoveryLease(missionId: string): Promise<boolean | null> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      logger.warn({ missionId }, 'ARTIFACTS_URL is not set; direct mission recovery is process-local only');
      return null;
    }

    const result = await this.updateDirectRecoveryLease(persistenceUrl, missionId, 'claim');
    if (typeof result.claimed !== 'boolean') {
      throw new Error('Artifacts returned an invalid direct mission lease claim response');
    }
    return result.claimed;
  }

  startRecoveryLeaseRenewal(missionId: string): void {
    this.stopRecoveryLeaseRenewal(missionId);
    const timer = setInterval(() => {
      const persistenceUrl = process.env.ARTIFACTS_URL;
      if (!persistenceUrl) return;
      void this.updateDirectRecoveryLease(persistenceUrl, missionId, 'renew').then((result) => {
        if (result.renewed !== true) {
          logger.error({ missionId }, 'Direct mission recovery lease was lost');
          this.stopRecoveryLeaseRenewal(missionId);
        }
      }).catch((error: unknown) => {
        logger.error({
          missionId,
          error: error instanceof Error ? error.message : String(error),
        }, 'Failed to renew direct mission recovery lease');
      });
    }, DIRECT_RECOVERY_LEASE_RENEWAL_MS);
    timer.unref();
    this.recoveryLeaseRenewals.set(missionId, timer);
  }

  stopRecoveryLeaseRenewal(missionId: string): void {
    const timer = this.recoveryLeaseRenewals.get(missionId);
    if (timer) clearInterval(timer);
    this.recoveryLeaseRenewals.delete(missionId);
  }

  async releaseDirectRecoveryLease(missionId: string): Promise<void> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) return;
    try {
      const result = await this.updateDirectRecoveryLease(persistenceUrl, missionId, 'release');
      if (result.released !== true) {
        logger.warn({ missionId }, 'Direct mission recovery lease was not released by its owner');
      }
    } catch (error) {
      logger.error({
        missionId,
        error: error instanceof Error ? error.message : String(error),
      }, 'Failed to release direct mission recovery lease; it will expire');
    }
  }

  private async updateDirectRecoveryLease(
    persistenceUrl: string,
    missionId: string,
    action: 'claim' | 'renew' | 'release',
  ): Promise<Record<string, unknown>> {
    const response = await this.fetchArtifactsWithRetry(
      `${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}/recovery-lease`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          ownerId: this.recoveryLeaseOwnerId,
          ...(action === 'release' ? {} : { leaseDurationMs: DIRECT_RECOVERY_LEASE_DURATION_MS }),
        }),
      },
    );
    if (!response.ok) {
      throw new Error(`Artifacts rejected direct mission lease ${action} (${response.status})`);
    }
    const result = await response.json();
    if (!result || typeof result !== 'object') {
      throw new Error('Artifacts returned an invalid direct mission lease response');
    }
    return result as Record<string, unknown>;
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
