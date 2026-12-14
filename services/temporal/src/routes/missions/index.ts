console.log('missions route module loaded');
import { MissionOrchestrator } from '../../planner/MissionOrchestrator';
import { Router, Request, Response } from 'express';
import { MissionClient, isMissionAwaitingInputError } from '../../client/MissionClient';
import { WorkflowInput, MissionTaskCheckpoint, MissionPendingInteraction } from '../../types/workflow';
import { asyncHandler, requestTenantId, requestUserId, requireTenantContext, Stage7Error, PlanSchema, logger, httpRequest, interServiceTimeoutMs } from '@stage7/shared';
import { getMissionResumeProgress } from '../../recovery/missionProgress';
import { missionRecurrenceSchema } from '../../schedules/missionRecurrence';
import {
  createMissionSchedule,
  disableMissionSchedule,
  listMissionSchedules,
  recordScheduleMission,
  stopMissionSchedule,
} from '../../schedules/missionScheduler';

function validateServiceUrl(url: string | undefined): URL | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const hostname = parsed.hostname.toLowerCase();
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) return null;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
      const parts = hostname.split('.').map(Number);
      if (parts.some((p) => p > 255)) return null;
      if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return null;
      if (parts[0] === 192 && parts[1] === 168) return null;
      if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return null;
      if (parts[0] === 169 && parts[1] === 254) return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export const missionClient = new MissionClient();
const client = missionClient;
const artifactsBase = validateServiceUrl(process.env.ARTIFACTS_URL);

/**
 * The scope a user-facing mission read/control route may act in
 * (multi-tenancy + OD-25 D2). A request that carries verified identity headers
 * is scoped to its tenant and user; a service caller (no identity) is unscoped
 * and sees the deployment, as internal dispatchers always did.
 */
interface MissionScope {
  tenantId?: string;
  owner?: string;
}

function missionScope(req: Request): MissionScope {
  const tenantId = requestTenantId(req);
  const owner = requestUserId(req);
  return { ...(tenantId ? { tenantId } : {}), ...(owner ? { owner } : {}) };
}

function isScoped(scope: MissionScope): boolean {
  return Boolean(scope.tenantId || scope.owner);
}

/**
 * The persisted mission record for this workflow, as seen from the caller's
 * scope — or undefined when it does not exist there. The artifacts service is
 * the source of the mission's tenantId/createdBy, so it is queried with the
 * same identity headers the caller presented.
 */
async function scopedMissionRecord(workflowId: string, scope: MissionScope): Promise<Record<string, unknown> | undefined> {
  if (!isScoped(scope)) return undefined; // unscoped callers act without this check
  if (!artifactsBase) {
    throw new Stage7Error('Mission scope cannot be verified: artifacts service is not configured', 503);
  }
  const missionId = workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;
  try {
    const response = await httpRequest(`${artifactsBase.origin}/api/artifacts/missions/${encodeURIComponent(missionId)}`, {
      timeoutMs: interServiceTimeoutMs(),
      headers: {
        ...(scope.tenantId ? { 'x-stage7-tenant-id': scope.tenantId } : {}),
        ...(scope.owner ? { 'x-stage7-user-id': scope.owner } : {}),
      },
    });
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Stage7Error('Mission scope could not be verified', 503);
    }
    const record = await response.json();
    return record && typeof record === 'object' ? (record as Record<string, unknown>) : undefined;
  } catch (err) {
    if (err instanceof Stage7Error) throw err;
    throw new Stage7Error('Mission scope could not be verified', 503);
  }
}

/**
 * Refuses a mission control/read action on a mission outside the caller's
 * scope. A miss is reported as 404 so the endpoint does not confirm that a
 * foreign mission exists.
 */
async function assertMissionInScope(req: Request, workflowId: string): Promise<void> {
  const scope = missionScope(req);
  if (!isScoped(scope)) return;
  const record = await scopedMissionRecord(workflowId, scope);
  if (!record) {
    throw Stage7Error.notFound('Mission not found');
  }
}

const router: Router = Router();
router.use(requireTenantContext());

router.post(
  '/missions',
  asyncHandler(async (req: Request, res: Response) => {
    logger.info('missions route handler called');
    const {
      missionId,
      prompt,
      tenantId,
      assistantId,
      createdBy,
      contextChunks,
      metadata,
      cronSchedule: requestedCronSchedule,
      recurrence,
    } = req.body;

    if (!missionId || !prompt) {
      throw Stage7Error.badRequest('missionId and prompt are required');
    }
    if (requestedCronSchedule !== undefined) {
      throw Stage7Error.badRequest('Use recurrence settings instead of a cronSchedule string.');
    }
    let parsedRecurrence;
    if (recurrence !== undefined) {
      const result = missionRecurrenceSchema.safeParse(recurrence);
      if (!result.success) {
        throw Stage7Error.badRequest('recurrence must specify a valid daily, weekly, or monthly schedule.');
      }
      parsedRecurrence = result.data;
    }

    const input: WorkflowInput = {
      missionId,
      // The tenant is a fact from the verified token, never the body: a client
      // cannot create a mission inside another tenant. A service caller with no
      // identity keeps the explicit body value (scheduler/event dispatchers).
      tenantId: requestTenantId(req) || tenantId || 'tenant-1',
      assistantId: assistantId || '',
      createdBy: requestUserId(req)
        || (typeof createdBy === 'string' && createdBy.trim() ? createdBy.trim() : undefined),
      prompt,
      contextChunks,
      metadata,
    };

    let schedule;
    if (parsedRecurrence) schedule = await createMissionSchedule(input, parsedRecurrence);
    let workflowId: string;
    try {
      workflowId = await client.startMission(input);
      if (schedule) await recordScheduleMission(schedule.scheduleId, input.missionId);
    } catch (error) {
      if (schedule) {
        try {
          await disableMissionSchedule(schedule.scheduleId);
        } catch (cleanupError) {
          logger.error(
            { scheduleId: schedule.scheduleId, error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) },
            'Failed to disable recurring schedule after mission start failure',
          );
        }
      }
      if (error instanceof Stage7Error) throw error;
      // OD-19 D3: the scheduler boundary answers a typed, safe 503; the real
      // cause stays in the log, joinable to the client response by requestId.
      logger.error(
        { missionId, requestId: req.id, err: error instanceof Error ? error.message : String(error) },
        'Mission start failed',
      );
      throw new Stage7Error('Mission could not start: the workflow scheduler is unreachable.', 503, { missionId });
    }

    res.status(202).json({
      workflowId,
      status: 'started',
      ...(schedule ? { scheduleId: schedule.scheduleId, nextRunAt: schedule.nextRunAt } : {}),
    });
  }),
);

router.post(
  '/missions/:workflowId/retry',
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;
    const { retryPrompt, userGuidance } = req.body as { retryPrompt?: string; userGuidance?: string };

    const original = await client.getMissionResult(workflowId);
    if (!original) {
      throw Stage7Error.notFound('Mission not found');
    }
    if (original.status !== 'failed' && original.status !== 'incomplete' && original.status !== 'canceled') {
      throw Stage7Error.badRequest(`Cannot retry mission with status: ${original.status}`);
    }

    const originalPrompt = (original.input?.prompt || '')
      .replace(/\n*--- RETRY GUIDANCE ---[\s\S]*?--- END RETRY GUIDANCE ---/g, '')
      .trimEnd();
    const guidance = retryPrompt || userGuidance || '';

    // A retry must know completed work so it does not replay side effects.
    const missionId = original.missionId;
    if (!artifactsBase) {
      throw new Stage7Error('Cannot safely retry without the Artifacts persistence service.', 503, { missionId });
    }
    let progress;
    try {
      const planResponse = await httpRequest(
        `${artifactsBase.origin}/api/artifacts/missions/${encodeURIComponent(missionId)}/plan`,
        { timeoutMs: interServiceTimeoutMs() },
      );
      if (planResponse.status === 404) {
        // The mission failed before a plan was ever persisted, so there is no
        // completed work to protect and no side effect to replay. Retrying
        // from the start is safe; refusing the retry would leave the mission
        // permanently unrecoverable.
        logger.info({ missionId }, 'No persisted plan for mission; retrying from the start');
        progress = { checkpoint: { version: 1, completedPhases: [], completedTasks: [] } };
      } else if (!planResponse.ok) {
        throw new Error(`Artifacts returned HTTP ${planResponse.status}`);
      } else {
        progress = getMissionResumeProgress(PlanSchema.parse(await planResponse.json()));
      }
    } catch (error) {
      const details = error instanceof Error ? error.message : String(error);
      logger.error({ missionId, error: details }, 'Cannot load persisted mission progress for retry');
      throw new Stage7Error(
        'Cannot safely retry mission because its persisted plan and completed work could not be loaded.',
        503,
        { missionId },
      );
    }
    const completedPhases = progress.checkpoint.completedPhases || [];
    const completedTasks: MissionTaskCheckpoint[] = progress.checkpoint.completedTasks || [];
    const { resumeFromPhaseId, resumeFromTaskId } = progress;
    const retryCount = (original.input?.metadata?.retryCount as number) || 0;

    logger.info('missions route handler called');
    const input: WorkflowInput = {
      missionId: missionId, // Keep the same mission ID
      tenantId: original.input?.tenantId || '',
      assistantId: original.input?.assistantId || '',
      createdBy: original.input?.createdBy,
      prompt: originalPrompt,
      contextChunks: original.input?.contextChunks,
      retryGuidance: guidance,
      metadata: {
        ...original.input?.metadata,
        retryCount: retryCount + 1,
        retriedFrom: workflowId,
        retriedAt: Date.now(),
        retryGuidance: guidance,
      },
      completedPhases,
      completedTasks,
      resumeFromPhaseId,
      resumeFromTaskId,
    };

    const newWorkflowId = await client.startMission(input);

    res.status(202).json({ 
      workflowId: newWorkflowId, 
      status: 'started',
      missionId,
      retriedFrom: workflowId,
      retryCount: retryCount + 1,
      resumeFromPhaseId,
      resumeFromTaskId,
      completedPhasesCount: completedPhases.length,
      completedTasksCount: completedTasks.length,
    });
  }),
);

router.post(
  '/watches/:watchId/run',
  asyncHandler(async (req: Request, res: Response) => {
    const watchId = req.params.watchId as string
    if (!watchId) throw Stage7Error.badRequest('watchId required')
    const workflowId = await client.startWatch(watchId)
    res.status(202).json({ workflowId, status: 'started' })
  }),
)

router.get(
  '/missions',
  asyncHandler(async (req: Request, res: Response) => {
    const result = await client.listMissions();
    const scope = missionScope(req);
    // List responses are filtered in-process to the caller's scope. The
    // artifacts service serves the unscoped service listing, so a user's view
    // must narrow it to their own tenant/user missions.
    const visible = !isScoped(scope)
      ? result
      : result.filter((mission) => {
          const record = mission as unknown as { tenantId?: string; createdBy?: string };
          if (scope.tenantId && record.tenantId !== scope.tenantId) return false;
          if (scope.owner && record.createdBy && record.createdBy !== scope.owner) return false;
          return true;
        });
    res.json({ missions: visible });
  }),
);

router.get(
  '/missions/recurring',
  asyncHandler(async (_req: Request, res: Response) => {
    const schedules = await listMissionSchedules();
    res.json({ schedules });
  }),
);

router.post(
  '/missions/recurring/:scheduleId/stop',
  asyncHandler(async (req: Request, res: Response) => {
    const stopped = await stopMissionSchedule(req.params.scheduleId as string);
    if (!stopped) throw Stage7Error.notFound('Recurring mission schedule not found');
    res.json({ status: 'stopped' });
  }),
);

router.get(
  '/missions/:workflowId',
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;

    await assertMissionInScope(req, workflowId);
    const result = await client.getMissionResult(workflowId);

    if (!result) {
      throw Stage7Error.notFound('Workflow not found');
    }

    res.json(result);
  }),
);

router.post(
  '/missions/:workflowId/terminate',
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;

    await assertMissionInScope(req, workflowId);
    const status = await client.terminateMission(workflowId);
    if (status === 'stopping') {
      res.status(202).json({ status });
      return;
    }
    res.status(204).send();
  }),
);

router.post(
  '/missions/:workflowId/start',
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;
    const clarificationAnswers = req.body?.clarificationAnswers;
    const interactionResponse = req.body?.interactionResponse;
    const useConfiguredCredentials = req.body?.useConfiguredCredentials;
    const permissionDecision = req.body?.permissionDecision;
    const permissionScope = req.body?.permissionScope;
    if (
      clarificationAnswers !== undefined
      && (!Array.isArray(clarificationAnswers)
        || clarificationAnswers.length === 0
        || clarificationAnswers.some((answer: unknown) => typeof answer !== 'string' || !answer.trim()))
    ) {
      throw Stage7Error.badRequest('clarificationAnswers must be a non-empty array of strings');
    }
    if (interactionResponse !== undefined && (typeof interactionResponse !== 'string' || !interactionResponse.trim())) {
      throw Stage7Error.badRequest('interactionResponse must be a non-empty string');
    }
    if (useConfiguredCredentials !== undefined && typeof useConfiguredCredentials !== 'boolean') {
      throw Stage7Error.badRequest('useConfiguredCredentials must be a boolean');
    }
    if (permissionDecision !== undefined && permissionDecision !== 'granted' && permissionDecision !== 'denied') {
      throw Stage7Error.badRequest('permissionDecision must be granted or denied');
    }
    if (permissionScope !== undefined && !['task', 'assistant', 'all_agents'].includes(permissionScope)) {
      throw Stage7Error.badRequest('permissionScope must be task, assistant, or all_agents');
    }
    let status: 'running' | 'resuming';
    try {
      await assertMissionInScope(req, workflowId);
      status = await client.resumeMission(workflowId, {
        ...(clarificationAnswers ? { clarificationAnswers } : {}),
        ...(interactionResponse ? { interactionResponse } : {}),
        ...(useConfiguredCredentials !== undefined ? { useConfiguredCredentials } : {}),
        ...(permissionDecision ? { permissionDecision } : {}),
        ...(permissionScope ? { permissionScope } : {}),
        headers: {
          ...(typeof req.headers.authorization === 'string' ? { authorization: req.headers.authorization } : {}),
          ...(typeof req.headers['x-stage7-tenant-id'] === 'string' ? { 'x-stage7-tenant-id': req.headers['x-stage7-tenant-id'] } : {}),
        },
      });
    } catch (error) {
      if (error instanceof Error && /another process still owns its execution lease/i.test(error.message)) {
        throw new Stage7Error(
          'The mission is still owned by another execution process; retry shortly',
          409,
          { status: 'resuming', retryable: true },
        );
      }
      // The mission is waiting on an answer: that is the client's to resolve, not
      // a server fault, so report it as a conflict with the pending question.
      if (isMissionAwaitingInputError(error)) {
        const question = error instanceof Error && 'question' in error
          ? (error as { question?: string }).question
          : undefined;
        const pendingInteraction = (await client.getMissionResult(workflowId))?.output as
          | { outputs?: { pendingInteraction?: { question?: string } } }
          | undefined;
        throw new Stage7Error(
          'A response is required before this mission can resume',
          409,
          {
            status: 'awaiting_input',
            question: question ?? pendingInteraction?.outputs?.pendingInteraction?.question,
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
          { workflowId, requestId: req.id, statusCode: error.statusCode, err: error.message, details: error.details },
          'Mission resume rejected',
        );
        throw new Stage7Error(error.message, error.statusCode, {
          ...error.details,
          workflowId,
          requestId: req.id,
        });
      }
      logger.error(
        { workflowId, requestId: req.id, err: error instanceof Error ? error.message : String(error) },
        'Mission resume failed',
      );
      throw new Stage7Error('Mission could not resume.', 500, { workflowId, requestId: req.id });
    }
    res.status(202).json({ status });
  }),
);

router.post(
  '/missions/:workflowId/pause',
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;
    await assertMissionInScope(req, workflowId);
    const status = await client.pauseMission(workflowId);
    res.status(status === 'paused' ? 200 : 202).json({ status });
  }),
);

router.post(
  '/missions/:workflowId/stop',
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;
    await assertMissionInScope(req, workflowId);
    const status = await client.terminateMission(workflowId);
    res.status(status === 'stopping' ? 202 : 200).json({ status });
  }),
);

router.delete(
  '/missions/:workflowId',
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;

    await assertMissionInScope(req, workflowId);
    const outcome = await client.deleteMission(workflowId);
    if (outcome === 'stopping') {
      // The mission is still winding down. The runner removes its persisted
      // artifacts, including the live feed events, once it has finalized.
      res.status(202).json({ status: 'stopping' });
      return;
    }

    res.status(204).send();
  }),
);

router.post(
  '/missions/:workflowId/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const workflowId = req.params.workflowId as string;
    const { content, role } = req.body as { content?: string; role?: string };
    const missionId = workflowId.startsWith('mission-') ? workflowId.slice(8) : workflowId;

    if (!content || typeof content !== 'string') {
      throw Stage7Error.badRequest('content is required');
    }

    const event = {
      type: role === 'user' ? 'user' : 'user_message',
      missionId,
      workflowId,
      timestamp: Date.now(),
      data: { content, role: role || 'user' },
    };

    // The broadcast persists the event as well, so the message is recorded once.
    await client.broadcastMissionUpdate(event, { requirePersistence: true });

    // A reply to a mission that is blocked on a question must resolve that
    // interaction. Check the persisted state before the in-process orchestrator
    // so a reply is never absorbed as conversation-only while a task waits.
    if (role === 'user') {
      try {
        const result = await client.getMissionResult(workflowId);
        const pendingInteraction = (result?.output as { outputs?: { pendingInteraction?: MissionPendingInteraction } | undefined } | undefined)?.outputs?.pendingInteraction;
        if (result?.status === 'awaiting_review' && pendingInteraction?.kind === 'user_input') {
          // Every reply is the continuation response, whether it answers the
          // question, corrects the approach, or changes the goal. Classifying
          // first previously stranded feedback and "unclear" replies.
          await client.resumeMission(workflowId, { interactionResponse: content, continueWithMessage: true });
          res.status(202).json({ status: 'resuming' });
          return;
        }

        const active = MissionOrchestrator.getActive(missionId);
        if (active) {
          try {
            const handled = await active.orchestrator.handleUserMessage(active.ctx, content);
            res.status(202).json({ status: 'accepted', acknowledgement: handled.acknowledgement, response: handled.response });
            return;
          } catch (err) {
            logger.error({ missionId, error: err instanceof Error ? err.message : String(err) }, 'Failed to process active mission message');
            res.status(500).json({ error: 'The mission received the message but could not process it.' });
            return;
          }
        }

        // Even when the persisted status is not yet awaiting_review, a user
        // message is still treated as a resume signal. resumeMission validates
        // state and throws if the mission cannot be resumed.
        await client.resumeMission(workflowId, { interactionResponse: content });
        res.status(202).json({ status: 'resuming' });
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error({ missionId, workflowId, error: message }, 'Failed to resume mission from user message');
        res.status(409).json({ status: 'not_resumed', error: message });
        return;
      }
    }

    res.status(202).json({ status: 'accepted' });
  }),
);

export default router;
