import type { Dispatch, SetStateAction } from 'react';
import {
  getArtifactMimeType,
  getArtifactPurpose,
  type MissionArtifact,
  type MissionArtifactVersionGroup,
} from '../../../types/missionArtifact';
import { isMissionFinished } from '../utils/artifactHelpers';
import { PreviousVersion } from './PreviousVersion';

interface MissionArtifactGroupHeaderProps {
  group: MissionArtifactVersionGroup;
  missionId: string;
  missionStatus: string;
  onUploadArtifactVersion: (missionId: string, artifact: MissionArtifact) => void;
  onDeleteMissionArtifact: (missionId: string, artifactId: string) => void;
}

export function MissionArtifactGroupHeader(props: MissionArtifactGroupHeaderProps) {
  const { group, missionId, missionStatus, onUploadArtifactVersion, onDeleteMissionArtifact } = props;
  const purpose = getArtifactPurpose(group.latest);
  return (
    <div className="artifact-header">
      <strong>{group.latest.name || group.latest.id || 'Untitled artifact'}</strong>
      <span className={`badge ${purpose}`}>
        {purpose === 'execution-outcome' ? 'Execution outcome' : purpose}
      </span>
      <span className="badge">{group.latest.version !== undefined ? `Version ${group.latest.version}` : 'Current'}</span>
      {group.latest.status && <span className={`badge ${group.latest.status}`}>{group.latest.status.replace('_', ' ')}</span>}
      <span className="muted">{getArtifactMimeType(group.latest)}</span>
      {group.latest.phaseName && <span className="muted">Phase: {group.latest.phaseName}</span>}
      {group.latest.taskTitle && <span className="muted">Task: {group.latest.taskTitle}</span>}
      {group.latest.createdAt && <time className="muted">{new Date(group.latest.createdAt).toLocaleString()}</time>}
      {purpose !== 'execution-outcome' && (
        <button type="button" onClick={() => onUploadArtifactVersion(missionId, group.latest)}>
          Upload new version
        </button>
      )}
      {isMissionFinished(missionStatus) && group.latest.id && (
        <button
          type="button"
          className="danger small"
          onClick={() => onDeleteMissionArtifact(missionId, group.latest.id!)}
          aria-label={`Delete artifact ${group.latest.id}`}
        >
          Delete
        </button>
      )}
    </div>
  );
}

interface MissionArtifactVersionHistoryProps {
  group: MissionArtifactVersionGroup;
  missionId: string;
  missionStatus: string;
  historyOpen: boolean;
  onHistoryToggle: Dispatch<SetStateAction<Record<string, boolean>>>;
  onDeleteMissionArtifact: (missionId: string, artifactId: string) => void;
}

export function MissionArtifactVersionHistory(props: MissionArtifactVersionHistoryProps) {
  const { group, missionId, missionStatus, historyOpen, onHistoryToggle, onDeleteMissionArtifact } = props;
  if (group.artifacts.length <= 1) return null;
  const oldVersions = group.artifacts.filter((artifact) => artifact !== group.latest);
  return (
    <details
      open={historyOpen}
      onToggle={(event) => onHistoryToggle((current) => ({
        ...current,
        [group.key]: (event.currentTarget as HTMLDetailsElement).open,
      }))}
      style={{ marginTop: 8 }}
    >
      <summary style={{ cursor: 'pointer' }}>
        {group.artifacts.length - 1} previous version{group.artifacts.length === 2 ? '' : 's'}
      </summary>
      {historyOpen && oldVersions.map((artifact, index) => (
        <PreviousVersion
          key={artifact.id || `${artifact.name}-${index}`}
          artifact={artifact}
          index={index}
          versionCount={group.artifacts.length}
          missionStatus={missionStatus}
          missionId={missionId}
          onDeleteMissionArtifact={onDeleteMissionArtifact}
        />
      ))}
    </details>
  );
}
