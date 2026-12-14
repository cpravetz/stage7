import { useEffect, useState } from 'react';
import { ArtifactsHeader } from './Artifacts/components/ArtifactsHeader';
import { DocumentsTab } from './Artifacts/components/DocumentsTab';
import { MissionArtifactsTab } from './Artifacts/components/MissionArtifactsTab';
import { useArtifactFilters } from './Artifacts/hooks/useArtifactFilters';
import { useDocuments } from './Artifacts/hooks/useDocuments';
import { useMissionArtifacts } from './Artifacts/hooks/useMissionArtifacts';
import type { ArtifactsTab } from './Artifacts/utils/artifactHelpers';

const Persistence = () => {
  const [tab, setTab] = useState<ArtifactsTab>('mission-artifacts');

  const documentsData = useDocuments();
  const { loadDocuments, collection } = documentsData;

  const missionArtifactsData = useMissionArtifacts();
  const {
    missions,
    missionArtifacts,
    artifactLoadErrors,
    loadMissionsWithArtifacts,
  } = missionArtifactsData;

  const filters = useArtifactFilters(missions, missionArtifacts, artifactLoadErrors);
  const { totalArtifacts } = filters;

  useEffect(() => {
    if (tab === 'documents') loadDocuments();
    if (tab === 'mission-artifacts') loadMissionsWithArtifacts();
  }, [tab, collection]);

  return (
    <div className="page">
      <ArtifactsHeader tab={tab} onTabChange={setTab} totalArtifacts={totalArtifacts} />

      {tab === 'mission-artifacts' && (
        <MissionArtifactsTab missionArtifactsData={missionArtifactsData} filters={filters} />
      )}

      {tab === 'documents' && (
        <DocumentsTab documentsData={documentsData} />
      )}
    </div>
  );
};

export default Persistence;
