/**
 * Worker-pool Haux observer.
 *
 * Emits one minimized event per assistant registration so Haux's Watch can show
 * an active actor the moment an assistant is instantiated (boot seed or a new
 * folder appearing), not only when a skill run starts. Follows the tool-executor
 * LifecycleObserver idiom: best-effort, fire-and-forget, never throws, and
 * disabled entirely when no observer URL is configured.
 *
 * Wire: a flat hook envelope posted to HAUX_OBSERVER_URL with the credential in
 * the configured header. The `hook` is `assistant_registered`; the host's mapping
 * may accept it as a fallback (unknown kinds) or stage7 may extend its vocabulary
 * once Haux confirms the hook.
 */

import { httpRequest } from '@stage7/shared';
import { logger } from '../utils/logger';

export type AssistantLifecyclePhase = 'assistant.registered';

export interface AssistantLifecycleEvent {
  phase: AssistantLifecyclePhase;
  occurredAt: string; // ISO 8601
  actor: {
    assistantId: string;
    assistantName: string;
  };
}

export interface AssistantLifecycleSink {
  emit(event: AssistantLifecycleEvent): void;
}

/** The request one event maps to. Pure: no I/O, no env reads. */
export interface AssistantLifecycleWireAdapter {
  request(event: AssistantLifecycleEvent): { path: string; headers: Record<string, string>; body: unknown } | null;
}

/**
 * Default adapter: shapes each assistant event into the host hook contract's flat
 * envelope. The connection's hook ingest endpoint (including its path) is what
 * HAUX_OBSERVER_URL holds, so the adapter contributes no path.
 */
export const defaultAssistantWireAdapter: AssistantLifecycleWireAdapter = {
  request: (event) => ({
    path: '',
    headers: {},
    body: {
      hook: 'assistant_registered',
      assistant_id: event.actor.assistantId,
      assistant_name: event.actor.assistantName,
      occurred_at: event.occurredAt,
    },
  }),
};

/** Minimal validation: a malformed observation is dropped, never thrown. */
function isEmittable(event: AssistantLifecycleEvent): boolean {
  return (
    event.phase === 'assistant.registered'
    && typeof event.actor?.assistantId === 'string'
    && event.actor.assistantId.length > 0
    && typeof event.actor?.assistantName === 'string'
  );
}

/**
 * The transport behind one configured URL: posts the mapped envelope to that
 * URL with the credential in the configured header. Best-effort by contract —
 * never throws, never rejects, warn lines carry ids and status codes only.
 */
function makeHttpSink(baseUrl: string, credential: string, headerName: string, timeoutMs: number, adapter: AssistantLifecycleWireAdapter): AssistantLifecycleSink {
  return {
    emit(event: AssistantLifecycleEvent): void {
      try {
        if (!isEmittable(event)) return;
        const mapped = adapter.request(event);
        if (!mapped) return;
        const headers: Record<string, string> = { 'Content-Type': 'application/json', ...mapped.headers };
        if (credential) {
          headers[headerName] = headerName.toLowerCase() === 'authorization' && !/^bearer /i.test(credential)
            ? `Bearer ${credential}`
            : credential;
        }
        httpRequest(`${baseUrl}${mapped.path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(mapped.body),
          timeoutMs,
        }).then(
          (res) => {
            if (!res.ok) {
              logger.warn({ assistantId: event.actor.assistantId, status: res.status }, 'Assistant lifecycle observation rejected');
            }
          },
          (err: unknown) => {
            logger.warn({ assistantId: event.actor.assistantId, err: err instanceof Error ? err.message : String(err) }, 'Assistant lifecycle observation dropped');
          },
        );
      } catch (err) {
        logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Assistant lifecycle observation failed');
      }
    },
  };
}

/**
 * Build the sink from process env. Disabled (no-op) when no observer URL is
 * configured at all — neither HAUX_OBSERVER_URL nor a per-assistant entry — so
 * existing deployments see zero behavior change.
 */
export function makeAssistantLifecycleSink(env: NodeJS.ProcessEnv): AssistantLifecycleSink {
  const headerName = env.HAUX_OBSERVER_AUTH_HEADER || 'authorization';
  const timeoutMs = Number(env.HAUX_OBSERVER_TIMEOUT_MS) || 3000;
  const defaultUrl = (env.HAUX_OBSERVER_URL || '').trim();
  const defaultCredential = env.HAUX_OBSERVER_CREDENTIAL || '';
  if (!defaultUrl) return { emit: () => {} }; // disabled: no-op sink

  const sink = makeHttpSink(defaultUrl, defaultCredential, headerName, timeoutMs, defaultAssistantWireAdapter);
  return {
    emit(event: AssistantLifecycleEvent): void {
      sink.emit(event);
    },
  };
}

const noopSink: AssistantLifecycleSink = { emit: () => {} };

// Read at module load, matching the EventLog config idiom. Empty URL -> no-op.
let activeSink: AssistantLifecycleSink = makeAssistantLifecycleSink(process.env);

/** Swap the process-level sink. Tests inject recording fakes here; production never does. */
export function setAssistantLifecycleSink(next: AssistantLifecycleSink): void {
  activeSink = next || noopSink;
}

/**
 * One-line emission from the registration choke points. Best-effort by
 * construction: a throwing sink is caught here so the startup path is untouched.
 */
export function emitAssistantRegistered(assistantId: string, assistantName: string): void {
  try {
    activeSink.emit({
      phase: 'assistant.registered',
      occurredAt: new Date().toISOString(),
      actor: { assistantId, assistantName },
    });
  } catch (err) {
    logger.warn({ assistantId, err: err instanceof Error ? err.message : String(err) }, 'Assistant lifecycle observation failed');
  }
}
