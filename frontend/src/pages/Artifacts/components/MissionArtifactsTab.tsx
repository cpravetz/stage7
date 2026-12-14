import type { UseArtifactFiltersReturn } from '../hooks/useArtifactFilters';
import type { UseMissionArtifactsReturn } from '../hooks/useMissionArtifacts';
import { MissionArtifactFilters } from './MissionArtifactFilters';
import { MissionArtifactCard } from './MissionArtifactCard';

export interface MissionArtifactsTabProps {
  missionArtifactsData: UseMissionArtifactsReturn;
  filters: UseArtifactFiltersReturn;
}

export function MissionArtifactsTab({ missionArtifactsData, filters }: MissionArtifactsTabProps) {
  const {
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
  } = missionArtifactsData;
  const {
    artifactSearch,
    setArtifactSearch,
    purposeFilter,
    setPurposeFilter,
    statusFilter,
    setStatusFilter,
    typeFilter,
    setTypeFilter,
    showVersionHistory,
    setShowVersionHistory,
    expandedVersions,
    setExpandedVersions,
    totalArtifacts,
    deliverableCount,
    workproductCount,
    executionOutcomeCount,
    hasArtifactFilters,
    filteredArtifactsByMission,
    filteredMissions,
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

      <MissionArtifactFilters
        artifactSearch={artifactSearch}
        onArtifactSearchChange={setArtifactSearch}
        missionsLoading={missionsLoading}
        onRefresh={loadMissionsWithArtifacts}
        purposeFilter={purposeFilter}
        onPurposeFilterChange={setPurposeFilter}
        statusFilter={statusFilter}
        onStatusFilterChange={setStatusFilter}
        typeFilter={typeFilter}
        onTypeFilterChange={setTypeFilter}
        showVersionHistory={showVersionHistory}
        onShowVersionHistoryChange={setShowVersionHistory}
      />

      {missionsLoading && missions.length === 0 ? (
        <div className="loading">Loading missions and artifacts...</div>
      ) : (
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
      )}
    </>
  );
}
