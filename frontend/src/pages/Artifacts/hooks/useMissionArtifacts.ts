import { useState } from 'react';
import type { MissionArtifact } from '../../../types/missionArtifact';
import type { MissionRow } from '../utils/artifactHelpers';
import {
  deleteMissionArtifact,
  fetchMissionsWithArtifacts,
  uploadNewArtifactFile,
  uploadVersionFile,
} from '../utils/missionArtifacts';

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
      const { map, errors } = await fetchMissionsWithArtifacts(setMissions);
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
  const handleDeleteMissionArtifact = async (missionId: string, artifactId: string) =>
    deleteMissionArtifact(missionId, artifactId, loadMissionsWithArtifacts);
  const uploadArtifactVersion = async (missionId: string, artifact: MissionArtifact) => {
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.onchange = async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      await uploadVersionFile(missionId, artifact, file, loadMissionsWithArtifacts);
    };
    fileInput.click();
  };
  const uploadNewArtifact = async (missionId: string, workflowId: string, e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const purpose = uploadPurposes[workflowId] || 'workproduct';
    await uploadNewArtifactFile(missionId, file, purpose, loadMissionsWithArtifacts);
  };
  return {
    missions, missionsLoading, missionArtifacts, artifactLoadErrors, missionsLoadError,
    uploadPurposes, setUploadPurposes, loadMissionsWithArtifacts,
    handleDeleteMissionArtifact, uploadArtifactVersion, uploadNewArtifact,
  };
}

export type UseMissionArtifactsReturn = ReturnType<typeof useMissionArtifacts>;
