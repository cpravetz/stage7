import {
  friendlyMissionError,
  missionGapText,
  missionReviewMessage,
  userFacingTaskTitle,
} from "../utils/missionEvents";

/** Sanitizes the `question_asked` payload down to a plain, readable prompt. */
function cleanQuestion(raw: string): string {
  let q = raw;
  try {
    const p = JSON.parse(q);
    if (p && typeof p.question === "string") q = p.question;
  } catch {
    // not JSON; use as-is
  }
  return q
    .replace(/^\s*\[secret:[a-z0-9_-]+\]\s*/i, "")
    .replace(/__ASK_USER__:\s*/g, "")
    .replace(/\{[\s\S]*\.\.\.[\s\S]*\}/g, "")
    .replace(/[{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Derives the human-readable message for a feed event when the wire payload
 * carries no explicit `message`. One switch per event type so each type's
 * wording lives in a single place.
 */
export function deriveFeedMessage(
  type: string,
  data: Record<string, unknown>,
  raw: Record<string, unknown>,
): string {
  switch (type) {
    case "planner_started":
      return (
        (typeof data.reason === "string" && data.reason.trim()) ||
        (typeof data.thought === "string" && data.thought.trim()) ||
        "Planning mission..."
      );
    case "planner_progress": {
      const attempt =
        data.attempt !== undefined ? ` (attempt ${String(data.attempt)})` : "";
      const reason = String(
        data.reason || data.thought || data.text || "",
      ).trim();
      return reason
        ? `Planning update${attempt}: ${reason.slice(0, 200)}`
        : `Planning update${attempt}`;
    }
    case "clarification_needed":
      return `The planner needs clarification: ${(data.questions as string[])?.join(" ") || ""}`.trim();
    case "phase_plan_amended": {
      const gaps = Array.isArray(data.gaps)
        ? data.gaps
            .filter((gap): gap is string => typeof gap === "string")
            .slice(0, 2)
        : [];
      const task =
        data.task && typeof data.task === "object"
          ? (data.task as Record<string, unknown>)
          : undefined;
      const taskTitle =
        typeof task?.title === "string" ? task.title.trim() : "";
      const gapText = missionGapText(gaps).slice(0, 240);
      return (
        `Phase plan amended: ${(data.phaseId as string) || ""}` +
        (gapText ? ` — Review noted: ${gapText}.` : "") +
        (taskTitle ? ` Follow-up task added: ${taskTitle}.` : "")
      );
    }
    case "cost_estimate":
      return `Model call: ${(data.model as string) || "unknown model"}${data.tokensUsed ? ` (${String(data.tokensUsed)} tokens)` : ""}`;
    case "plan_generated": {
      const nested = data.data as Record<string, unknown> | undefined;
      const planSource =
        typeof data.planSource === "string"
          ? data.planSource
          : typeof nested?.planSource === "string"
            ? String(nested.planSource)
            : "";
      const reason = typeof data.reason === "string" ? data.reason.trim() : "";
      return (
        reason || (planSource === "loaded" ? "Plan loaded" : "Plan generated")
      );
    }
    case "phase_started":
      return `Phase started: ${(data.phaseName as string) || (data.phaseId as string) || ""}`.trim();
    case "phase_completed":
      return `Phase completed: ${(data.phaseName as string) || (data.phaseId as string) || ""}`.trim();
    case "phase_approved":
      return `Phase approved: ${(data.phaseId as string) || ""}`.trim();
    case "phase_rejected":
      return `Phase rejected: ${(data.phaseId as string) || ""} — ${(data.reason as string) || ""}`.trim();
    case "approval_requested": {
      const base = `Approval requested: ${(data.phaseName as string) || (data.phaseId as string) || ""}`;
      return data.question ? `${base} — ${data.question as string}` : base;
    }
    case "question_asked": {
      const q = cleanQuestion(
        typeof data.question === "string" ? data.question : "",
      );
      return q ? `Agent needs your input: ${q}` : "Agent needs your input";
    }
    case "permission_required": {
      const permission = data.permission as Record<string, unknown> | undefined;
      const toolName =
        permission &&
        typeof permission === "object" &&
        typeof permission.toolName === "string"
          ? permission.toolName
          : undefined;
      return `Agent requests permission${toolName ? ` to use ${toolName}` : ""}`;
    }
    case "approval_approved":
      return `Phase approved: ${(data.phaseId as string) || ""}`;
    case "approval_rejected":
      return `Phase rejected: ${(data.phaseId as string) || ""} — ${(data.reason as string) || ""}`.trim();
    case "task_started":
      return `Task: ${userFacingTaskTitle(data.taskTitle as string, data.taskId as string)}${data.agentRole ? ` (${data.agentRole})` : ""}`.trim();
    case "task_completed":
      return `Task completed: ${userFacingTaskTitle(data.taskTitle as string, data.taskId as string)}`.trim();
    case "task_incomplete":
      return formatTaskOutcome("Task incomplete", data);
    case "task_failed":
      return formatTaskOutcome("Task failed", data);
    case "user":
    case "user_message":
      return (data.content as string) || (data.message as string) || "";
    case "brain_error":
      return `Brain error${(data.provider as string) ? ` (${data.provider})` : ""}: ${(data.error as string) || ""}`.trim();
    case "mission_started":
      return "Mission started";
    case "mission_completed":
      return "Mission completed";
    case "mission_canceled":
      return "Mission canceled";
    case "mission_paused":
      return "Mission paused";
    case "mission_resumed":
      return "Mission resumed";
    case "mission_failed":
      return `Mission failed: ${friendlyMissionError((raw.error as string) || (data.error as string) || "")}`.trim();
    case "mission_incomplete":
      return deriveMissionIncompleteMessage(data);
    case "mission_needs_review":
      return missionReviewMessage(data);
    case "agent_delegation": {
      const to =
        typeof data.to === "string"
          ? data.to
          : typeof data.agentId === "string"
            ? data.agentId
            : "";
      const content =
        typeof data.content === "string"
          ? data.content
          : typeof data.message === "string"
            ? data.message
            : "";
      return content || (to ? `Delegated to ${to}` : "Delegated user request");
    }
    case "agent_acknowledgement": {
      const content =
        typeof data.content === "string"
          ? data.content
          : typeof data.message === "string"
            ? data.message
            : typeof data.text === "string"
              ? data.text
              : "";
      return content || "Acknowledged";
    }
    case "agent_response": {
      const content =
        typeof data.content === "string"
          ? data.content
          : typeof data.response === "string"
            ? data.response
            : typeof data.message === "string"
              ? data.message
              : "";
      return content || "Agent response";
    }
    case "agent_error": {
      const err =
        typeof data.error === "string"
          ? data.error
          : typeof data.message === "string"
            ? data.message
            : "";
      return err ? `Agent error: ${friendlyMissionError(err)}` : "Agent error";
    }
    case "tool":
      return (data.tool as string) || (data.name as string) || "Tool call";
    case "monologue":
      return (
        (data.text as string) ||
        (data.thought as string) ||
        (data.content as string) ||
        "Thinking..."
      );
    case "system":
      return (
        (data.message as string) || (raw.message as string) || "System event"
      );
    default:
      if (data.message) return String(data.message);
      if (data.prompt) return `Prompt: ${String(data.prompt).slice(0, 80)}`;
      return type;
  }
}

function formatTaskOutcome(
  label: string,
  data: Record<string, unknown>,
): string {
  const reason = friendlyMissionError((data.error as string) || "");
  return `${label}: ${userFacingTaskTitle(data.taskTitle as string, data.taskId as string)}${reason ? ` — ${reason}` : ""}`.trim();
}

function deriveMissionIncompleteMessage(data: Record<string, unknown>): string {
  if (data.recoverable === true) {
    const reason =
      typeof data.reason === "string" && data.reason.trim()
        ? data.reason.trim()
        : "A temporary service problem interrupted the work.";
    return `Mission paused on a recoverable problem: ${reason} The mission keeps its saved progress and can continue without losing completed work.`;
  }
  const reason = typeof data.reason === "string" ? data.reason : "";
  const gapText = Array.isArray(data.gaps)
    ? missionGapText(
        data.gaps.filter((gap): gap is string => typeof gap === "string"),
      )
    : "";
  const friendlyReason = gapText || friendlyMissionError(reason);
  return friendlyReason
    ? `Mission paused safely: ${friendlyReason} Resume to continue remaining work.`
    : "Mission paused safely while its remaining work is being recovered.";
}
