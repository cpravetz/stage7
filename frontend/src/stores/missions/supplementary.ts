import { fetchJSON } from '../../utils/api';
import { normalize, type FeedEvent, useFeedStore } from '../feedStore';
import type { MissionDetail } from './types';

export async function loadSupplementary(
  workflowId: string,
  data: MissionDetail,
  previous?: MissionDetail
): Promise<MissionDetail> {
  const missionId = data.missionId || workflowId.replace(/^mission-/, '');
  let enriched = data;

  try {
    const evtRes = await fetchJSON<{ events: unknown[] }>(
      `/api/artifacts/missions/${encodeURIComponent(missionId)}/events`
    );
    const raw = evtRes?.events || [];
    const normalized = raw
      .map((e: unknown) => normalize(e))
      .filter((e): e is FeedEvent => e !== null);
    enriched = { ...enriched, persistedEvents: normalized, eventsLoadError: undefined };
    useFeedStore.getState().addEvents(normalized);
  } catch (err) {
    enriched = {
      ...enriched,
      persistedEvents: previous?.persistedEvents,
      eventsLoadError: err instanceof Error ? err.message : 'Failed to load mission events',
    };
  }

  try {
    const plan = await fetchJSON<unknown>(
      `/api/artifacts/missions/${encodeURIComponent(missionId)}/plan`
    );
    if (plan) {
      enriched = {
        ...enriched,
        output: {
          ...(enriched.output || {}),
          plan,
        },
        planLoadError: undefined,
      };
    }
  } catch (err) {
    enriched = {
      ...enriched,
      planLoadError: err instanceof Error ? err.message : 'Failed to load mission plan',
    };
  }

  try {
    const result = await fetchJSON<{ artifacts: unknown[] }>(
      `/api/artifacts/missions/${encodeURIComponent(missionId)}/artifacts`
    );
    enriched = {
      ...enriched,
      artifacts: result.artifacts || [],
      artifactLoadError: undefined,
      planLoadError: enriched.planLoadError,
    };
  } catch (err) {
    enriched = {
      ...enriched,
      artifactLoadError: err instanceof Error ? err.message : 'Failed to load mission artifacts',
      planLoadError: enriched.planLoadError,
    };
  }

  return enriched;
}
