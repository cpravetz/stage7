import { useState } from 'react';
import { useMissionsStore } from '../../../stores/missionsStore';
import type { MissionRecurrence } from '../../../components/MissionRecurrenceOptions';
import {
  resetMissionForm,
  startMissionRequest,
  stopRecurringScheduleRequest,
  toMissionRow,
} from './missionCreateSteps';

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
      const data = await startMissionRequest({ missionId, prompt, recurrence });
      addMission(toMissionRow(data, missionId));
      if (recurrence) void fetchRecurringSchedules();
      resetMissionForm({ setMissionId, setPrompt, setRecurrence, setShowCreate });
    } catch (err) {
      setStartError(err instanceof Error ? err.message : 'Failed to start mission');
    } finally {
      setStarting(false);
    }
  };

  const stopRecurringSchedule = async (scheduleId: string) => {
    try {
      await stopRecurringScheduleRequest(scheduleId);
      await fetchRecurringSchedules();
    } catch (err) {
      setStartError(err instanceof Error ? err.message : 'Failed to stop recurring schedule');
    }
  };

  return {
    showCreate, setShowCreate, missionId, setMissionId, prompt, setPrompt,
    recurrence, setRecurrence, starting, startError, handleStart, stopRecurringSchedule,
  };
}
