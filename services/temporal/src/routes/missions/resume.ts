import { Request, Response } from "express";
import {
  MissionClient,
  isMissionAwaitingInputError,
} from "../../client/MissionClient";
import { Stage7Error, logger } from "@stage7/shared";
import { assertMissionInScope } from "./scope";

interface ResumeBody {
  clarificationAnswers?: unknown;
  interactionResponse?: unknown;
  useConfiguredCredentials?: unknown;
  permissionDecision?: unknown;
  permissionScope?: unknown;
}

type ResumeContinuation = {
  clarificationAnswers?: string[];
  interactionResponse?: string;
  useConfiguredCredentials?: boolean;
  permissionDecision?: "granted" | "denied";
  permissionScope?: "task" | "assistant" | "all_agents";
  headers: Record<string, string>;
};

/**
 * POST /missions/:workflowId/start — resumes a paused/awaiting mission with an
 * optional clarification, interaction response, credential acceptance or
 * permission decision.
 */
export async function handleResumeMission(
  req: Request,
  res: Response,
  client: MissionClient,
  artifactsBase: URL | null,
): Promise<void> {
  const workflowId = req.params.workflowId as string;
  const continuation = parseResumeBody(req.body as ResumeBody, req);

  try {
    await assertMissionInScope(req, workflowId, artifactsBase);
    const status = await client.resumeMission(workflowId, continuation);
    res.status(202).json({ status });
  } catch (error) {
    throw await translateResumeError(error, { req, client, workflowId });
  }
}

function assertClarificationAnswers(value: unknown): asserts value is string[] | undefined {
  if (
    value !== undefined &&
    (!Array.isArray(value) ||
      value.length === 0 ||
      value.some((answer: unknown) => typeof answer !== "string" || !answer.trim()))
  ) {
    throw Stage7Error.badRequest("clarificationAnswers must be a non-empty array of strings");
  }
}

function assertInteractionResponse(value: unknown): asserts value is string | undefined {
  if (value !== undefined && (typeof value !== "string" || !value.trim())) {
    throw Stage7Error.badRequest("interactionResponse must be a non-empty string");
  }
}

function assertUseConfiguredCredentials(value: unknown): asserts value is boolean | undefined {
  if (value !== undefined && typeof value !== "boolean") {
    throw Stage7Error.badRequest("useConfiguredCredentials must be a boolean");
  }
}

function assertPermissionDecision(value: unknown): asserts value is "granted" | "denied" | undefined {
  if (value !== undefined && value !== "granted" && value !== "denied") {
    throw Stage7Error.badRequest("permissionDecision must be granted or denied");
  }
}

function assertPermissionScope(value: unknown): asserts value is "task" | "assistant" | "all_agents" | undefined {
  if (
    value !== undefined &&
    value !== "task" && value !== "assistant" && value !== "all_agents"
  ) {
    throw Stage7Error.badRequest("permissionScope must be task, assistant, or all_agents");
  }
}

function validateResumeBody(body: ResumeBody): asserts body is ResumeBody & Omit<ResumeContinuation, "headers"> {
  assertClarificationAnswers(body.clarificationAnswers);
  assertInteractionResponse(body.interactionResponse);
  assertUseConfiguredCredentials(body.useConfiguredCredentials);
  assertPermissionDecision(body.permissionDecision);
  assertPermissionScope(body.permissionScope);
}

function parseResumeBody(body: ResumeBody, req: Request): ResumeContinuation {
  validateResumeBody(body);
  const { clarificationAnswers, interactionResponse, useConfiguredCredentials } = body;
  const { permissionDecision, permissionScope } = body;
  return {
    ...(clarificationAnswers
      ? { clarificationAnswers }
      : {}),
    ...(interactionResponse ? { interactionResponse } : {}),
    ...(useConfiguredCredentials !== undefined
      ? { useConfiguredCredentials }
      : {}),
    ...(permissionDecision
      ? { permissionDecision }
      : {}),
    ...(permissionScope
      ? { permissionScope }
      : {}),
    headers: continuationHeaders(req),
  };
}

function continuationHeaders(req: Request): Record<string, string> {
  const headers = req.headers;
  return {
    ...(typeof headers.authorization === "string"
      ? { authorization: headers.authorization }
      : {}),
    ...(typeof headers["x-stage7-tenant-id"] === "string"
      ? { "x-stage7-tenant-id": headers["x-stage7-tenant-id"] }
      : {}),
  };
}

async function translateResumeError(
  error: unknown,
  ctx: { req: Request; client: MissionClient; workflowId: string },
): Promise<Stage7Error> {
  const { req, client, workflowId } = ctx;
  if (
    error instanceof Error &&
    /another process still owns its execution lease/i.test(error.message)
  ) {
    return new Stage7Error(
      "The mission is still owned by another execution process; retry shortly",
      409,
      { status: "resuming", retryable: true },
    );
  }
  // The mission is waiting on an answer: that is the client's to resolve, not
  // a server fault, so report it as a conflict with the pending question.
  if (isMissionAwaitingInputError(error)) {
    const question =
      error instanceof Error && "question" in error
        ? (error as { question?: string }).question
        : undefined;
    const pendingInteraction = (await client.getMissionResult(workflowId))
      ?.output as
      { outputs?: { pendingInteraction?: { question?: string } } } | undefined;
    return new Stage7Error(
      "A response is required before this mission can resume",
      409,
      {
        status: "awaiting_input",
        question:
          question ?? pendingInteraction?.outputs?.pendingInteraction?.question,
      },
    );
  }
  // The resume catch-all never ships a raw stack or an internal identifier.
  // A Stage7Error raised by the resume path already carries a client-safe,
  // actionable message and the right status (422 when the operator's input
  // or configuration is the problem, 502/503 when a dependency is). Anything
  // else is genuinely unexpected and keeps the fixed, request-id-joinable
  // envelope below.
  if (error instanceof Stage7Error) {
    logger.error(
      {
        workflowId,
        requestId: req.id,
        statusCode: error.statusCode,
        err: error.message,
        details: error.details,
      },
      "Mission resume rejected",
    );
    return new Stage7Error(error.message, error.statusCode, {
      ...error.details,
      workflowId,
      requestId: req.id,
    });
  }
  logger.error(
    {
      workflowId,
      requestId: req.id,
      err: error instanceof Error ? error.message : String(error),
    },
    "Mission resume failed",
  );
  return new Stage7Error("Mission could not resume.", 500, {
    workflowId,
    requestId: req.id,
  });
}


