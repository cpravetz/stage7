import { useState } from 'react';
import { postJSON } from '../../../utils/api';
import { getAuthTenantId } from '../../../stores/authStore';
import { useMissionsStore, type MissionRow } from '../../../stores/missionsStore';
import type { MissionRecurrence } from '../../../components/MissionRecurrenceOptions';

export function useMissionCreate() {
  const fetchRecurringSchedules = useMissionsStore((s) => s.fetchRecurringSchedules);
  const addMission = useMissionsStore((s) => s.addMission);

  const [showCreate, setShowCreate] = useState(false);
  const [missionId, setMissionId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [recurrence, setRecurrence] = useState<MissionRecurrence | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  const handleStart = async (e: React.FormEvent) => {
    e.preventDefault();
    setStarting(true);
    setStartError(null);
    try {
      const data = await postJSON<{ workflowId: string; status: string; cronSchedule?: string }>(
        '/api/temporal/missions',
        {
          missionId: missionId || `${Date.now()}`,
          prompt,
           tenantId: getAuthTenantId() ?? undefined,
          contextChunks: [],
          metadata: {},
          ...(recurrence ? { recurrence } : {}),
        }
      );
      const newMission: MissionRow = {
        workflowId: data.workflowId,
        status: data.status,
        missionId: missionId || `${Date.now()}`,
        ...(data.cronSchedule ? { cronSchedule: data.cronSchedule } : {}),
      };
      addMission(newMission);
      if (recurrence) void fetchRecurringSchedules();
      setMissionId('');
      setPrompt('');
      setRecurrence(null);
      setShowCreate(false);
    } catch (err) {
      setStartError(err instanceof Error ? err.message : 'Failed to start mission');
    } finally {
      setStarting(false);
    }
  };

  const stopRecurringSchedule = async (scheduleId: string) => {
    try {
      await postJSON(`/api/temporal/missions/recurring/${encodeURIComponent(scheduleId)}/stop`, {});
      await fetchRecurringSchedules();
    } catch (err) {
      setStartError(err instanceof Error ? err.message : 'Failed to stop recurring schedule');
    }
  };

  return {
    showCreate,
    setShowCreate,
    missionId,
    setMissionId,
    prompt,
    setPrompt,
    recurrence,
    setRecurrence,
    starting,
    startError,
    handleStart,
    stopRecurringSchedule,
  };
}
