import type { Dispatch, SetStateAction } from 'react';
import MissionArtifactContent from '../../../components/MissionArtifactContent';
import type { MissionArtifact, MissionArtifactVersionGroup } from '../../../types/missionArtifact';
import { MissionArtifactGroupHeader, MissionArtifactVersionHistory } from './MissionArtifactGroupParts';

export interface MissionArtifactGroupProps {
  group: MissionArtifactVersionGroup;
  missionId: string;
  missionStatus: string;
  historyOpen: boolean;
  onHistoryToggle: Dispatch<SetStateAction<Record<string, boolean>>>;
  onUploadArtifactVersion: (missionId: string, artifact: MissionArtifact) => void;
  onDeleteMissionArtifact: (missionId: string, artifactId: string) => void;
}

export function MissionArtifactGroup(props: MissionArtifactGroupProps) {
  return (
    <section className="artifact-item produced">
      <article>
        <MissionArtifactGroupHeader {...props} />
        <MissionArtifactContent artifact={props.group.latest} />
        <MissionArtifactVersionHistory {...props} />
      </article>
    </section>
  );
}
