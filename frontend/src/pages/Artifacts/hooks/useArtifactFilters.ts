import { useMemo, useState } from 'react';
import {
  groupMissionArtifactVersions,
  getArtifactMediaCategory,
  getArtifactPurpose,
  MissionArtifact,
  MissionArtifactVersionGroup,
} from '../../../types/missionArtifact';
import {
  groupMatchesSearch,
  ArtifactPurposeFilter,
  ArtifactTypeFilter,
  MissionRow,
} from '../utils/artifactHelpers';

export function useArtifactFilters(
  missions: MissionRow[],
  missionArtifacts: Record<string, MissionArtifact[]>,
  artifactLoadErrors: Record<string, string>,
) {
  const [artifactSearch, setArtifactSearch] = useState('');
  const [purposeFilter, setPurposeFilter] = useState<ArtifactPurposeFilter>('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState<ArtifactTypeFilter>('all');
  const [showVersionHistory, setShowVersionHistory] = useState(false);
  const [expandedVersions, setExpandedVersions] = useState<Record<string, boolean>>({});

  const allArtifactGroups = useMemo(
    () => Object.values(missionArtifacts).flatMap((artifacts) => groupMissionArtifactVersions(artifacts)),
    [missionArtifacts],
  );
  const totalArtifacts = allArtifactGroups.length;
  const deliverableCount = allArtifactGroups.filter((group) => getArtifactPurpose(group.latest) === 'deliverable').length;
  const workproductCount = allArtifactGroups.filter((group) => getArtifactPurpose(group.latest) === 'workproduct').length;
  const executionOutcomeCount = allArtifactGroups.filter((group) => getArtifactPurpose(group.latest) === 'execution-outcome').length;

  const q = artifactSearch.trim().toLowerCase();
  const hasArtifactFilters = purposeFilter !== 'all' || statusFilter !== 'all' || typeFilter !== 'all';
  const filteredArtifactsByMission = useMemo(() => {
    const result: Record<string, MissionArtifactVersionGroup[]> = {};
    for (const mission of missions) {
      result[mission.workflowId] = groupMissionArtifactVersions(missionArtifacts[mission.workflowId] || [])
        .filter((group) => {
          const visibleVersions = showVersionHistory ? group.artifacts : [group.latest];
          return visibleVersions.some((artifact) =>
            (purposeFilter === 'all' || getArtifactPurpose(artifact) === purposeFilter)
            && (statusFilter === 'all' || artifact.status === statusFilter)
            && (typeFilter === 'all' || getArtifactMediaCategory(artifact) === typeFilter),
          ) && groupMatchesSearch(group, q);
        });
    }
    return result;
  }, [missions, missionArtifacts, purposeFilter, q, showVersionHistory, statusFilter, typeFilter]);
  const filteredMissions = useMemo(() => missions.filter((mission) => {
    const missionMatches = mission.missionId.toLowerCase().includes(q)
      || mission.workflowId.toLowerCase().includes(q)
      || (mission.prompt || '').toLowerCase().includes(q);
    const hasVisibleArtifacts = (filteredArtifactsByMission[mission.workflowId] || []).length > 0;
    const hasArtifacts = (missionArtifacts[mission.workflowId] || []).length > 0;
    return (!q || missionMatches || hasVisibleArtifacts)
      && (hasVisibleArtifacts || (!hasArtifactFilters && !hasArtifacts) || Boolean(artifactLoadErrors[mission.workflowId]));
  }), [artifactLoadErrors, filteredArtifactsByMission, hasArtifactFilters, missionArtifacts, missions, q]);

  return {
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
  };
}

export type UseArtifactFiltersReturn = ReturnType<typeof useArtifactFilters>;
