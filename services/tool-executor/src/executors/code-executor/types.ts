import type { ToolCredentials, NamedCredentialSource } from '../../services/CredentialProvider';
import type { StoreWrite } from '../../adk/events';

export interface CodeExecutionOptions {
  language: 'javascript' | 'typescript' | 'python';
  code: string;
  timeoutMs?: number;
  isolated?: boolean;
  /** Allow dummy credential values during isolated plugin acceptance tests so
   * a generated tool that gates on `__getCredential` still reaches the mocked
   * HTTP call. Real secrets never appear in test fixtures. */
  testCredentials?: Record<string, string>;
  httpMocks?: IsolatedHttpMock[];
  stdin?: string;
  input?: Record<string, unknown>;
  /**
   * Resolved Skill configuration (the values declared in the Skill's
   * configSchema). Injected alongside `input` so a handler can read the settings
   * it was configured with. Without this, configSchema was only ever a
   * presence gate: the values were checked for existence and then unreachable
   * from the handler.
   */
  config?: Record<string, unknown>;
  /**
   * Credentials the executor's provider already resolved for this run, keyed by
   * the logical key whose configSchema property declares the credential source.
   * Injected so a handler reads secrets from the credential provider rather than
   * from process.env.
   */
  credentials?: Record<string, string | undefined>;
  // Optional environment variable name that tools use to persist state (e.g. 'ASSISTANT_HOME')
  persistenceEnvVar?: string;
  // Optional callback for tool execution bridge
  executorCallback?: (toolId: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /**
   * Everything the sandbox `ctx` needs beyond input/config/credentials
   * (ADK_DEVELOPER_GUIDE.md §4). Serialized into the prelude as plain JSON so the
   * runtime module — which cannot see this script's scope — can build the same
   * object the host describes: hydration chains per collection, the declared
   * schema version, this run's identity, and the event-loop marker.
   */
  runtime?: SandboxRuntimeOptions;
}

/**
 * Per-run values the sandbox runtime cannot derive on its own.
 *
 * Hydration adapters are functions, so they travel as source text and are
 * re-materialized in the sandbox by `construct`. That keeps the write path
 * identical: an adapter is written once and runs in both processes.
 */
export interface SandboxRuntimeOptions {
  executionId?: string;
  assistantId?: string;
  tenantId?: string;
  /**
   * The run's user, threaded from the API context, the trigger record's owner,
   * or an event-fired parent (OD-25 D1). Consumed by per-user storage scoping
   * in D2; D1 only carries it.
   */
  userId?: string;
  /** The Skill's declared record version; stamped on every write. */
  schemaVersion?: number;
  /** `{ collectionName: adapter[] }`, each adapter `{ toVersion, upgrade }`. */
  hydration?: Record<string, Array<{ toVersion: number; upgrade: (...args: unknown[]) => unknown }>>;
  /** Where the llm / knowledge / chat ports send their requests. */
  endpoints?: { brainUrl?: string; workerUrl?: string; toolExecutorUrl?: string };
  /** Dispatch chain this run belongs to, continued from the run that triggered it. */
  loop?: { origin?: string; depth?: number; maxDepth?: number };
}

/**
 * The event-loop marker one sandbox run hands back to the executor (§8.5).
 *
 * Every event a run announces carries this, so a re-fire arriving on a later
 * tick — from the scheduler or a durable event stream — can be attributed to the
 * chain that started it and stopped at the depth limit.
 */
export interface LoopMarker {
  origin: string;
  depth: number;
  maxDepth: number;
}

export interface IsolatedHttpMock {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  urlPattern: string;
  expectedRequestBody?: string | Record<string, unknown>;
  responseStatus: number;
  responseHeaders?: Record<string, string>;
  responseBody: Record<string, unknown>;
}

export interface CodeExecutionResult {
  success: boolean;
  output?: string;
  error?: string;
  exitCode?: number;
  durationMs?: number;
  /**
   * Instance data this run wrote, as reported by the Skill's own `ctx.store`.
   *
   * Present only on success: a run that wrote records and then failed changed
   * something this executor will not vouch for, and the event layer is what decides
   * whether to announce it.
   */
  storeWrites?: StoreWrite[];
  /**
   * The dispatch chain this run executed in (§8.5). Undefined for a run that did
   * not start from an event; otherwise `depth` is one more than the dispatch that
   * triggered it. The executor stamps events with it so a cross-tick re-fire can
   * be attributed and stopped.
   */
  loop?: LoopMarker;
}

export interface CodeExecutorCredentials {
  resolved: ToolCredentials;
  sources: NamedCredentialSource[];
}
