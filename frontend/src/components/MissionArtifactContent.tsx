import type { MissionArtifact } from '../types/missionArtifact';
import { ArtifactActions, ArtifactPreview } from './MissionArtifactContent/ArtifactPreview';
import { useArtifactResource } from './MissionArtifactContent/useArtifactResource';

interface MissionArtifactContentProps {
  artifact: MissionArtifact;
}

export default function MissionArtifactContent({ artifact }: MissionArtifactContentProps) {
  const { mimeType, isText, previewText, resourceError, resourceUrl } = useArtifactResource(artifact);
  const fileName = artifact.name || artifact.id || 'artifact';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {resourceError && <div className="error-banner">Could not preview this file: {resourceError}</div>}
      <ArtifactPreview
        mimeType={mimeType}
        isText={isText}
        previewText={previewText}
        resourceUrl={resourceUrl}
        fileName={fileName}
      />
      <ArtifactActions resourceUrl={resourceUrl} mimeType={mimeType} fileName={fileName} />
    </div>
  );
}
