import type { Dispatch, SetStateAction } from "react";
import {
  missionAgentRoleLabel,
  userFacingTaskTitle,
} from "../../../utils/missionEvents";
import { type PendingInteraction } from "../utils/missionRoomHelpers";
import { derivePendingInteractionState } from "./PendingInteractionBanner/hooks";
import { UserInputSection } from "./PendingInteractionBanner/UserInputSection";
import { PermissionSection } from "./PendingInteractionBanner/PermissionSection";

export interface PendingInteractionBannerProps {
  pending: PendingInteraction;
  interactionCredentials: Record<string, string>;
  setInteractionCredentials: Dispatch<SetStateAction<Record<string, string>>>;
  interactionResponse: string;
  setInteractionResponse: Dispatch<SetStateAction<string>>;
  interactionConfigurationReady: boolean;
  setInteractionConfigurationReady: Dispatch<SetStateAction<boolean>>;
  interactionSubmitting: boolean;
  permissionScope: string;
  setPermissionScope: Dispatch<SetStateAction<string>>;
  tools: Array<{ id: string; name: string }>;
  toolsLoaded: boolean;
  handleMissionInteractionSubmit: (
    decision?: "granted" | "denied",
    options?: { configurationProvided?: boolean },
  ) => Promise<void>;
  controlError: string | null;
}

export function PendingInteractionBanner({
  pending,
  interactionCredentials,
  setInteractionCredentials,
  interactionResponse,
  setInteractionResponse,
  interactionConfigurationReady,
  setInteractionConfigurationReady,
  interactionSubmitting,
  permissionScope,
  setPermissionScope,
  tools,
  toolsLoaded,
  handleMissionInteractionSubmit,
  controlError,
}: PendingInteractionBannerProps) {
  const derived = derivePendingInteractionState({
    pending,
    interactionCredentials,
    tools,
    toolsLoaded,
  });
  const { configureInSettings, freeTextInput, hasProvidedCredentials } =
    derived;

  return (
    <section
      className="warning-banner"
      style={{
        background: "#000000",
        color: "#ffeb3b",
        border: "2px solid #ef4444",
        borderRadius: "6px",
        padding: "10px 12px",
        fontSize: "14px",
      }}
    >
      <strong>
        {pending.kind === "user_input"
          ? "The Agent needs your input to continue."
          : "The Agent requests permission to use a discovered tool."}
      </strong>
      <div style={{ marginTop: 6 }}>
        Task: {userFacingTaskTitle(pending.taskTitle, pending.taskId)} ·{" "}
        {pending.agentRole ? missionAgentRoleLabel(pending.agentRole) : ""}
      </div>
      {pending.kind === "user_input" && (
        <UserInputSection
          pending={pending}
          derived={derived}
          interactionCredentials={interactionCredentials}
          setInteractionCredentials={setInteractionCredentials}
          interactionResponse={interactionResponse}
          setInteractionResponse={setInteractionResponse}
          interactionConfigurationReady={interactionConfigurationReady}
          setInteractionConfigurationReady={setInteractionConfigurationReady}
          interactionSubmitting={interactionSubmitting}
          handleMissionInteractionSubmit={handleMissionInteractionSubmit}
        />
      )}
      <PermissionSection
        pending={pending}
        permissionScope={permissionScope}
        setPermissionScope={setPermissionScope}
      />
      <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
        {pending.kind === "user_input" ? (
          <>
            <button
              onClick={() => void handleMissionInteractionSubmit()}
              disabled={
                interactionSubmitting ||
                (configureInSettings &&
                  !interactionConfigurationReady &&
                  !hasProvidedCredentials) ||
                (freeTextInput && !interactionResponse.trim())
              }
            >
              {interactionSubmitting
                ? "Continuing..."
                : configureInSettings
                  ? "Save values and continue"
                  : "Send response"}
            </button>
            {freeTextInput && (
              <button
                onClick={() =>
                  void handleMissionInteractionSubmit(undefined, {
                    configurationProvided: true,
                  })
                }
                disabled={interactionSubmitting}
                title="Use when the requested service or configuration was supplied in Tools or Vault"
              >
                I configured it — continue
              </button>
            )}
          </>
        ) : (
          <>
            <button
              onClick={() => void handleMissionInteractionSubmit("granted")}
              disabled={interactionSubmitting || !pending.requestId}
            >
              {interactionSubmitting
                ? "Applying decision..."
                : "Grant and continue"}
            </button>
            <button
              onClick={() => void handleMissionInteractionSubmit("denied")}
              disabled={interactionSubmitting || !pending.requestId}
            >
              Deny
            </button>
          </>
        )}
      </div>
      {controlError && <div className="error-banner">{controlError}</div>}
    </section>
  );
}

export default PendingInteractionBanner;
