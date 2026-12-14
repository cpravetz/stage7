import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useFeedStore, type FeedEvent } from '../../../stores/feedStore';
import type { MissionDetail } from '../../../stores/missionsStore';
import { getAuthTenantId } from '../../../stores/authStore';
import { ApiError, postJSON, putJSON } from '../../../utils/api';
import {
  secretKeysForInteraction,
  type PendingApprovalInfo,
  type PendingPhaseApprovalState,
  type Plan,
} from '../utils/missionRoomHelpers';

export interface UseMissionActionsParams {
  workflowId: string;
  missionId: string;
  detail: MissionDetail | undefined;
  plan: Plan | null;
  pendingApproval: PendingApprovalInfo | null;
  pendingPhaseApprovalState: PendingPhaseApprovalState;
  refreshDetail: (workflowId: string) => Promise<void>;
  fetchPendingApprovals: () => Promise<void>;
  fetchMissions: () => Promise<void>;
  updateMissionStatus: (identifier: string, status: string) => void;
  retryMission: (workflowId: string, retryPrompt?: string) => Promise<{ workflowId: string; status: string; retriedFrom: string; retryCount: number }>;
  interactionCredentials: Record<string, string>;
  interactionResponse: string;
  interactionConfigurationReady: boolean;
  interactionSubmitting: boolean;
  setInteractionSubmitting: Dispatch<SetStateAction<boolean>>;
  setDismissedInteractionKey: Dispatch<SetStateAction<string | null>>;
  permissionScope: string;
}

export function useMissionActions({
  workflowId,
  missionId,
  detail,
  plan,
  pendingApproval,
  pendingPhaseApprovalState,
  refreshDetail,
  fetchPendingApprovals,
  fetchMissions,
  updateMissionStatus,
  retryMission,
  interactionCredentials,
  interactionResponse,
  interactionConfigurationReady,
  interactionSubmitting,
  setInteractionSubmitting,
  setDismissedInteractionKey,
  permissionScope,
}: UseMissionActionsParams) {
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [controlError, setControlError] = useState<string | null>(null);
  const [clarificationSubmitting, setClarificationSubmitting] = useState(false);

  const [messageText, setMessageText] = useState('');
  const clarificationInputs = useRef(new Map<number, HTMLInputElement>());
  const retryGuidanceRef = useRef<HTMLTextAreaElement>(null);
  const [showRetryDialog, setShowRetryDialog] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const [approvalActionError, setApprovalActionError] = useState<string | null>(null);

  // Persist unsent draft text so navigating away and back (or reloading the
  // page) does not wipe what the user typed. The draft is scoped to the
  // mission so switching missions does not carry text across contexts.
  const draftKey = `mission-draft:${workflowId || 'unknown'}`;
  useEffect(() => {
    if (!workflowId) return;
    try {
      const saved = window.sessionStorage.getItem(draftKey);
      if (saved !== null) setMessageText(saved);
    } catch {
      // sessionStorage unavailable (private mode, quota, etc.): fall back to in-memory state only.
    }
  }, [draftKey, workflowId]);

  useEffect(() => {
    if (!workflowId) return;
    try {
      window.sessionStorage.setItem(draftKey, messageText);
    } catch {
      // Ignore persistence failures; the in-memory state still holds the draft.
    }
  }, [draftKey, messageText]);

  const handleApprove = async () => {
    if (!pendingApproval || !pendingPhaseApprovalState.ready) return;
    setApprovalActionError(null);
    try {
      await postJSON(
        `/api/artifacts/missions/${encodeURIComponent(missionId)}/phases/${encodeURIComponent(pendingApproval.phaseId)}/approve`,
        { approvedBy: 'user' },
      );
      await Promise.all([refreshDetail(workflowId), fetchPendingApprovals()]);
    } catch (err) {
      setApprovalActionError(err instanceof Error ? err.message : 'Approve failed');
    }
  };

  const handleReject = async () => {
    if (!pendingApproval) return;
    setApprovalActionError(null);
    try {
      await postJSON(
        `/api/artifacts/missions/${encodeURIComponent(missionId)}/phases/${encodeURIComponent(pendingApproval.phaseId)}/reject`,
        { reason: 'Rejected by user from Mission Room' },
      );
      await Promise.all([refreshDetail(workflowId), fetchPendingApprovals()]);
    } catch (err) {
      setApprovalActionError(err instanceof Error ? err.message : 'Reject failed');
    }
  };

  const handleRetry = async () => {
    setRetrying(true);
    setSendError(null);
    try {
      const result = await retryMission(workflowId, retryGuidanceRef.current?.value || '');
      window.location.href = `/missions/${encodeURIComponent(result.workflowId)}`;
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Retry failed');
    } finally {
      setRetrying(false);
      setShowRetryDialog(false);
      if (retryGuidanceRef.current) retryGuidanceRef.current.value = '';
    }
  };

  // Renders a user response in the conversation immediately, before the
  // backend echoes the persisted copy back over the websocket. The feed store
  // reconciles the persisted copy with this optimistic placeholder so the
  // response is listed once instead of duplicated.
  const appendOptimisticUserResponse = (
    message: string,
    type: 'user' | 'user_input_resolved' = 'user',
    phaseId?: string,
    taskId?: string,
  ) => {
    useFeedStore.getState().addEvent({
      id: `optimistic-${type}-${crypto.randomUUID()}`,
      type,
      source: 'user',
      message,
      timestamp: Date.now(),
      missionId,
      metadata: {
        content: message,
        role: 'user',
        optimistic: true,
        ...(phaseId ? { phaseId } : {}),
        ...(taskId ? { taskId } : {}),
      },
    });
  };

  const handleClarificationSubmit = async () => {
    const questions = plan?.clarificationQuestions || [];
    const answers = questions.map((_, index) => clarificationInputs.current.get(index)?.value.trim() || '');
    if (clarificationSubmitting) return;
    if (answers.some((answer) => !answer)) {
      setControlError('Please answer each question before continuing.');
      return;
    }
    setClarificationSubmitting(true);
    setControlError(null);
    try {
      const tenantId = detail?.input?.tenantId || 'tenant-1';
      const safeAnswers = await Promise.all(questions.map(async (question, index) => {
        const answer = answers[index];
        const secretQuestion = question.match(/^\s*\[secret:([a-z0-9_-]+)\]\s*(.*)$/i);
        if (!secretQuestion) return `${question}\nAnswer: ${answer}`;
        const [, key, prompt] = secretQuestion;
        const secret = await postJSON<{ id: string }>('/api/vault/secrets', {
          name: `mission-${missionId}-${key}`,
          plaintext: answer,
          tenantId,
        });
        return `[secret-ref:${key}] ${prompt.trim()}\nVault reference: vault://${secret.id}`;
      }));
      appendOptimisticUserResponse(
        `Clarification answers:\n${safeAnswers.map((a, i) => `${i + 1}. ${a}`).join('\n')}`,
      );
      const result = await postJSON<{ status: string }>(
        `/api/temporal/missions/${encodeURIComponent(workflowId)}/start`,
        { clarificationAnswers: safeAnswers },
      );
      updateMissionStatus(workflowId, result.status);
      clarificationInputs.current.forEach((input) => { input.value = ''; });
      clarificationInputs.current.clear();
      await refreshDetail(workflowId);
    } catch (error) {
      setControlError(error instanceof Error ? error.message : 'Failed to submit clarification');
    } finally {
      setClarificationSubmitting(false);
    }
  };

  const handleMissionInteractionSubmit = async (
    decision?: 'granted' | 'denied',
    options: { configurationProvided?: boolean } = {},
  ) => {
    const pending = detail?.output?.outputs?.pendingInteraction;
    if (!pending || interactionSubmitting) return;
    const secretKeys = pending.kind === 'user_input' ? secretKeysForInteraction(pending) : [];
    const configureInSettings = pending.kind === 'user_input'
      && secretKeys.length > 0;
    const configurationProvided = pending.kind === 'user_input' && options.configurationProvided === true;
    const credentialRequest = pending.kind === 'user_input' ? pending.credentialRequest : undefined;
    const hasProvidedCredentials = Boolean(credentialRequest)
      && secretKeys.every((key) => interactionCredentials[key]?.trim());
    const responseText = interactionResponse.trim();
    if (pending.kind === 'user_input' && !configureInSettings && !responseText && !configurationProvided) {
      setControlError('Enter a response before continuing.');
      return;
    }
    if (configureInSettings && !interactionConfigurationReady && !hasProvidedCredentials) return;
    const responseMessage = pending.kind === 'mcp_permission'
      ? `Permission ${decision === 'granted' ? 'granted' : 'denied'}`
      : configureInSettings || configurationProvided
        ? 'The requested values were provided securely.'
        : responseText;
    setDismissedInteractionKey(
      `${pending.phaseId || ''}:${pending.taskId || ''}:${pending.requestId || ''}:${pending.question || ''}`,
    );
    setInteractionSubmitting(true);
    setControlError(null);
    appendOptimisticUserResponse(responseMessage, 'user', pending.phaseId, pending.taskId);
    try {
      if (pending.kind === 'mcp_permission') {
        if (!decision) return;
        const result = await postJSON<{ status: string }>(
          `/api/temporal/missions/${encodeURIComponent(workflowId)}/start`,
          {
            permissionDecision: decision,
            ...(decision === 'granted' && permissionScope ? { permissionScope } : {}),
          },
        );
        updateMissionStatus(workflowId, result.status);
      } else {
        if ((configureInSettings && credentialRequest) || configurationProvided) {
          if (!interactionConfigurationReady && credentialRequest) {
            for (const key of secretKeys) {
              await putJSON(`/api/vault/secrets/name/${encodeURIComponent(`tool:${credentialRequest.toolId}:${key}`)}`, {
                plaintext: interactionCredentials[key],
                // The vault scopes by the authenticated user's token tenant.
                tenantId: getAuthTenantId() ?? undefined,
              });
            }
          }
          const result = await postJSON<{ status: string }>(
            `/api/temporal/missions/${encodeURIComponent(workflowId)}/start`,
            { useConfiguredCredentials: true },
          );
          updateMissionStatus(workflowId, result.status);
        } else {
          const result = await postJSON<{ status: string }>(
            `/api/temporal/missions/${encodeURIComponent(workflowId)}/start`,
            { interactionResponse: responseMessage },
          );
          updateMissionStatus(workflowId, result.status);
        }
      }
      await refreshDetail(workflowId);
    } catch (error) {
      setDismissedInteractionKey(null);
      const body = error instanceof ApiError && error.body && typeof error.body === 'object'
        ? error.body as { error?: unknown }
        : undefined;
      setControlError(typeof body?.error === 'string' && body.error.trim()
        ? body.error
        : error instanceof Error ? error.message : 'Failed to resume the mission');
    } finally {
      setInteractionSubmitting(false);
    }
  };

  const sendMessage = async () => {
    const text = messageText.trim();
    if (!text || sending) return;
    setSending(true);
    setSendError(null);

    // Optimistically render the user's message immediately instead of waiting
    // for the backend round-trip and websocket broadcast. The backend echoes
    // the same event back; the feed store reconciles the persisted copy with
    // this optimistic placeholder so the sent message is not listed twice.
    const optimisticEvent: FeedEvent = {
      id: `optimistic-user-${crypto.randomUUID()}`,
      type: 'user',
      source: 'user',
      message: text,
      timestamp: Date.now(),
      missionId,
      metadata: { content: text, role: 'user', optimistic: true },
    };
    useFeedStore.getState().addEvent(optimisticEvent);

    try {
      const result = await postJSON<{ status: string; error?: string }>(
        `/api/temporal/missions/${encodeURIComponent(workflowId)}/messages`,
        { missionId, content: text, role: 'user' },
      );
      if (result?.error) {
        setSendError(result.error);
      } else {
        setMessageText('');
        if (result.status === 'resuming' || result.status === 'running') {
          await Promise.all([fetchMissions(), refreshDetail(workflowId)]);
        }
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to send message');
    } finally {
      setSending(false);
    }
  };

  return {
    sending,
    sendError,
    setSendError,
    controlError,
    setControlError,
    clarificationSubmitting,
    approvalActionError,
    messageText,
    setMessageText,
    showRetryDialog,
    setShowRetryDialog,
    retrying,
    clarificationInputs,
    retryGuidanceRef,
    handleApprove,
    handleReject,
    handleRetry,
    appendOptimisticUserResponse,
    handleClarificationSubmit,
    handleMissionInteractionSubmit,
    sendMessage,
  };
}
