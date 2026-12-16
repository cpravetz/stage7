import type { Dispatch, SetStateAction } from "react";
import type { MissionDetail } from "../../../stores/missionsStore";
import { getAuthTenantId } from "../../../stores/authStore";
import { ApiError, postJSON, putJSON } from "../../../utils/api";
import { secretKeysForInteraction } from "../utils/missionRoomHelpers";

export interface UseMissionInteractionSubmitParams {
  workflowId: string;
  detail: MissionDetail | undefined;
  interactionCredentials: Record<string, string>;
  interactionResponse: string;
  interactionConfigurationReady: boolean;
  interactionSubmitting: boolean;
  setInteractionSubmitting: Dispatch<SetStateAction<boolean>>;
  setDismissedInteractionKey: Dispatch<SetStateAction<string | null>>;
  permissionScope: string;
  setControlError: (message: string | null) => void;
  updateMissionStatus: (identifier: string, status: string) => void;
  refreshDetail: (workflowId: string) => Promise<void>;
  appendOptimisticUserResponse: (
    message: string,
    type?: "user" | "user_input_resolved",
    phaseId?: string,
    taskId?: string,
  ) => void;
}

/**
 * Owns the pending-interaction resume handler of the Mission Room: validates
 * the user's answer (or permission decision), writes any vault credentials,
 * resumes the mission, and reports failures back into `controlError`.
 */
export function useMissionInteractionSubmit(
  params: UseMissionInteractionSubmitParams,
) {
  const {
    workflowId,
    detail,
    interactionCredentials,
    interactionResponse,
    interactionConfigurationReady,
    interactionSubmitting,
    setInteractionSubmitting,
    setDismissedInteractionKey,
    permissionScope,
    setControlError,
    updateMissionStatus,
    refreshDetail,
    appendOptimisticUserResponse,
  } = params;

  const handleMissionInteractionSubmit = async (
    decision?: "granted" | "denied",
    options: { configurationProvided?: boolean } = {},
  ) => {
    const pending = detail?.output?.outputs?.pendingInteraction;
    if (!pending || interactionSubmitting) return;
    const secretKeys =
      pending.kind === "user_input" ? secretKeysForInteraction(pending) : [];
    const configureInSettings =
      pending.kind === "user_input" && secretKeys.length > 0;
    const configurationProvided =
      pending.kind === "user_input" && options.configurationProvided === true;
    const credentialRequest =
      pending.kind === "user_input" ? pending.credentialRequest : undefined;
    const hasProvidedCredentials =
      Boolean(credentialRequest) &&
      secretKeys.every((key) => interactionCredentials[key]?.trim());
    const responseText = interactionResponse.trim();
    if (
      pending.kind === "user_input" &&
      !configureInSettings &&
      !responseText &&
      !configurationProvided
    ) {
      setControlError("Enter a response before continuing.");
      return;
    }
    if (
      configureInSettings &&
      !interactionConfigurationReady &&
      !hasProvidedCredentials
    )
      return;
    const responseMessage =
      pending.kind === "mcp_permission"
        ? `Permission ${decision === "granted" ? "granted" : "denied"}`
        : configureInSettings || configurationProvided
          ? "The requested values were provided securely."
          : responseText;
    setDismissedInteractionKey(
      `${pending.phaseId || ""}:${pending.taskId || ""}:${pending.requestId || ""}:${pending.question || ""}`,
    );
    setInteractionSubmitting(true);
    setControlError(null);
    appendOptimisticUserResponse(
      responseMessage,
      "user",
      pending.phaseId,
      pending.taskId,
    );
    try {
      if (pending.kind === "mcp_permission") {
        if (!decision) return;
        const result = await postJSON<{ status: string }>(
          `/api/temporal/missions/${encodeURIComponent(workflowId)}/start`,
          {
            permissionDecision: decision,
            ...(decision === "granted" && permissionScope
              ? { permissionScope }
              : {}),
          },
        );
        updateMissionStatus(workflowId, result.status);
      } else {
        await resumeUserInputInteraction({
          workflowId,
          configureInSettings,
          configurationProvided,
          credentialRequest,
          interactionConfigurationReady,
          secretKeys,
          interactionCredentials,
          responseMessage,
          updateMissionStatus,
        });
      }
      await refreshDetail(workflowId);
    } catch (error) {
      setDismissedInteractionKey(null);
      setControlError(interactionErrorText(error));
    } finally {
      setInteractionSubmitting(false);
    }
  };

  return { handleMissionInteractionSubmit };
}

/** Error text for a failed interaction submit (prefers the API error body). */
export function interactionErrorText(error: unknown): string {
  const body =
    error instanceof ApiError && error.body && typeof error.body === "object"
      ? (error.body as { error?: unknown })
      : undefined;
  if (typeof body?.error === "string" && body.error.trim()) return body.error;
  return error instanceof Error
    ? error.message
    : "Failed to resume the mission";
}

async function resumeUserInputInteraction(args: {
  workflowId: string;
  configureInSettings: boolean;
  configurationProvided: boolean;
  credentialRequest: { toolId: string } | undefined;
  interactionConfigurationReady: boolean;
  secretKeys: string[];
  interactionCredentials: Record<string, string>;
  responseMessage: string;
  updateMissionStatus: (identifier: string, status: string) => void;
}): Promise<void> {
  const {
    workflowId,
    configureInSettings,
    configurationProvided,
    credentialRequest,
    interactionConfigurationReady,
    secretKeys,
    interactionCredentials,
    responseMessage,
    updateMissionStatus,
  } = args;
  if ((configureInSettings && credentialRequest) || configurationProvided) {
    if (!interactionConfigurationReady && credentialRequest) {
      for (const key of secretKeys) {
        await putJSON(
          `/api/vault/secrets/name/${encodeURIComponent(`tool:${credentialRequest.toolId}:${key}`)}`,
          {
            plaintext: interactionCredentials[key],
            // The vault scopes by the authenticated user's token tenant.
            tenantId: getAuthTenantId() ?? undefined,
          },
        );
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
