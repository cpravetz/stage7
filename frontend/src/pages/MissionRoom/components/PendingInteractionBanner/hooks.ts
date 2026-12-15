import {
  displayInteractionQuestion,
  hasUsableInteractionQuestion,
  secretKeysForInteraction,
  secretLabelForInteraction,
  type PendingInteraction,
} from "../../utils/missionRoomHelpers";

export interface PendingInteractionDerivedState {
  secretKeys: string[];
  secretQuestion: RegExpMatchArray | null;
  configureInSettings: boolean;
  freeTextInput: boolean;
  unusableInteractionQuestion: boolean;
  hasProvidedCredentials: boolean;
  hasSmtpCredentials: boolean;
  matchedTool: { id: string; name: string } | undefined;
  matchedToolId: string | undefined;
  matchedToolLabel: string;
  configureToolId: string | undefined;
  configureToolLabel: string;
  credentialToolId: string | undefined;
  toolSettingsUrl: string;
  questionText: string;
}

/** Derives all the display flags and tool-match fields the banner renders from. */
export function derivePendingInteractionState(args: {
  pending: PendingInteraction;
  interactionCredentials: Record<string, string>;
  tools: Array<{ id: string; name: string }>;
  toolsLoaded: boolean;
}): PendingInteractionDerivedState {
  const { pending, interactionCredentials, tools, toolsLoaded } = args;
  const secretKeys =
    pending.kind === "user_input" ? secretKeysForInteraction(pending) : [];
  const secretQuestion =
    pending.kind === "user_input"
      ? (pending.question?.match(/^\s*\[secret:([a-z0-9_-]+)\]\s*(.*)$/i) ??
        null)
      : null;
  const configureInSettings =
    pending.kind === "user_input" && secretKeys.length > 0;
  const freeTextInput =
    pending.kind === "user_input" &&
    !configureInSettings &&
    !secretQuestion &&
    hasUsableInteractionQuestion(pending);
  const unusableInteractionQuestion =
    pending.kind === "user_input" &&
    !configureInSettings &&
    !hasUsableInteractionQuestion(pending);
  const hasProvidedCredentials =
    Boolean(pending.credentialRequest) &&
    secretKeys.every((key) => interactionCredentials[key]?.trim());
  const hasSmtpCredentials = secretKeys.some((key) => key.startsWith("smtp_"));
  const questionText = (
    pending.question ||
    pending.permission?.explanation ||
    ""
  ).toLowerCase();
  const matchedTool = toolsLoaded
    ? tools.find(
        (t) =>
          questionText.includes(t.name.toLowerCase()) ||
          questionText.includes(t.id.toLowerCase()),
      )
    : undefined;
  const matchedToolId = matchedTool?.id;
  const matchedToolLabel = matchedTool?.name || "tool";
  const configureToolId =
    pending.credentialRequest?.toolId ||
    (hasSmtpCredentials ? "email_sender" : undefined) ||
    matchedToolId;
  const configureToolLabel =
    pending.credentialRequest?.toolName ||
    matchedToolLabel ||
    (hasSmtpCredentials ? "Email Sender" : "Tool");
  const credentialToolId = pending.credentialRequest?.toolId;
  const toolSettingsUrl = configureToolId
    ? `/tools/${encodeURIComponent(configureToolId)}/config`
    : "/tools";
  return {
    secretKeys,
    secretQuestion,
    configureInSettings,
    freeTextInput,
    unusableInteractionQuestion,
    hasProvidedCredentials,
    hasSmtpCredentials,
    matchedTool,
    matchedToolId,
    matchedToolLabel,
    configureToolId,
    configureToolLabel,
    credentialToolId,
    toolSettingsUrl,
    questionText,
  };
}

/** The question text shown at the top of the user-input section. */
export function interactionQuestionText(
  pending: PendingInteraction,
  secretQuestion: RegExpMatchArray | null,
): string {
  return secretQuestion
    ? secretQuestion[2]
    : displayInteractionQuestion(pending);
}

export { secretLabelForInteraction };
