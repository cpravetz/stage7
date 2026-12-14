import type { Dispatch, SetStateAction } from 'react';
import { Link } from 'react-router-dom';
import {
  groupMissionArtifactVersions,
  MissionArtifact,
  MissionArtifactVersionGroup,
} from '../../../types/missionArtifact';
import { getMissionStatusLabel, MissionRow } from '../utils/artifactHelpers';
import { MissionArtifactGroup } from './MissionArtifactGroup';

export interface MissionArtifactCardProps {
  mission: MissionRow;
  artifacts: MissionArtifact[];
  artifactGroups: MissionArtifactVersionGroup[];
  artifactLoadError?: string;
  hasArtifactFilters: boolean;
  expandedVersions: Record<string, boolean>;
  showVersionHistory: boolean;
  onExpandedVersionsChange: Dispatch<SetStateAction<Record<string, boolean>>>;
  uploadPurpose: 'workproduct' | 'deliverable';
  onUploadPurposeChange: Dispatch<SetStateAction<Record<string, 'workproduct' | 'deliverable'>>>;
  onUploadArtifactVersion: (missionId: string, artifact: MissionArtifact) => void;
  onDeleteMissionArtifact: (missionId: string, artifactId: string) => void;
  onUploadNewArtifact: (missionId: string, workflowId: string, e: React.ChangeEvent<HTMLInputElement>) => void;
}

export function MissionArtifactCard({
  mission,
  artifacts,
  artifactGroups,
  artifactLoadError,
  hasArtifactFilters,
  expandedVersions,
  showVersionHistory,
  onExpandedVersionsChange,
  uploadPurpose,
  onUploadPurposeChange,
  onUploadArtifactVersion,
  onDeleteMissionArtifact,
  onUploadNewArtifact,
}: MissionArtifactCardProps) {
  const m = mission;
  return (
    <div className="card">
      <div className="mission-start-collapsed">
        <div>
          <Link to={`/missions/${encodeURIComponent(m.workflowId)}`}>
            <strong>{m.missionId}</strong>
          </Link>
          <span className={`badge ${m.status}`} style={{ marginLeft: 8 }}>
            {getMissionStatusLabel(m.status)}
          </span>
          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            {m.prompt ? m.prompt.slice(0, 120) + (m.prompt.length > 120 ? '…' : '') : '—'}
          </div>
        </div>
        <div className="muted" style={{ fontSize: 13 }}>
          <strong style={{ color: '#f1f5f9' }}>{groupMissionArtifactVersions(artifacts).length}</strong> logical artifacts
        </div>
      </div>
      {artifacts.length === 0 ? (
        <div className="empty-state" style={{ padding: 16 }}>
          {artifactLoadError
            ? `Could not load artifacts: ${artifactLoadError}`
            : artifacts.length && hasArtifactFilters
              ? 'No artifacts match these filters.'
              : 'No artifacts produced for this mission.'}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 12 }}>
          {artifactGroups.map((group) => (
            <MissionArtifactGroup
              key={group.key}
              group={group}
              missionId={m.missionId}
              missionStatus={m.status}
              historyOpen={expandedVersions[group.key] || showVersionHistory}
              onHistoryToggle={onExpandedVersionsChange}
              onUploadArtifactVersion={onUploadArtifactVersion}
              onDeleteMissionArtifact={onDeleteMissionArtifact}
            />
          ))}
        </div>
      )}
      <div style={{ marginTop: 8 }}>
        <label style={{ fontSize: 13 }}>
          Upload artifact:
          <select
            value={uploadPurpose}
            onChange={(event) => onUploadPurposeChange((current) => ({
              ...current,
              [m.workflowId]: event.target.value as 'workproduct' | 'deliverable',
            }))}
          >
            <option value="workproduct">Workproduct</option>
            <option value="deliverable">Deliverable</option>
          </select>
          <input type="file" onChange={(e) => onUploadNewArtifact(m.missionId, m.workflowId, e)} /></label>
      </div>
    </div>
  );
}
