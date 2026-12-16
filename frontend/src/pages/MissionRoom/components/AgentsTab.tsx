import AgentOutputsPanel from '../../../components/AgentOutputsPanel';
import type { MissionDetail } from '../../../stores/missionsStore';
import type { Plan } from '../utils/missionRoomHelpers';

export interface AgentsTabProps {
  missionId: string;
  detail: MissionDetail | undefined;
  plan: Plan | null;
}

export function AgentsTab({ missionId, detail, plan }: AgentsTabProps) {
  return (
        <div className="card">
          <h3>Agents</h3>
          <p className="muted" style={{ fontSize: '12px', marginBottom: '12px' }}>
            Ephemeral mission agents and their recent outputs.
          </p>
          <AgentOutputsPanel
            missionId={missionId}
            missionStatus={detail?.status}
            plan={plan}
          />
        </div>
  );
}

export default AgentsTab;
