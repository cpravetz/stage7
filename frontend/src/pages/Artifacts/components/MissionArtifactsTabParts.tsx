import type { UseArtifactFiltersReturn } from '../hooks/useArtifactFilters';
import type { UseMissionArtifactsReturn } from '../hooks/useMissionArtifacts';
import { MissionArtifactCard } from './MissionArtifactCard';

interface MissionArtifactSummaryProps {
  missionArtifactsData: UseMissionArtifactsReturn;
  filters: UseArtifactFiltersReturn;
}

export function MissionArtifactSummary({ missionArtifactsData, filters }: MissionArtifactSummaryProps) {
  const { missions, missionsLoadError } = missionArtifactsData;
  const {
    totalArtifacts, deliverableCount, workproductCount, executionOutcomeCount,
  } = filters;
  return (
    <>
      {missionsLoadError && <div className="error-banner">Could not load missions: {missionsLoadError}</div>}
      <div className="mission-summary" style={{ marginTop: 16 }}>
        <span><strong>{missions.length}</strong> missions</span>
        <span><strong>{totalArtifacts}</strong> logical artifacts</span>
        <span>{deliverableCount} deliverables</span>
        <span>{workproductCount} workproducts</span>
        <span>{executionOutcomeCount} execution outcomes</span>
        <span className="muted">Revisions of the same planned deliverable are grouped automatically.</span>
      </div>
    </>
  );
}

interface MissionArtifactListProps {
  missionArtifactsData: UseMissionArtifactsReturn;
  filters: UseArtifactFiltersReturn;
}

export function MissionArtifactList({ missionArtifactsData, filters }: MissionArtifactListProps) {
  const {
    missions, missionsLoading, missionArtifacts, artifactLoadErrors,
    uploadPurposes, setUploadPurposes, handleDeleteMissionArtifact,
    uploadArtifactVersion, uploadNewArtifact,
  } = missionArtifactsData;
  const {
    showVersionHistory, expandedVersions, setExpandedVersions, hasArtifactFilters,
    filteredArtifactsByMission, filteredMissions,
  } = filters;
  if (missionsLoading && missions.length === 0) {
    return <div className="loading">Loading missions and artifacts...</div>;
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {filteredMissions.map((m) => (
        <MissionArtifactCard
          key={m.workflowId}
          mission={m}
          artifacts={missionArtifacts[m.workflowId] || []}
          artifactGroups={filteredArtifactsByMission[m.workflowId] || []}
          artifactLoadError={artifactLoadErrors[m.workflowId]}
          hasArtifactFilters={hasArtifactFilters}
          expandedVersions={expandedVersions}
          showVersionHistory={showVersionHistory}
          onExpandedVersionsChange={setExpandedVersions}
          uploadPurpose={uploadPurposes[m.workflowId] || 'workproduct'}
          onUploadPurposeChange={setUploadPurposes}
          onUploadArtifactVersion={uploadArtifactVersion}
          onDeleteMissionArtifact={handleDeleteMissionArtifact}
          onUploadNewArtifact={uploadNewArtifact}
        />
      ))}
      {filteredMissions.length === 0 && (
        <div className="empty-state">
          No missions with artifacts match the current search.
        </div>
      )}
    </div>
  );
}
