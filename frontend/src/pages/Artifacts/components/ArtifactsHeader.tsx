import type { ArtifactsTab } from '../utils/artifactHelpers';

export interface ArtifactsHeaderProps {
  tab: ArtifactsTab;
  onTabChange: (tab: ArtifactsTab) => void;
  totalArtifacts: number;
}

export function ArtifactsHeader({ tab, onTabChange, totalArtifacts }: ArtifactsHeaderProps) {
  return (
    <div className="mission-start-collapsed">
      <h1 style={{ margin: 0 }}>Artifacts</h1>
      <div className="entity-tabs">
        <button
          className={tab === 'mission-artifacts' ? 'tab active' : 'tab'}
          onClick={() => onTabChange('mission-artifacts')}
        >
          Mission Artifacts ({totalArtifacts})
        </button>
        <button
          className={tab === 'documents' ? 'tab active' : 'tab'}
          onClick={() => onTabChange('documents')}
        >
          Documents
        </button>
      </div>
    </div>
  );
}
