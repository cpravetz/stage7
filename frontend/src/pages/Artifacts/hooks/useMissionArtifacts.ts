import { useState } from 'react';
import { postFormData, deleteResource, fetchJSON } from '../../../utils/api';
import {
  getArtifactLineageId,
  getArtifactPurpose,
  MissionArtifact,
} from '../../../types/missionArtifact';
import type { MissionRow } from '../utils/artifactHelpers';

export function useMissionArtifacts() {
  const [missions, setMissions] = useState<MissionRow[]>([]);
  const [missionsLoading, setMissionsLoading] = useState(false);
  const [missionArtifacts, setMissionArtifacts] = useState<Record<string, MissionArtifact[]>>({});
  const [artifactLoadErrors, setArtifactLoadErrors] = useState<Record<string, string>>({});
  const [missionsLoadError, setMissionsLoadError] = useState<string | null>(null);
  const [uploadPurposes, setUploadPurposes] = useState<Record<string, 'workproduct' | 'deliverable'>>({});

  const loadMissionsWithArtifacts = async () => {
    setMissionsLoading(true);
    setMissionsLoadError(null);
    try {
      const data = await fetchJSON<{ missions: MissionRow[] }>('/api/temporal/missions');
      const list = (data.missions || []).slice().sort((a, b) => {
        const aT = a.completedAt || a.startedAt || '';
        const bT = b.completedAt || b.startedAt || '';
        return bT.localeCompare(aT);
      });
      setMissions(list);
      const results = await Promise.all(
        list.map(async (m) => {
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
        })
      );
      const map: Record<string, MissionArtifact[]> = {};
      const errors: Record<string, string> = {};
      for (const [key, artifacts, error] of results) {
        map[key] = artifacts;
        if (error) errors[key] = error;
      }
      setMissionArtifacts(map);
      setArtifactLoadErrors(errors);
    } catch (error) {
      setMissionsLoadError(error instanceof Error ? error.message : 'Failed to load missions');
      setMissions([]);
      setMissionArtifacts({});
      setArtifactLoadErrors({});
    } finally {
      setMissionsLoading(false);
    }
  };

  const handleDeleteMissionArtifact = async (missionId: string, artifactId: string) => {
    if (!window.confirm(`Delete artifact ${artifactId}?`)) return;
    try {
      await deleteResource(`/api/artifacts/missions/${encodeURIComponent(missionId)}/artifacts/${encodeURIComponent(artifactId)}`);
      await loadMissionsWithArtifacts();
    } catch (error) {
      window.alert(error instanceof Error ? error.message : 'Failed to delete artifact');
    }
  };

  const uploadArtifactVersion = async (missionId: string, artifact: MissionArtifact) => {
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.onchange = async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      try {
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
        await postFormData(`/api/artifacts/missions/${encodeURIComponent(missionId)}/artifacts`, body);
        await loadMissionsWithArtifacts();
      } catch (error) {
        window.alert(error instanceof Error ? error.message : 'Upload failed');
      }
    };
    fileInput.click();
  };

  const uploadNewArtifact = async (
    missionId: string,
    workflowId: string,
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const body = new FormData();
    body.append('file', file);
    const purpose = uploadPurposes[workflowId] || 'workproduct';
    body.append('purpose', purpose);
    body.append('isDeliverable', String(purpose === 'deliverable'));
    body.append('status', 'draft');
    try {
      await postFormData(`/api/artifacts/missions/${encodeURIComponent(missionId)}/artifacts`, body);
      await loadMissionsWithArtifacts();
    } catch (err) {
      window.alert(err instanceof Error ? err.message : 'Upload failed');
    }
  };

  return {
    missions,
    missionsLoading,
    missionArtifacts,
    artifactLoadErrors,
    missionsLoadError,
    uploadPurposes,
    setUploadPurposes,
    loadMissionsWithArtifacts,
    handleDeleteMissionArtifact,
    uploadArtifactVersion,
    uploadNewArtifact,
  };
}

export type UseMissionArtifactsReturn = ReturnType<typeof useMissionArtifacts>;
