import { deleteResource, fetchJSON, postFormData } from '../../../utils/api';
import {
  getArtifactLineageId,
  getArtifactPurpose,
  type MissionArtifact,
} from '../../../types/missionArtifact';
import type { MissionRow } from './artifactHelpers';

export function sortMissions(missions: MissionRow[]) {
  return missions.slice().sort((a, b) => {
    const aT = a.completedAt || a.startedAt || '';
    const bT = b.completedAt || b.startedAt || '';
    return bT.localeCompare(aT);
  });
}

async function fetchMissionArtifacts(m: MissionRow) {
  try {
    const res = await fetchJSON<{ artifacts: MissionArtifact[] }>(
      `/api/artifacts/missions/${encodeURIComponent(m.missionId)}/artifacts`,
    );
    return [m.workflowId, (res.artifacts || []).filter((artifact) =>
      String(artifact?.name || artifact?.id || '').toLowerCase() !== 'system-action-receipts.json',
    ), null] as const;
  } catch (error) {
    return [
      m.workflowId,
      [] as MissionArtifact[],
      error instanceof Error ? error.message : 'Failed to load mission artifacts',
    ] as const;
  }
}

export async function fetchMissionsWithArtifacts(onMissionsLoaded?: (list: MissionRow[]) => void) {
  const data = await fetchJSON<{ missions: MissionRow[] }>('/api/temporal/missions');
  const list = sortMissions(data.missions || []);
  onMissionsLoaded?.(list);
  const results = await Promise.all(list.map(fetchMissionArtifacts));
  const map: Record<string, MissionArtifact[]> = {};
  const errors: Record<string, string> = {};
  for (const [key, artifacts, error] of results) {
    map[key] = artifacts;
    if (error) errors[key] = error;
  }
  return { list, map, errors };
}

export async function deleteMissionArtifact(missionId: string, artifactId: string, reload: () => Promise<void>) {
  if (!window.confirm(`Delete artifact ${artifactId}?`)) return;
  try {
    await deleteResource(`/api/artifacts/missions/${encodeURIComponent(missionId)}/artifacts/${encodeURIComponent(artifactId)}`);
    await reload();
  } catch (error) {
    window.alert(error instanceof Error ? error.message : 'Failed to delete artifact');
  }
}

export function buildVersionFormData(file: File, artifact: MissionArtifact) {
  const body = new FormData();
  body.append('file', file);
  body.append('purpose', getArtifactPurpose(artifact));
  body.append('isDeliverable', String(getArtifactPurpose(artifact) === 'deliverable'));
  body.append('status', 'draft');
  const artifactId = getArtifactLineageId(artifact) || artifact.id;
  if (artifactId) body.append('artifactId', artifactId);
  if (artifact.id) body.append('versionOf', artifact.id);
  if (artifact.version !== undefined && Number.isFinite(Number(artifact.version))) {
    body.append('version', String(Number(artifact.version) + 1));
  }
  if (artifact.phaseId) body.append('phaseId', artifact.phaseId);
  if (artifact.taskId) body.append('taskId', artifact.taskId);
  return body;
}

export async function uploadVersionFile(
  missionId: string,
  artifact: MissionArtifact,
  file: File,
  reload: () => Promise<void>,
) {
  try {
    const body = buildVersionFormData(file, artifact);
    await postFormData(`/api/artifacts/missions/${encodeURIComponent(missionId)}/artifacts`, body);
    await reload();
  } catch (error) {
    window.alert(error instanceof Error ? error.message : 'Upload failed');
  }
}

export function buildNewArtifactFormData(file: File, purpose: string) {
  const body = new FormData();
  body.append('file', file);
  body.append('purpose', purpose);
  body.append('isDeliverable', String(purpose === 'deliverable'));
  body.append('status', 'draft');
  return body;
}

export async function uploadNewArtifactFile(
  missionId: string,
  file: File,
  purpose: string,
  reload: () => Promise<void>,
) {
  const body = buildNewArtifactFormData(file, purpose);
  try {
    await postFormData(`/api/artifacts/missions/${encodeURIComponent(missionId)}/artifacts`, body);
    await reload();
  } catch (error) {
    window.alert(error instanceof Error ? error.message : 'Upload failed');
  }
}
