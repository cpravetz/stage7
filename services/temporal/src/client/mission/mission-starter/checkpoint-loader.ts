import { logger, Plan, PlanSchema } from '@stage7/shared';
import { MissionActivityCheckpoint, WorkflowInput } from '../../../types/workflow';
import { MissionStarterDeps } from './deps';

export async function loadRetryCheckpoint(
  deps: MissionStarterDeps,
  input: WorkflowInput,
): Promise<MissionActivityCheckpoint> {
  const plan = await loadPersistedPlan(deps, input.missionId);
  if (!plan) {
    // The mission failed before a plan was ever persisted, so there is no
    // completed work to resume and no side effect to replay. The mission
    // restarts from its original prompt and plans again. Failing here would
    // leave every planning-stage failure permanently unretryable.
    logger.warn({ missionId: input.missionId }, 'No persisted plan for mission retry; restarting from the original prompt');
    return {
      version: 1,
      completedTasks: [],
      completedPhases: [],
    };
  }
  return {
    version: 1,
    plan,
    completedTasks: input.completedTasks || [],
    completedPhases: input.completedPhases || [],
  };
}

export async function loadPersistedPlan(
  deps: MissionStarterDeps,
  missionId: string,
): Promise<Plan | undefined> {
  const persistenceUrl = process.env.ARTIFACTS_URL;
  if (!persistenceUrl) {
    throw new Error('ARTIFACTS_URL is not configured');
  }
  const response = await fetchArtifactsWithRetry(
    deps,
    `${persistenceUrl}/api/artifacts/missions/${encodeURIComponent(missionId)}/plan`,
  );
  if (response.status === 404) return undefined;
  if (!response.ok) {
    throw new Error(`Could not load persisted plan for mission ${missionId} (${response.status})`);
  }
  return PlanSchema.parse(await response.json());
}

export async function fetchArtifactsWithRetry(
  deps: MissionStarterDeps,
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<Response> {
  let lastError: Error | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await deps.httpRequest(url, { ...init, timeoutMs: deps.interServiceTimeoutMs() });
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
