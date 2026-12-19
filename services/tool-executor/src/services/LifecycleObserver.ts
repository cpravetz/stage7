/**
 * Run-lifecycle observer.
 *
 * Emits one minimized event per run lifecycle phase (started, completed,
 * failed, aborted) to a configured observer endpoint, so an external surface
 * can project agent presence from real run outcomes.
 *
 * It follows the EventLog idiom exactly: best-effort, fire-and-forget, never
 * throws and never rejects. A run that has already changed data must not be
 * reported as failed — or delayed — because an observation did not land, so a
 * dropped or rejected emission costs a warn line (ids only) and nothing else.
 * Every async path has an explicit rejection handler; the process-level
 * unhandledRejection handler is never the safety net.
 *
 * Disabled entirely when the observer URL is unset or empty: the sink becomes
 * a no-op and existing deployments see zero behavior change.
 *
 * The wire adapter is a pure function behind the LifecycleSink seam; the
 * default posts the lifecycle event as-is until the host platform's hook
 * contract finalizes the envelope.
 */

import { httpRequest } from '@stage7/shared';
import type { Tool } from '../types';
import logger from '../utils/logger';

export type LifecyclePhase = 'run.started' | 'run.completed' | 'run.failed' | 'run.aborted';

export type LifecycleStatus = 'completed' | 'failed' | 'aborted';

/** Minimized envelope: ids, names, status, timestamps — never payloads or secrets. */
export interface LifecycleEvent {
  phase: LifecyclePhase;
  executionId: string;
  occurredAt: string; // ISO 8601
  actor: {
    assistantId: string | null;
    skillId: string;
    skillName: string;
  };
  /** What the run is acting on, when known. */
  target: {
    kind: string;
    name: string;
  } | null;
  /** Finish phases only. */
  outcome: {
    status: LifecycleStatus;
    error?: string;
  } | null;
}

export interface LifecycleSink {
  /** Fire-and-forget; never throws, never rejects. */
  emit(event: LifecycleEvent): void;
}

/** The request one event maps to. Pure: no I/O, no env reads. */
export interface LifecycleWireAdapter {
  request(event: LifecycleEvent): { path: string; headers: Record<string, string>; body: unknown } | null;
}

/** Default adapter: posts the lifecycle event as-is at the configured base URL. */
export const defaultWireAdapter: LifecycleWireAdapter = {
  request: (event) => ({ path: '', headers: {}, body: event }),
};

const PHASES: readonly LifecyclePhase[] = ['run.started', 'run.completed', 'run.failed', 'run.aborted'];

/** Minimal validation: a malformed observation is dropped, never thrown. */
function isEmittable(event: LifecycleEvent): boolean {
  return (
    PHASES.includes(event.phase)
    && typeof event.executionId === 'string' && event.executionId.length > 0
    && typeof event.actor?.skillId === 'string'
    && typeof event.actor?.skillName === 'string'
  );
}

export function makeLifecycleSink(env: NodeJS.ProcessEnv, adapter: LifecycleWireAdapter = defaultWireAdapter): LifecycleSink {
  const baseUrl = (env.HAUX_OBSERVER_URL || '').trim();
  if (!baseUrl) return { emit: () => {} }; // disabled: no-op sink
  const timeoutMs = Number(env.HAUX_OBSERVER_TIMEOUT_MS) || 3000;
  const headerName = env.HAUX_OBSERVER_AUTH_HEADER || 'authorization';
  const credential = env.HAUX_OBSERVER_CREDENTIAL || '';

  return {
    emit(event: LifecycleEvent): void {
      try {
        if (!isEmittable(event)) return;
        const mapped = adapter.request(event);
        if (!mapped) return;
        const headers: Record<string, string> = { 'Content-Type': 'application/json', ...mapped.headers };
        // The credential travels only in the configured header; warn lines
        // carry ids and status codes, never payloads or the header value.
        if (credential) headers[headerName] = credential;
        httpRequest(`${baseUrl}${mapped.path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(mapped.body),
          timeoutMs,
        }).then(
          (res) => {
            if (!res.ok) {
              logger.warn({ executionId: event.executionId, phase: event.phase, status: res.status }, 'Lifecycle observation rejected');
            }
          },
          (err: unknown) => {
            logger.warn({ executionId: event.executionId, phase: event.phase, err: err instanceof Error ? err.message : String(err) }, 'Lifecycle observation dropped');
          },
        );
      } catch (err) {
        logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Lifecycle observation failed');
      }
    },
  };
}

export interface LifecycleOutcome {
  status: LifecycleStatus;
  error?: string;
}

/** Pure builder for the minimized envelope. Reads only id, name, and type off the tool. */
export function buildLifecycleEvent(
  phase: LifecyclePhase,
  executionId: string,
  tool: Pick<Tool, 'id' | 'name' | 'type'>,
  opts?: { assistantId?: string },
  outcome?: LifecycleOutcome,
): LifecycleEvent {
  return {
    phase,
    executionId,
    occurredAt: new Date().toISOString(),
    actor: {
      assistantId: opts?.assistantId ?? null,
      skillId: tool.id,
      skillName: tool.name,
    },
    target: { kind: String(tool.type ?? 'tool'), name: tool.name },
    outcome: outcome
      ? { status: outcome.status, ...(outcome.error !== undefined ? { error: outcome.error } : {}) }
      : null,
  };
}

const noopSink: LifecycleSink = { emit: () => {} };

// Read at module load, matching the EventLog config idiom. Empty URL -> no-op.
let activeSink: LifecycleSink = makeLifecycleSink(process.env);

/** Swap the process-level sink. Tests inject recording fakes here; production never does. */
export function setLifecycleSink(next: LifecycleSink): void {
  activeSink = next || noopSink;
}

/**
 * One-line emission from the run choke points. Best-effort by construction:
 * a throwing sink is caught here so the run path is untouched, and the
 * built-in sink handles its own rejections internally.
 */
export function emitLifecycle(
  phase: LifecyclePhase,
  executionId: string,
  tool: Pick<Tool, 'id' | 'name' | 'type'>,
  opts?: { assistantId?: string },
  outcome?: LifecycleOutcome,
): void {
  try {
    activeSink.emit(buildLifecycleEvent(phase, executionId, tool, opts, outcome));
  } catch (err) {
    logger.warn({ executionId, phase, err: err instanceof Error ? err.message : String(err) }, 'Lifecycle observation failed');
  }
}
