import type { Dispatch, SetStateAction } from 'react';
import type { ArtifactPurposeFilter, ArtifactTypeFilter } from '../utils/artifactHelpers';
import { MissionArtifactFilterControls, MissionArtifactSearchBar } from './MissionArtifactFilterParts';

export interface MissionArtifactFiltersProps {
  artifactSearch: string;
  onArtifactSearchChange: (value: string) => void;
  missionsLoading: boolean;
  onRefresh: () => void;
  purposeFilter: ArtifactPurposeFilter;
  onPurposeFilterChange: Dispatch<SetStateAction<ArtifactPurposeFilter>>;
  statusFilter: string;
  onStatusFilterChange: Dispatch<SetStateAction<string>>;
  typeFilter: ArtifactTypeFilter;
  onTypeFilterChange: Dispatch<SetStateAction<ArtifactTypeFilter>>;
  showVersionHistory: boolean;
  onShowVersionHistoryChange: Dispatch<SetStateAction<boolean>>;
}

export function MissionArtifactFilters(props: MissionArtifactFiltersProps) {
  return (
    <>
      <MissionArtifactSearchBar {...props} />
      <MissionArtifactFilterControls {...props} />
    </>
  );
}
