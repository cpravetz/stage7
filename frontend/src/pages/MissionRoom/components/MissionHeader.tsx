import type { Dispatch, SetStateAction } from 'react';
import { Link } from 'react-router-dom';
import type { MissionDetail } from '../../../stores/missionsStore';
import { postJSON } from '../../../utils/api';
import { getMissionStatusLabel } from '../utils/missionRoomHelpers';

export interface MissionHeaderProps {
  workflowId: string;
  status: string;
  badge: string;
  connected: boolean;
  controlError: string | null;
  retrying: boolean;
  detail: MissionDetail | undefined;
  setControlError: Dispatch<SetStateAction<string | null>>;
  updateMissionStatus: (identifier: string, status: string) => void;
  refreshDetail: (workflowId: string) => Promise<void>;
  setShowRetryDialog: Dispatch<SetStateAction<boolean>>;
}

export function MissionHeader({
  workflowId,
  status,
  badge,
  connected,
  controlError,
  retrying,
  detail,
  setControlError,
  updateMissionStatus,
  refreshDetail,
  setShowRetryDialog,
}: MissionHeaderProps) {
  return (
      <div className="mission-room-header">
        <div>
          <Link to="/missions" className="link-button" style={{ marginBottom: 4 }}>
            ← All Missions
          </Link>
          <h1 style={{ margin: 0 }}>Mission Room</h1>
          <p className="muted" style={{ margin: '4px 0 0' }}>
            <code>{workflowId}</code>
          </p>
        </div>
<div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ display: 'flex', gap: 8 }}>
{['paused', 'pending', 'awaiting_review'].includes(status) && (
                  <button onClick={async () => {
                     setControlError(null);
                     try {
                       const pending = detail?.output?.outputs?.pendingInteraction;
                       const awaitsUserInput = pending?.kind === 'user_input';
                       const result = await postJSON<{ status: string }>(
                         `/api/temporal/missions/${encodeURIComponent(workflowId)}/start`,
                         // A mission paused on a question can only be resumed by
                         // answering it or by saying the requested configuration
                         // was supplied outside the mission.
                         awaitsUserInput ? { useConfiguredCredentials: true } : {},
                       );
                        updateMissionStatus(workflowId, result.status);
                        await refreshDetail(workflowId);
                     } catch (error) {
                       setControlError(error instanceof Error ? error.message : 'Failed to resume mission');
                     }
                   }}>Resume</button>
                )}
               {status === 'running' && (
                 <button onClick={async () => {
                   setControlError(null);
                   try {
                     const result = await postJSON<{ status: string }>(
                       `/api/temporal/missions/${encodeURIComponent(workflowId)}/pause`,
                       {},
                     );
                     updateMissionStatus(workflowId, result.status);
                     await refreshDetail(workflowId);
                   } catch (error) {
                     setControlError(error instanceof Error ? error.message : 'Failed to pause mission');
                   }
                 }}>Pause</button>
               )}
               {['running', 'pausing', 'paused'].includes(status) && (
                 <button className="danger" onClick={async () => {
                   if (!confirm('Stop this mission after the current step finishes safely?')) return;
                   setControlError(null);
                   try {
                     const result = await postJSON<{ status: string }>(
                       `/api/temporal/missions/${encodeURIComponent(workflowId)}/stop`,
                       {},
                     );
                     updateMissionStatus(workflowId, result.status);
                     await refreshDetail(workflowId);
                   } catch (error) {
                     setControlError(error instanceof Error ? error.message : 'Failed to stop mission');
                   }
                 }}>Stop</button>
               )}
               {(status === 'failed' || status === 'incomplete' || status === 'canceled') && (
                 <button onClick={() => setShowRetryDialog(true)} disabled={retrying}>
                   {retrying ? 'Retrying...' : 'Retry'}
                 </button>
               )}
               {controlError && <div className="error-banner">{controlError}</div>}
            </div>
            <span className={`badge ${badge}`}>{getMissionStatusLabel(status)}</span>
             <span className={`connection-status ${connected ? 'online' : 'offline'}`}>
               {connected ? 'Live' : 'Offline'}
             </span>
        </div>
      </div>
  );
}

export default MissionHeader;
