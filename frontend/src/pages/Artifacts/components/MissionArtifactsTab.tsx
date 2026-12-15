import type { UseArtifactFiltersReturn } from '../hooks/useArtifactFilters';
import type { UseMissionArtifactsReturn } from '../hooks/useMissionArtifacts';
import { MissionArtifactFilters } from './MissionArtifactFilters';
import { MissionArtifactList, MissionArtifactSummary } from './MissionArtifactsTabParts';

export interface MissionArtifactsTabProps {
  missionArtifactsData: UseMissionArtifactsReturn;
  filters: UseArtifactFiltersReturn;
}

export function MissionArtifactsTab(props: MissionArtifactsTabProps) {
  const { missionArtifactsData, filters } = props;
  return (
    <>
      <MissionArtifactSummary missionArtifactsData={missionArtifactsData} filters={filters} />
      <MissionArtifactFilters
        artifactSearch={filters.artifactSearch}
        onArtifactSearchChange={filters.setArtifactSearch}
        missionsLoading={missionArtifactsData.missionsLoading}
        onRefresh={missionArtifactsData.loadMissionsWithArtifacts}
        purposeFilter={filters.purposeFilter}
        onPurposeFilterChange={filters.setPurposeFilter}
        statusFilter={filters.statusFilter}
        onStatusFilterChange={filters.setStatusFilter}
        typeFilter={filters.typeFilter}
        onTypeFilterChange={filters.setTypeFilter}
        showVersionHistory={filters.showVersionHistory}
        onShowVersionHistoryChange={filters.setShowVersionHistory}
      />
      <MissionArtifactList missionArtifactsData={missionArtifactsData} filters={filters} />
    </>
  );
}
