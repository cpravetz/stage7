import type { Dispatch, SetStateAction } from "react";
import { Link } from "react-router-dom";
import {
  secretLabelForInteraction,
  type PendingInteraction,
} from "../../utils/missionRoomHelpers";
import {
  interactionQuestionText,
  type PendingInteractionDerivedState,
} from "./hooks";

export interface UserInputSectionProps {
  pending: PendingInteraction;
  derived: PendingInteractionDerivedState;
  interactionCredentials: Record<string, string>;
  setInteractionCredentials: Dispatch<SetStateAction<Record<string, string>>>;
  interactionResponse: string;
  setInteractionResponse: Dispatch<SetStateAction<string>>;
  interactionConfigurationReady: boolean;
  setInteractionConfigurationReady: Dispatch<SetStateAction<boolean>>;
  interactionSubmitting: boolean;
  handleMissionInteractionSubmit: (
    decision?: "granted" | "denied",
    options?: { configurationProvided?: boolean },
  ) => Promise<void>;
}

/** The question, credential inputs / free-text reply, and configuration links. */
export function UserInputSection({
  pending,
  derived,
  interactionCredentials,
  setInteractionCredentials,
  interactionResponse,
  setInteractionResponse,
  interactionConfigurationReady,
  setInteractionConfigurationReady,
  interactionSubmitting,
  handleMissionInteractionSubmit,
}: UserInputSectionProps) {
  const {
    secretKeys,
    secretQuestion,
    configureInSettings,
    unusableInteractionQuestion,
    configureToolId,
    configureToolLabel,
    credentialToolId,
    toolSettingsUrl,
  } = derived;

  return (
    <div style={{ marginTop: 10 }}>
      <div style={{ whiteSpace: "pre-wrap" }}>
        {interactionQuestionText(pending, secretQuestion)}
      </div>
      {unusableInteractionQuestion && (
        <p className="muted" style={{ marginTop: 8, color: "#ffeb3b" }}>
          The Agent did not provide a specific question or missing value. No
          safe user response can be inferred.
        </p>
      )}
      {configureInSettings ? (
        <>
          {pending.credentialRequest && (
            <>
              <p className="muted" style={{ margin: "8px 0" }}>
                Values are saved securely in Vault and are not sent in mission
                chat.
              </p>
              {secretKeys.map((key) => (
                <label key={key} style={{ display: "block", marginTop: 8 }}>
                  {secretLabelForInteraction(pending, key)}
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={interactionCredentials[key] || ""}
                    onChange={(event) =>
                      setInteractionCredentials((values) => ({
                        ...values,
                        [key]: event.target.value,
                      }))
                    }
                    disabled={
                      interactionConfigurationReady || interactionSubmitting
                    }
                    style={{ display: "block", width: "100%", marginTop: 4 }}
                  />
                </label>
              ))}
            </>
          )}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {configureToolId ? (
              <Link
                to={toolSettingsUrl}
                rel="noreferrer"
                className="link-button"
              >
                Configure {configureToolLabel}
              </Link>
            ) : (
              <Link
                to={toolSettingsUrl}
                rel="noreferrer"
                className="link-button"
              >
                Browse tool settings
              </Link>
            )}
            <Link to="/vault" rel="noreferrer" className="link-button">
              Open Vault secrets
            </Link>
          </div>
          {credentialToolId && (
            <ul style={{ margin: "8px 0", paddingLeft: 20 }}>
              {secretKeys.map((key) => (
                <li key={key}>
                  <Link
                    to={`/vault?name=${encodeURIComponent(`tool:${credentialToolId}:${key}`)}`}
                    rel="noreferrer"
                  >
                    Configure {secretLabelForInteraction(pending, key)} in Vault
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <label style={{ display: "block", marginTop: 10 }}>
            <input
              type="checkbox"
              checked={interactionConfigurationReady}
              onChange={(event) =>
                setInteractionConfigurationReady(event.target.checked)
              }
            />{" "}
            Use values already saved in Vault.
          </label>
        </>
      ) : secretQuestion ? (
        <p className="muted" style={{ marginTop: 8 }}>
          Provide this value in Tools or Vault before continuing.
        </p>
      ) : unusableInteractionQuestion ? (
        <p className="muted" style={{ marginTop: 8 }}>
          This pending request is not actionable because the Agent omitted the
          specific missing value or authorization.
        </p>
      ) : (
        <>
          <p className="muted" style={{ margin: "8px 0" }}>
            Reply with the specific information requested above. If this
            requires tool or service configuration, configure it in Tools or
            Vault, then explain what you changed so the agent can continue.
          </p>
          <textarea
            value={interactionResponse}
            onChange={(event) => setInteractionResponse(event.target.value)}
            placeholder="Provide the specific information or configuration details the agent requested..."
            rows={3}
            disabled={interactionSubmitting}
            style={{
              display: "block",
              width: "100%",
              marginTop: 8,
              boxSizing: "border-box",
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void handleMissionInteractionSubmit();
              }
            }}
          />
          <div
            style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 }}
          >
            <Link to={toolSettingsUrl} className="link-button">
              Open Tools configuration
            </Link>
            <Link to="/vault" className="link-button">
              Open Vault secrets
            </Link>
          </div>
        </>
      )}
    </div>
  );
}
