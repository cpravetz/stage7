import type { Dispatch, SetStateAction } from 'react';
import type { MissionArtifact, MissionArtifactVersionGroup } from '../../../types/missionArtifact';
import type { MissionRow } from '../utils/artifactHelpers';
import { MissionArtifactCardBody, MissionArtifactCardHeader, MissionArtifactUpload } from './MissionArtifactCardParts';

export interface MissionArtifactCardProps {
  mission: MissionRow;
  artifacts: MissionArtifact[];
  artifactGroups: MissionArtifactVersionGroup[];
  artifactLoadError?: string;
  hasArtifactFilters: boolean;
  expandedVersions: Record<string, boolean>;
  showVersionHistory: boolean;
  onExpandedVersionsChange: Dispatch<SetStateAction<Record<string, boolean>>>;
  uploadPurpose: 'workproduct' | 'deliverable';
  onUploadPurposeChange: Dispatch<SetStateAction<Record<string, 'workproduct' | 'deliverable'>>>;
  onUploadArtifactVersion: (missionId: string, artifact: MissionArtifact) => void;
  onDeleteMissionArtifact: (missionId: string, artifactId: string) => void;
  onUploadNewArtifact: (missionId: string, workflowId: string, e: React.ChangeEvent<HTMLInputElement>) => void;
}

export function MissionArtifactCard(props: MissionArtifactCardProps) {
  return (
    <div className="card">
      <MissionArtifactCardHeader mission={props.mission} artifacts={props.artifacts} />
      <MissionArtifactCardBody {...props} />
      <MissionArtifactUpload {...props} />
    </div>
  );
}
