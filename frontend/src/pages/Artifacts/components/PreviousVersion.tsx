import MissionArtifactContent from '../../../components/MissionArtifactContent';
import {
  getArtifactLabel,
  type MissionArtifact,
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

export function PreviousVersion({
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
