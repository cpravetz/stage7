import { useEffect, useMemo } from 'react';
import { useFeedStore, type FeedEvent } from '../../../stores/feedStore';
import { useMissionsStore } from '../../../stores/missionsStore';
import { missionIdFromWorkflowId } from '../../../utils/missionId';
import {
  buildMissionEvents,
  buildTranscript,
  CONVERSATION_EVENT_TYPES,
  summarizeModelUsage,
  summarizeMissionExecution,
  TIMELINE_EVENT_TYPES,
} from '../../../utils/missionEvents';
import {
  buildMissionArtifactItems,
  getTaskStatus,
  STATUS_BADGE,
  type PendingApprovalInfo,
  type PendingPhaseApprovalState,
  type PhaseOutput,
  type Plan,
} from '../utils/missionRoomHelpers';

export function useMissionRoomData(workflowId: string) {
  const missionId = useMemo(() => missionIdFromWorkflowId(workflowId), [workflowId]);

  const events = useFeedStore((s) => s.events);
  const connected = useFeedStore((s) => s.connected);
  const ensureConnected = useFeedStore((s) => s.ensureConnected);

  const storedDetail = useMissionsStore((s) => s.details[workflowId]);
  const detailMatchesMission = storedDetail
    ? missionIdFromWorkflowId(storedDetail.missionId) === missionId
    : false;
  const detail = detailMatchesMission ? storedDetail : undefined;
  const detailIdentityMismatch = Boolean(storedDetail && !detailMatchesMission);
  const detailLoading = useMissionsStore((s) => s.detailLoading[workflowId]);
  const detailError = useMissionsStore((s) => s.detailError[workflowId]);
  const fetchMissionDetail = useMissionsStore((s) => s.fetchMissionDetail);
  const fetchMissions = useMissionsStore((s) => s.fetchMissions);
  const fetchPendingApprovals = useMissionsStore((s) => s.fetchPendingApprovals);
  const refreshDetail = useMissionsStore((s) => s.refreshDetail);
  const updateMissionStatus = useMissionsStore((s) => s.updateMissionStatus);
  const retryMission = useMissionsStore((s) => s.retryMission);

  useEffect(() => {
    ensureConnected();
  }, [ensureConnected]);

  useEffect(() => {
    if (workflowId) {
      fetchMissionDetail(workflowId);
    }
  }, [workflowId, fetchMissionDetail]);

  const plan = useMemo(() => {
    const persistedPlan = (detail?.output?.plan as Plan | undefined) ?? null;
    const liveAmendment = events
      .filter((event) => event.missionId === missionId && event.type === 'phase_plan_amended')
      .sort((left, right) => right.timestamp - left.timestamp)[0];
    const amendedPlan = liveAmendment?.metadata?.plan;
    if (amendedPlan && typeof amendedPlan === 'object' && Array.isArray((amendedPlan as Plan).phases)) {
      return amendedPlan as Plan;
    }
    if (persistedPlan) return persistedPlan;
    const generatedPlan = events.find(
      (event) => event.missionId === missionId && event.type === 'plan_generated',
    )?.metadata?.plan;
    return generatedPlan && typeof generatedPlan === 'object' && Array.isArray((generatedPlan as Plan).phases)
      ? generatedPlan as Plan
      : null;
  }, [detail?.output?.plan, events, missionId]);

  const phaseOutputs: PhaseOutput[] = useMemo(() => {
    return detail?.output?.outputs?.phases || [];
  }, [detail?.output?.outputs?.phases]);

  const missionEvents = useMemo<FeedEvent[]>(() => {
    return buildMissionEvents({
      missionId,
      liveEvents: [...events, ...(detail?.persistedEvents || [])],
      detail: detail
        ? {
            status: detail.status,
            error: detail.error,
            startedAt: detail.startedAt,
            completedAt: detail.completedAt,
            input: detail.input,
            output: detail.output,
          }
        : null,
      plan,
      phaseOutputs,
    });
  }, [events, detail, plan, phaseOutputs, missionId]);

  const modelUsage = useMemo(() => summarizeModelUsage(missionEvents), [missionEvents]);
  const executionSummary = useMemo(() => summarizeMissionExecution(missionEvents), [missionEvents]);
  const totalEstimatedCost = modelUsage.estimatedCost;

  const conversationEvents = useMemo(
    () => missionEvents.filter((e) => CONVERSATION_EVENT_TYPES.has(e.type as string)),
    [missionEvents]
  );

  const timelineEvents = useMemo(
    () => missionEvents.filter((e) => TIMELINE_EVENT_TYPES.has(e.type as string)),
    [missionEvents]
  );

  const artifactItems = useMemo(
    () => buildMissionArtifactItems(plan, phaseOutputs, missionEvents, detail?.artifacts),
    [plan, phaseOutputs, missionEvents, detail?.artifacts],
  );

  const transcript = useMemo(
    () => buildTranscript(conversationEvents),
    [conversationEvents]
  );
  const pendingInteraction = detail?.output?.outputs?.pendingInteraction;
  const pendingInteractionKey = pendingInteraction
    ? `${pendingInteraction.phaseId || ''}:${pendingInteraction.taskId || ''}:${pendingInteraction.requestId || ''}:${pendingInteraction.question || ''}`
    : null;

  const pendingApproval = useMemo<PendingApprovalInfo | null>(() => {
    const resolved = new Set<string>();
    for (const e of missionEvents) {
      // consider both approval_* and phase_* resolution events as resolving a pending approval
      if (
        e.type === 'approval_approved' ||
        e.type === 'approval_rejected' ||
        e.type === 'phase_approved' ||
        e.type === 'phase_rejected'
      ) {
        const md = e.metadata || {};
        if (md.phaseId) resolved.add(String(md.phaseId));
      }
    }
    for (const e of missionEvents) {
      if (e.type === 'approval_requested') {
        const md = e.metadata || {};
        const phaseId = String(md.phaseId || '');
        if (!resolved.has(phaseId)) {
          return { phaseId, question: String(md.question || e.message), eventId: e.id };
        }
      }
    }
    return null;
  }, [missionEvents]);

  const pendingPhase = useMemo(
    () => plan?.phases.find((p) => p.id === pendingApproval?.phaseId),
    [plan, pendingApproval?.phaseId],
  );

  const pendingPhaseApprovalState = useMemo<PendingPhaseApprovalState>(() => {
    if (!pendingApproval || !pendingPhase || pendingPhase.tasks.length === 0) {
      return { ready: false, incompleteTasks: 0, missingArtifacts: 0 };
    }
    let incompleteTasks = 0;
    let missingArtifacts = 0;
    for (const task of pendingPhase.tasks) {
      if (getTaskStatus(task, pendingPhase.id, phaseOutputs, missionEvents, detail?.status) !== 'completed') {
        incompleteTasks += 1;
      }
      const expectedArtifacts = task.expectedArtifacts || [];
      const hasProducedArtifact = artifactItems.some((artifact) =>
        artifact.kind === 'produced'
        && artifact.phaseId === pendingPhase.id
        && artifact.taskId === task.id
      );
      if (expectedArtifacts.length > 0 && !hasProducedArtifact) {
        missingArtifacts += 1;
      }
    }
    return {
      ready: incompleteTasks === 0 && missingArtifacts === 0,
      incompleteTasks,
      missingArtifacts,
    };
  }, [pendingApproval, pendingPhase, phaseOutputs, missionEvents, artifactItems]);

  const rawStatus = detail?.status || 'unknown';
  const status = rawStatus;
  const badge = STATUS_BADGE[status] || status;
  const artifactCount = artifactItems.length;
  const missionIsRunning = rawStatus === 'running' || rawStatus === 'started';

  return {
    workflowId,
    missionId,
    events,
    connected,
    storedDetail,
    detail,
    detailIdentityMismatch,
    detailLoading,
    detailError,
    fetchMissionDetail,
    fetchMissions,
    fetchPendingApprovals,
    refreshDetail,
    updateMissionStatus,
    retryMission,
    plan,
    phaseOutputs,
    missionEvents,
    modelUsage,
    executionSummary,
    totalEstimatedCost,
    conversationEvents,
    timelineEvents,
    artifactItems,
    transcript,
    pendingApproval,
    pendingPhase,
    pendingPhaseApprovalState,
    pendingInteraction,
    pendingInteractionKey,
    rawStatus,
    status,
    badge,
    artifactCount,
    missionIsRunning,
  };
}
