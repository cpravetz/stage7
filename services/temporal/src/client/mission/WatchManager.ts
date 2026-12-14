import {
  logger,
  httpRequest as sharedHttpRequest,
  interServiceTimeoutMs as sharedInterServiceTimeoutMs,
} from '@stage7/shared';
import { fetchWatchActivity, runWatchActivity } from '../../activities/watchActivity';
import { runWatchLoop } from '../../workflows/watchLoop';
import { WorkflowInput, WorkflowResult } from '../../types/workflow';
import { TemporalClient } from '../TemporalClient';
import { MissionEventBroadcaster } from './MissionEventBroadcaster';
import { MissionPersistence } from './MissionPersistence';

export type PersistFinalStateFn = (
  input: WorkflowInput,
  result: WorkflowResult,
  startTime: number,
) => Promise<void>;

export interface WatchManagerDeps {
  temporal?: TemporalClient;
  eventBroadcaster?: MissionEventBroadcaster;
  persistFinalState?: PersistFinalStateFn;
  missionPersistence?: MissionPersistence;
  httpRequest?: typeof sharedHttpRequest;
  interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs;
}

export function isWorkflowAlreadyStartedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: unknown; message?: unknown };
  if (candidate.name === 'WorkflowExecutionAlreadyStartedError') return true;
  return typeof candidate.message === 'string' && /\balready started\b/i.test(candidate.message);
}

export interface SingleWatchOutcome {
  status: 'completed' | 'failed';
  output?: unknown;
  error?: string;
  startedAt: number;
  completedAt: number;
}

/**
 * One in-process watch cycle, for the fallback path of the single-shot watch workflow.
 *
 * The durable workflow cannot be invoked directly outside a workflow context, so the fallback calls
 * the activity itself and reports the activity's real outcome rather than assuming success.
 */
async function runSingleWatch(watchId: string): Promise<SingleWatchOutcome> {
  const startedAt = Date.now();
  try {
    const outcome = await runWatchActivity({ watchId });
    const completedAt = Date.now();
    if (outcome && outcome.success === true) {
      return { status: 'completed', output: outcome, startedAt, completedAt };
    }
    return {
      status: 'failed',
      output: outcome,
      error: (outcome && outcome.error) || 'Watch run did not report success',
      startedAt,
      completedAt,
    };
  } catch (err) {
    return {
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
      startedAt,
      completedAt: Date.now(),
    };
  }
}

async function persistFinalStateFromPersistence(
  persistence: MissionPersistence,
  input: WorkflowInput,
  result: WorkflowResult,
  startTime: number,
): Promise<void> {
  const historyStatus: 'pending' | 'running' | 'completed' | 'failed' | 'canceled' | 'awaiting_review' | 'incomplete' =
    result.status === 'completed'
      ? 'completed'
      : result.status === 'failed'
        ? 'failed'
        : result.status === 'canceled'
          ? 'canceled'
        : result.status === 'awaiting_review'
          ? 'awaiting_review'
          : 'incomplete';

  const history: Array<{
    step: number;
    status: 'pending' | 'running' | 'completed' | 'failed' | 'canceled' | 'awaiting_review' | 'incomplete';
    startedAt?: number;
    completedAt?: number;
    result?: unknown;
    error?: string;
  }> = [
    {
      step: 0,
      status: historyStatus,
      startedAt: result.startedAt,
      completedAt: result.completedAt,
      ...(result.status === 'completed' ? { result: result.output } : {}),
        ...(result.status === 'failed' || result.status === 'canceled' ? { error: result.error } : {}),
    },
  ];

  const persistedInput = { ...input };
  delete persistedInput.interactionResponse;
  await persistence.persistMissionState({
    missionId: input.missionId,
    tenantId: input.tenantId || '',
    assistantId: input.assistantId || '',
    status: result.status,
    controlState: result.status === 'canceled' ? 'terminated' : 'running',
    currentStep: 1,
    totalSteps: 1,
    history,
    input: persistedInput,
    output: result.output,
    error: result.error,
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    createdAt: startTime,
    updatedAt: Date.now(),
  });
}

export class WatchManager {
  private readonly temporal: TemporalClient;
  private readonly eventBroadcaster: MissionEventBroadcaster;
  private readonly persistFinalState?: PersistFinalStateFn;
  private readonly httpRequest: typeof sharedHttpRequest;
  private readonly interServiceTimeoutMs: typeof sharedInterServiceTimeoutMs;

  /**
   * Watch ids with an in-process orchestrator currently running. The scheduler polls on an interval
   * and re-offers every enabled watch each time, so without this the fallback path would start a
   * second, third, and nth loop for the same watch and the watch would run once per loop per poll.
   */
  private watchFallbacks = new Map<string, Promise<unknown>>();

  constructor(deps?: WatchManagerDeps);
  constructor(
    temporal?: TemporalClient,
    eventBroadcaster?: MissionEventBroadcaster,
    persistFinalState?: PersistFinalStateFn | MissionPersistence,
    httpRequest?: typeof sharedHttpRequest,
    interServiceTimeoutMs?: typeof sharedInterServiceTimeoutMs,
  );
  constructor(
    depsOrTemporal?: WatchManagerDeps | TemporalClient,
    eventBroadcasterArg?: MissionEventBroadcaster,
    persistFinalStateArg?: PersistFinalStateFn | MissionPersistence,
    httpRequestArg?: typeof sharedHttpRequest,
    interServiceTimeoutMsArg?: typeof sharedInterServiceTimeoutMs,
  ) {
    const deps: WatchManagerDeps = (
      depsOrTemporal
      && typeof depsOrTemporal === 'object'
      && ('temporal' in depsOrTemporal
        || 'eventBroadcaster' in depsOrTemporal
        || 'persistFinalState' in depsOrTemporal
        || 'missionPersistence' in depsOrTemporal
        || 'httpRequest' in depsOrTemporal
        || 'interServiceTimeoutMs' in depsOrTemporal)
    )
      ? depsOrTemporal as WatchManagerDeps
      : {
          temporal: depsOrTemporal as TemporalClient | undefined,
          eventBroadcaster: eventBroadcasterArg,
          persistFinalState: typeof persistFinalStateArg === 'function' ? persistFinalStateArg : undefined,
          missionPersistence: (persistFinalStateArg && typeof persistFinalStateArg === 'object')
            ? persistFinalStateArg as MissionPersistence
            : undefined,
          httpRequest: httpRequestArg,
          interServiceTimeoutMs: interServiceTimeoutMsArg,
        };
    this.temporal = deps.temporal ?? new TemporalClient();
    this.eventBroadcaster = deps.eventBroadcaster ?? new MissionEventBroadcaster();
    this.httpRequest = deps.httpRequest ?? sharedHttpRequest;
    this.interServiceTimeoutMs = deps.interServiceTimeoutMs ?? sharedInterServiceTimeoutMs;
    if (typeof deps.persistFinalState === 'function') {
      this.persistFinalState = deps.persistFinalState;
    } else if (deps.missionPersistence && typeof deps.missionPersistence.persistMissionState === 'function') {
      const persistence = deps.missionPersistence;
      this.persistFinalState = (input, result, startTime) => persistFinalStateFromPersistence(persistence, input, result, startTime);
    }
  }

  getActiveWatchLoopCount(): number {
    return this.watchFallbacks.size;
  }

  hasActiveWatchFallback(watchId: string): boolean {
    return this.watchFallbacks.has(watchId);
  }

  async startWatch(watchId: string): Promise<string> {
    const workflowId = `watch-${watchId}`
    logger.info({ watchId }, 'Starting watch workflow');

    if (await this.startDurableWatchWorkflow('WatchWorkflow', workflowId, watchId)) return workflowId;

    (async () => {
      const startTime = Date.now()
      try {
        const result = await runSingleWatch(watchId)
        await this.persistFinalState?.({ missionId: `watch-${watchId}`, tenantId: '', assistantId: '', prompt: '', contextChunks: [], metadata: {} } as any, { status: result.status as any, output: result.output, error: result.error, startedAt: startTime, completedAt: Date.now() } as any, startTime)
        await this.eventBroadcaster.broadcastMissionUpdate({ type: 'watch_completed', missionId: `watch-${watchId}`, workflowId, status: result.status, output: result.output, timestamp: Date.now() })
      } catch (err: any) {
        logger.error({ err: err.message }, 'Watch workflow failed in fallback')
      }
    })()

    return workflowId
  }

  async startWatchOrchestrator(watchId: string): Promise<string> {
    const workflowId = `watch-orch-${watchId}`;
    // Debug, not info: this runs on every scheduler poll, and a line that reads like "started" on
    // each poll is exactly what made the duplicate-loop defect hard to spot in the logs.
    logger.debug({ watchId }, 'Watch orchestrator poll');

    // A watch that is already running durably is the steady state of a scheduler poll. Starting an
    // in-process loop as well would add a second runner for the same watch.
    if (await this.startDurableWatchWorkflow('WatchOrchestratorWorkflow', workflowId, watchId)) return workflowId;

    this.startWatchFallback(watchId, async () =>
      runWatchLoop(watchId, {
        fetchWatch: (id) => fetchWatchActivity({ watchId: id }),
        runWatch: (id) => runWatchActivity({ watchId: id }),
        sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      }),
    );

    return workflowId;
  }

  /**
   * Starts the durable watch workflow. Returns true when Temporal owns the run,
   * including the case where that workflow id is already running. Returns false
   * when no durable client is configured or the start failed for another reason,
   * which is the signal to use the in-process fallback.
   */
  private async startDurableWatchWorkflow(
    workflowType: string,
    workflowId: string,
    watchId: string,
  ): Promise<boolean> {
    try {
      const started = await this.temporal.start(workflowType, {
        workflowId,
        args: [watchId],
        taskQueue: process.env.TEMPORAL_TASK_QUEUE || 'stage7-watch',
      });
      if (started === null) return false;
      logger.info({ watchId, workflowId }, 'Watch workflow started durably');
      return true;
    } catch (error) {
      if (isWorkflowAlreadyStartedError(error)) {
        logger.debug({ watchId, workflowId }, 'Watch workflow already running durably');
        return true;
      }
      logger.warn(
        { watchId, workflowId, err: error instanceof Error ? error.message : String(error) },
        'Watch workflow could not be started durably; using the in-process fallback',
      );
      return false;
    }
  }

  /**
   * Run a watch loop in this process, at most once per watch at a time.
   *
   * Deliberately fire-and-forget: the caller is the scheduler poll, which must not block on a loop
   * that sleeps for a whole cadence. The promise is retained so a later poll for the same watch is
   * a no-op rather than a duplicate.
   */
  private startWatchFallback(watchId: string, loop: () => Promise<unknown>): void {
    if (this.watchFallbacks.has(watchId)) {
      logger.info({ watchId }, 'Watch orchestrator fallback already running; not starting another');
      return;
    }
    const running = loop()
      .then((result) => {
        logger.info({ watchId, result }, 'Watch orchestrator fallback finished');
        return result;
      })
      .catch((err) => {
        logger.error({ watchId, err: (err as Error).message }, 'Watch orchestrator failed in fallback');
        throw err;
      })
      .finally(() => {
        // Only clear if this is still the current loop; a replacement may already own the slot.
        if (this.watchFallbacks.get(watchId) === running) this.watchFallbacks.delete(watchId);
      });
    this.watchFallbacks.set(watchId, running);
  }
}
