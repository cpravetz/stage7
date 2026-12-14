import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { useMissionRoomData } from './hooks/useMissionRoomData';
import { useInteractionState } from './hooks/useInteractionState';
import { useMissionActions } from './hooks/useMissionActions';
import { MissionHeader } from './components/MissionHeader';
import { MissionSummary } from './components/MissionSummary';
import { MissionTabs } from './components/MissionTabs';
import { ConversationTab } from './components/ConversationTab';
import { TimelineTab } from './components/TimelineTab';
import { PlanTab } from './components/PlanTab';
import { ArtifactsTab } from './components/ArtifactsTab';
import { AgentsTab } from './components/AgentsTab';
import { PendingInteractionBanner } from './components/PendingInteractionBanner';
import { PendingApprovalBanner } from './components/PendingApprovalBanner';
import { RetryDialog } from './components/RetryDialog';
import { ClarificationBanner } from './components/ClarificationBanner';
import { MissionReviewBanner } from './components/MissionReviewBanner';
import { ErrorBanners } from './components/ErrorBanners';
import type { Tab } from './utils/missionRoomHelpers';

const MissionRoom = () => {
  const { workflowId = '' } = useParams<{ workflowId: string }>();
  const data = useMissionRoomData(workflowId);
  const interaction = useInteractionState(data.pendingInteraction);
  const actions = useMissionActions({
    workflowId,
    missionId: data.missionId,
    detail: data.detail,
    plan: data.plan,
    pendingApproval: data.pendingApproval,
    pendingPhaseApprovalState: data.pendingPhaseApprovalState,
    refreshDetail: data.refreshDetail,
    fetchPendingApprovals: data.fetchPendingApprovals,
    fetchMissions: data.fetchMissions,
    updateMissionStatus: data.updateMissionStatus,
    retryMission: data.retryMission,
    interactionCredentials: interaction.interactionCredentials,
    interactionResponse: interaction.interactionResponse,
    interactionConfigurationReady: interaction.interactionConfigurationReady,
    interactionSubmitting: interaction.interactionSubmitting,
    setInteractionSubmitting: interaction.setInteractionSubmitting,
    setDismissedInteractionKey: interaction.setDismissedInteractionKey,
    permissionScope: interaction.permissionScope,
  });
  const [tab, setTab] = useState<Tab>('conversation');

  return (
    <div className="page mission-room">
      <MissionHeader
        workflowId={workflowId}
        status={data.status}
        badge={data.badge}
        connected={data.connected}
        controlError={actions.controlError}
        retrying={actions.retrying}
        detail={data.detail}
        setControlError={actions.setControlError}
        updateMissionStatus={data.updateMissionStatus}
        refreshDetail={data.refreshDetail}
        setShowRetryDialog={actions.setShowRetryDialog}
      />

      <ErrorBanners
        detailError={data.detailError}
        detailIdentityMismatch={data.detailIdentityMismatch}
        detail={data.detail}
      />

      <MissionReviewBanner
        detail={data.detail}
        plan={data.plan}
        pendingInteraction={data.pendingInteraction}
      />

      {data.detail?.output?.outputs?.status === 'awaiting_clarification' && data.plan?.requiresClarification && (
        <ClarificationBanner
          plan={data.plan}
          workflowId={workflowId}
          clarificationInputs={actions.clarificationInputs}
          handleClarificationSubmit={actions.handleClarificationSubmit}
          clarificationSubmitting={actions.clarificationSubmitting}
          controlError={actions.controlError}
        />
      )}

      {data.pendingInteraction
        && interaction.pendingInteractionKey !== interaction.dismissedInteractionKey
        && !interaction.interactionSubmitting && (
          <PendingInteractionBanner
            pending={data.pendingInteraction}
            interactionCredentials={interaction.interactionCredentials}
            setInteractionCredentials={interaction.setInteractionCredentials}
            interactionResponse={interaction.interactionResponse}
            setInteractionResponse={interaction.setInteractionResponse}
            interactionConfigurationReady={interaction.interactionConfigurationReady}
            setInteractionConfigurationReady={interaction.setInteractionConfigurationReady}
            interactionSubmitting={interaction.interactionSubmitting}
            permissionScope={interaction.permissionScope}
            setPermissionScope={interaction.setPermissionScope}
            tools={interaction.tools}
            toolsLoaded={interaction.toolsLoaded}
            handleMissionInteractionSubmit={actions.handleMissionInteractionSubmit}
            controlError={actions.controlError}
          />
        )}

      {actions.showRetryDialog && (
        <RetryDialog
          retryGuidanceRef={actions.retryGuidanceRef}
          handleRetry={actions.handleRetry}
          retrying={actions.retrying}
          setShowRetryDialog={actions.setShowRetryDialog}
          sendError={actions.sendError}
        />
      )}

      {data.pendingApproval && (
        <PendingApprovalBanner
          pendingApproval={data.pendingApproval}
          pendingPhase={data.pendingPhase}
          pendingPhaseApprovalState={data.pendingPhaseApprovalState}
          plan={data.plan}
          phaseOutputs={data.phaseOutputs}
          missionEvents={data.missionEvents}
          artifactItems={data.artifactItems}
          detail={data.detail}
          approvalActionError={actions.approvalActionError}
          handleApprove={actions.handleApprove}
          handleReject={actions.handleReject}
          setTab={setTab}
        />
      )}

      <MissionSummary
        detail={data.detail}
        plan={data.plan}
        modelUsage={data.modelUsage}
        totalEstimatedCost={data.totalEstimatedCost}
        artifactCount={data.artifactCount}
        executionSummary={data.executionSummary}
        missionEvents={data.missionEvents}
        missionIsRunning={data.missionIsRunning}
      />

      <MissionTabs
        tab={tab}
        setTab={setTab}
        artifactCount={data.artifactCount}
        plan={data.plan}
        conversationEvents={data.conversationEvents}
        timelineEvents={data.timelineEvents}
      />

      {tab === 'conversation' && (
        <ConversationTab
          transcript={data.transcript}
          detailLoading={data.detailLoading}
          detail={data.detail}
          pendingApproval={data.pendingApproval}
          pendingPhaseApprovalState={data.pendingPhaseApprovalState}
          handleApprove={actions.handleApprove}
          handleReject={actions.handleReject}
          messageText={actions.messageText}
          setMessageText={actions.setMessageText}
          sendMessage={actions.sendMessage}
          sending={actions.sending}
          sendError={actions.sendError}
        />
      )}

      {tab === 'timeline' && <TimelineTab timelineEvents={data.timelineEvents} />}

      {tab === 'plan' && (
        <PlanTab
          plan={data.plan}
          detail={data.detail}
          phaseOutputs={data.phaseOutputs}
          missionEvents={data.missionEvents}
          artifactItems={data.artifactItems}
          totalEstimatedCost={data.totalEstimatedCost}
          modelUsage={data.modelUsage}
          missionIsRunning={data.missionIsRunning}
          refreshDetail={data.refreshDetail}
          workflowId={workflowId}
        />
      )}

      {tab === 'artifacts' && (
        <ArtifactsTab
          missionId={data.missionId}
          plan={data.plan}
          phaseOutputs={data.phaseOutputs}
          missionEvents={data.missionEvents}
          detail={data.detail}
          refreshDetail={data.refreshDetail}
          workflowId={workflowId}
        />
      )}

      {tab === 'agents' && (
        <AgentsTab missionId={data.missionId} detail={data.detail} plan={data.plan} />
      )}
    </div>
  );
};

export default MissionRoom;
