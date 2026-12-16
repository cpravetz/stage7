import { postJSON } from '../../../utils/api';
import { useMissionsStore } from '../../../stores/missionsStore';

export type MissionAction = 'start' | 'pause' | 'stop';

export function useMissionActions() {
  const deleteMission = useMissionsStore((s) => s.deleteMission);
  const updateMissionStatus = useMissionsStore((s) => s.updateMissionStatus);
  const retryMission = useMissionsStore((s) => s.retryMission);

  const handleDelete = async (workflowId: string) => {
    if (!window.confirm(`Delete mission ${workflowId}?`)) return;
    await deleteMission(workflowId);
  };

  const handleMissionAction = async (workflowId: string, action: MissionAction) => {
    try {
      const result = await postJSON<{ status: string }>(
        `/api/temporal/missions/${encodeURIComponent(workflowId)}/${action}`,
        {},
      );
      updateMissionStatus(workflowId, result.status);
    } catch (err) {
      console.error(`Failed to ${action} mission:`, err);
      alert(`Failed to ${action} mission: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleRetry = async (workflowId: string) => {
    try {
      const result = await retryMission(workflowId, '');
      window.location.href = `/missions/${encodeURIComponent(result.workflowId)}`;
    } catch (err) {
      alert(`Retry failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return {
    handleDelete,
    handleMissionAction,
    handleRetry,
  };
}
