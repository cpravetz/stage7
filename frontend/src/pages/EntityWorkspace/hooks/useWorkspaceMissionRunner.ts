import { useEffect, useMemo, useRef, useState } from "react";
import { postJSON } from "../../../utils/api";
import { ToolBinding } from "../../../types/workspace";
import type { MissionRecurrence } from "../../../components/MissionRecurrenceOptions";

interface MissionRecord {
  missionId: string;
  status: string;
  timestamp: string;
  output?: string;
}

interface WorkspaceEntityLite {
  id: string;
  tenantId?: string;
}

export interface WorkspaceMissionRunnerArgs {
  entity: WorkspaceEntityLite | null;
  missions: Array<{
    missionId: string;
    assistantId?: string;
    status: string;
    startedAt?: string;
    timestamp?: string | number;
  }> | null;
  toolBindings: ToolBinding[];
  knowledgeEntries: Array<{
    id: string;
    title: string;
    content: string;
    source?: string;
  }>;
  transactionGuidanceEntries: string[];
  fetchMissions: () => Promise<unknown> | unknown;
  fetchRecurringSchedules: () => Promise<unknown> | unknown;
  recurringSchedules: unknown[];
  entityId: string | undefined;
  setError: (message: string | null) => void;
}

/**
 * Owns the workspace's mission lifecycle: starting a mission, tracking the
 * optimistic entries created before the global list catches up, merging the
 * history from the global missions store, and stopping a recurring schedule.
 */
export function useWorkspaceMissionRunner(args: WorkspaceMissionRunnerArgs) {
  const {
    entity,
    missions,
    toolBindings,
    knowledgeEntries,
    transactionGuidanceEntries,
    fetchMissions,
    fetchRecurringSchedules,
    recurringSchedules,
    entityId,
    setError,
  } = args;

  const [missionInput, setMissionInput] = useState("");
  const [missionRecurrence, setMissionRecurrence] =
    useState<MissionRecurrence | null>(null);
  const [running, setRunning] = useState(false);
  const [optimisticMissions, setOptimisticMissions] = useState<MissionRecord[]>(
    [],
  );

  // Clear locally-tracked missions when navigating to a different assistant.
  useClearOnEntityChange(entityId, () => setOptimisticMissions([]));

  const missionHistory = useMemo(() => {
    if (!entity) return optimisticMissions;
    const fromGlobal = (missions || [])
      .filter((m) => m.assistantId === entity.id)
      .map((m): MissionRecord => ({
        missionId: m.missionId,
        status: m.status,
        timestamp: m.startedAt || (m.timestamp ? new Date(m.timestamp).toISOString() : new Date().toISOString()),
      }));
    const seen = new Set(fromGlobal.map((m) => m.missionId));
    const extra = optimisticMissions.filter((m) => !seen.has(m.missionId));
    return [...fromGlobal, ...extra].sort((a, b) =>
      String(b.timestamp).localeCompare(String(a.timestamp)),
    );
  }, [entity, missions, optimisticMissions]);

  const runMission = async () => {
    if (!entity || !missionInput.trim()) return;
    setRunning(true);
    setError(null);
    try {
      const missionId = `${Date.now()}`;
      const data = await postJSON<{ status: string; output?: string }>(
        "/api/temporal/missions",
        {
          missionId,
          prompt: missionInput,
          tenantId: entity.tenantId,
          assistantId: entity.id,
          ...(missionRecurrence ? { recurrence: missionRecurrence } : {}),
          contextChunks: [],
          metadata: {
            toolBindings: toolBindings
              .filter((t) => t.enabled)
              .map((t) => t.name),
            knowledge: knowledgeEntries,
            transactionGuidance: transactionGuidanceEntries,
          },
        },
      );
      setOptimisticMissions((prev) => [
        {
          missionId,
          status: data.status || "running",
          timestamp: new Date().toISOString(),
          output: data.output,
        },
        ...prev,
      ]);
      void fetchMissions();
      setMissionInput("");
      setMissionRecurrence(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Mission failed");
    } finally {
      setRunning(false);
    }
  };

  const stopRecurringMission = async (scheduleId: string) => {
    try {
      await postJSON(
        `/api/temporal/missions/recurring/${encodeURIComponent(scheduleId)}/stop`,
        {},
      );
      await fetchRecurringSchedules();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to stop recurring mission",
      );
    }
  };

  return {
    missionInput,
    setMissionInput,
    missionRecurrence,
    setMissionRecurrence,
    running,
    runMission,
    recurringSchedules,
    stopRecurringMission,
    missionHistory,
  };
}

/** Runs `reset` whenever the entity id changes. */
function useClearOnEntityChange(
  entityId: string | undefined,
  reset: () => void,
) {
  const resetRef = useRef(reset);
  resetRef.current = reset;
  useEffect(() => {
    resetRef.current();
  }, [entityId]);
}
