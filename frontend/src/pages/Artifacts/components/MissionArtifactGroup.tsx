import type { Dispatch, SetStateAction } from 'react';
import MissionArtifactContent from '../../../components/MissionArtifactContent';
import {
  getArtifactLabel,
  getArtifactMimeType,
  getArtifactPurpose,
  MissionArtifact,
  MissionArtifactVersionGroup,
} from '../../../types/missionArtifact';
import { isMissionFinished } from '../utils/artifactHelpers';

interface PreviousVersionProps {
  artifact: MissionArtifact;
  index: number;
  versionCount: number;
  missionStatus: string;
  missionId: string;
  onDeleteMissionArtifact: (missionId: string, artifactId: string) => void;
}

function PreviousVersion({
  artifact,
  index,
  versionCount,
  missionStatus,
  missionId,
  onDeleteMissionArtifact,
}: PreviousVersionProps) {
  return (
    <article style={{ padding: '8px 0', borderTop: '1px solid #334155' }}>
      <div className="artifact-header">
        <strong>{artifact.name || artifact.id || 'Untitled artifact'}</strong>
        <span className="badge">{getArtifactLabel(artifact, index, versionCount)}</span>
        {artifact.status && <span className={`badge ${artifact.status}`}>{artifact.status.replace('_', ' ')}</span>}
        {artifact.createdAt && <time className="muted">{new Date(artifact.createdAt).toLocaleString()}</time>}
        {isMissionFinished(missionStatus) && artifact.id && (
          <button
            type="button"
            className="danger small"
            onClick={() => onDeleteMissionArtifact(missionId, artifact.id!)}
            aria-label={`Delete artifact ${artifact.id}`}
          >
            Delete
          </button>
        )}
      </div>
      <MissionArtifactContent artifact={artifact} />
    </article>
  );
}

export interface MissionArtifactGroupProps {
  group: MissionArtifactVersionGroup;
  missionId: string;
  missionStatus: string;
  historyOpen: boolean;
  onHistoryToggle: Dispatch<SetStateAction<Record<string, boolean>>>;
  onUploadArtifactVersion: (missionId: string, artifact: MissionArtifact) => void;
  onDeleteMissionArtifact: (missionId: string, artifactId: string) => void;
}

export function MissionArtifactGroup({
  group,
  missionId,
  missionStatus,
  historyOpen,
  onHistoryToggle,
  onUploadArtifactVersion,
  onDeleteMissionArtifact,
}: MissionArtifactGroupProps) {
  const oldVersions = group.artifacts.filter((artifact) => artifact !== group.latest);
  return (
    <section className="artifact-item produced">
      <article>
        <div className="artifact-header">
          <strong>{group.latest.name || group.latest.id || 'Untitled artifact'}</strong>
          <span className={`badge ${getArtifactPurpose(group.latest)}`}>
            {getArtifactPurpose(group.latest) === 'execution-outcome'
              ? 'Execution outcome'
              : getArtifactPurpose(group.latest)}
          </span>
          <span className="badge">{group.latest.version !== undefined ? `Version ${group.latest.version}` : 'Current'}</span>
          {group.latest.status && <span className={`badge ${group.latest.status}`}>{group.latest.status.replace('_', ' ')}</span>}
          <span className="muted">{getArtifactMimeType(group.latest)}</span>
          {group.latest.phaseName && <span className="muted">Phase: {group.latest.phaseName}</span>}
          {group.latest.taskTitle && <span className="muted">Task: {group.latest.taskTitle}</span>}
          {group.latest.createdAt && <time className="muted">{new Date(group.latest.createdAt).toLocaleString()}</time>}
          {getArtifactPurpose(group.latest) !== 'execution-outcome' && (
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
        <MissionArtifactContent artifact={group.latest} />
        {group.artifacts.length > 1 && (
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
        )}
      </article>
    </section>
  );
}
