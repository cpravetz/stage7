import {
  getArtifactMimeType,
  MissionArtifactVersionGroup,
} from '../../../types/missionArtifact';

export interface DocumentRow {
  id: string;
  collection: string;
  data: Record<string, unknown>;
}

export interface MissionRow {
  workflowId: string;
  status: string;
  missionId: string;
  prompt?: string;
  startedAt?: string;
  completedAt?: string;
}

export type ArtifactTypeFilter = 'all' | 'document' | 'image' | 'audio' | 'video' | 'pdf' | 'other';
export type ArtifactPurposeFilter = 'all' | 'deliverable' | 'workproduct' | 'execution-outcome';
export type ArtifactsTab = 'documents' | 'mission-artifacts';

export function groupMatchesSearch(group: MissionArtifactVersionGroup, query: string): boolean {
  if (!query) return true;
  return group.artifacts.some((artifact) =>
    [
      artifact.name,
      artifact.id,
      artifact.taskId,
      artifact.phaseId,
      artifact.status,
      getArtifactMimeType(artifact),
    ].some((value) => value?.toLowerCase().includes(query)),
  );
}

export function getMissionStatusLabel(status: string): string {
  switch (status) {
    case 'running': return 'Running';
    case 'completed': return 'Completed';
    case 'failed': return 'Failed';
    case 'canceled': return 'Canceled';
    case 'awaiting_review': return 'Needs Review';
    case 'incomplete': return 'Incomplete';
    case 'pending': return 'Pending';
    default: return status.charAt(0).toUpperCase() + status.slice(1);
  }
}

export function isMissionFinished(status: string): boolean {
  return ['completed', 'failed', 'canceled', 'incomplete'].includes(status);
}

export function truncateJSON(obj: Record<string, unknown>, max = 60): string {
  let str = JSON.stringify(obj);
  if (str.length > max) {
    str = str.slice(0, max) + '…';
  }
  return str;
}
