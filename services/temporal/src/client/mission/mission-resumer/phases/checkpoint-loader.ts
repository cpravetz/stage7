import { MissionActivityCheckpoint, MissionPendingInteraction } from '../../../../types/workflow';
import { Plan, PlanSchema } from '@stage7/shared';
import { getMissionResumeProgress } from '../../../../recovery/missionProgress';
import { httpRequest as sharedHttpRequest, interServiceTimeoutMs as sharedInterServiceTimeoutMs } from '@stage7/shared';

export interface CheckpointLoaderDeps {
  httpRequest?: typeof sharedHttpRequest;
  interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs;
}

export function createCheckpointLoader(deps: CheckpointLoaderDeps = {}) {
  const httpRequest = deps.httpRequest ?? sharedHttpRequest;
  const interServiceTimeout = deps.interServiceTimeoutMs ?? sharedInterServiceTimeoutMs;

  async function fetchArtifactsWithRetry(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<Response> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const response = await httpRequest(url, { ...init, timeoutMs: interServiceTimeout() });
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

  async function loadPersistedPlan(missionId: string): Promise<Plan | undefined> {
    const persistenceUrl = process.env.ARTIFACTS_URL;
    if (!persistenceUrl) {
      throw new Error('ARTIFACTS_URL is not configured');
    }
    const response = await fetchArtifactsWithRetry(
      `${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}/plan`,
    );
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(`Could not load persisted plan for mission ${missionId} (${response.status})`);
    }
    return PlanSchema.parse(await response.json());
  }

  async function loadPersistedCheckpoint(
    missionId: string,
    pendingInteraction?: MissionPendingInteraction,
  ): Promise<MissionActivityCheckpoint | undefined> {
    const plan = await loadPersistedPlan(missionId);
    if (!plan) return undefined;
    return {
      ...getMissionResumeProgress(plan).checkpoint,
      ...(pendingInteraction ? { pendingInteraction } : {}),
    };
  }

  return {
    loadPersistedPlan,
    loadPersistedCheckpoint,
    fetchArtifactsWithRetry,
  };
}

export type LoadPersistedCheckpointFn = (
  missionId: string,
  pendingInteraction?: MissionPendingInteraction,
) => Promise<MissionActivityCheckpoint | undefined>;
