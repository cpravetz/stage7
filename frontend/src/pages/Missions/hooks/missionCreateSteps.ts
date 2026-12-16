import { postJSON } from '../../../utils/api';
import { getAuthTenantId } from '../../../stores/authStore';
import type { MissionRow } from '../../../stores/missionsStore';
import type { MissionRecurrence } from '../../../components/MissionRecurrenceOptions';

export interface StartMissionData {
  workflowId: string;
  status: string;
  cronSchedule?: string;
}

export function resolveMissionId(missionId: string): string {
  return missionId || `${Date.now()}`;
}

export async function startMissionRequest(args: {
  missionId: string;
  prompt: string;
  recurrence: MissionRecurrence | null;
}): Promise<StartMissionData> {
  return postJSON<StartMissionData>('/api/temporal/missions', {
    missionId: resolveMissionId(args.missionId),
    prompt: args.prompt,
    tenantId: getAuthTenantId() ?? undefined,
    contextChunks: [],
    metadata: {},
    ...(args.recurrence ? { recurrence: args.recurrence } : {}),
  });
}

export function toMissionRow(data: StartMissionData, missionId: string): MissionRow {
  return {
    workflowId: data.workflowId,
    status: data.status,
    missionId: resolveMissionId(missionId),
    ...(data.cronSchedule ? { cronSchedule: data.cronSchedule } : {}),
  };
}

export async function stopRecurringScheduleRequest(scheduleId: string): Promise<void> {
  await postJSON(`/api/temporal/missions/recurring/${encodeURIComponent(scheduleId)}/stop`, {});
}

export function resetMissionForm(args: {
  setMissionId: (value: string) => void;
  setPrompt: (value: string) => void;
  setRecurrence: (value: MissionRecurrence | null) => void;
  setShowCreate: (value: boolean) => void;
}): void {
  args.setMissionId('');
  args.setPrompt('');
  args.setRecurrence(null);
  args.setShowCreate(false);
}
