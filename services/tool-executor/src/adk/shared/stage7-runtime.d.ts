/**
 * Type declarations for `stage7-runtime.js`, the CommonJS runtime that
 * CodeExecutor copies verbatim into every JavaScript skill sandbox.
 *
 * The `.js` file is the source of truth; generated sandbox code does
 * `require('./stage7-runtime')` at runtime. This declaration exists so
 * editors and type-aware tooling can resolve that module during skill
 * development — the runtime itself never participates in the TypeScript
 * build.
 *
 * It is kept in step with the real surface (ADK_DEVELOPER_GUIDE.md §4). The
 * previous version described `store.read/write` and `render(blocks)`, neither of
 * which the runtime has ever exposed; an author who followed it got a TypeError
 * from inside a handler, which is the failure mode this file exists to prevent.
 */

export interface Stage7Store {
  /** Synchronous read, hydrated through the collection's adapter chain. */
  load<T = unknown>(key: string, defaultValue?: T[]): T[];
  /** Remote-first read (Mongo copy first, local file as fallback). */
  loadAsync<T = unknown>(key: string, defaultValue?: T[]): Promise<T[]>;
  /**
   * Persists records, reconciling by record id against the stored collection.
   * Stamps `_schemaVersion`, `_updatedAt` and `_rev`; throws `StoreConflictError`
   * on a stale `_rev`.
   */
  save<T = unknown>(key: string, data: T[]): void;
  put<T = unknown>(key: string, doc: T): T;
  update<T = unknown>(key: string, doc: T): T;
  remove(key: string, id: string): boolean;
  delete(key: string): void;
  list(): Promise<string[]>;
  /** Absolute path of the local mirror for a key, for diagnostics. */
  getFilePath(key: string): string;
}

export interface Stage7RenderBlock {
  id: string;
  title: string;
  kind: "text" | "markdown" | "table" | "chart";
  body: string;
}

export interface Stage7Render {
  text(id: string, title: string, lines: string[]): Stage7RenderBlock;
  markdown(id: string, title: string, body: string): Stage7RenderBlock;
  list(id: string, title: string, items: string[]): Stage7RenderBlock;
}

export interface Stage7RuntimeContext<
  TInput = Record<string, unknown>,
  TConfig = Record<string, unknown>,
> {
  input: TInput;
  config: TConfig;
  credentials: Record<string, string>;
  getCredential(logicalKey: string): string | undefined;
  store: Stage7Store;
  render: Stage7Render;
  /** Delegation through the harness. Same function as `tools.call`. */
  delegate<T = unknown>(toolId: string, input: unknown): Promise<T>;
  tools: {
    call<T = unknown>(toolId: string, input: unknown): Promise<T>;
  };
  llm: {
    generateStructured<T = unknown>(
      prompt: string,
      outputSchema: unknown,
    ): Promise<T>;
  };
  knowledge: {
    query(
      text: string,
      opts?: { topK?: number },
    ): Promise<Array<{ text: string; source: string }>>;
  };
  chat: {
    ask(question: string): Promise<string>;
    notify(message: string): Promise<void>;
  };
  emit: {
    success(result: unknown): unknown;
    failure(error: unknown, result?: unknown): unknown;
    notConnected(reason: string, details?: unknown): unknown;
  };
  /** The dispatch chain this run belongs to (§8.5). */
  loop: { origin: string; depth: number; maxDepth: number };
  assistantId: string;
  executionId?: string;
  [key: string]: unknown;
}

export interface Stage7RuntimeContextOptions {
  /** Env var (default `ASSISTANT_HOME`) that scopes the sandbox's store dir. */
  persistenceEnvVar?: string;
  config?: Record<string, unknown>;
  credentials?: Record<string, string>;
  /** The Skill's declared record version; stamped on every write. */
  schemaVersion?: number;
  /** `{ collectionName: adapter[] }`, gathered by bootstrap.ts (§5.2). */
  hydration?: Record<
    string,
    Array<{
      toVersion: number;
      upgrade: (doc: Record<string, unknown>) => Record<string, unknown>;
    }>
  >;
  executionId?: string;
  assistantId?: string;
  tenantId?: string;
  /** The run's user (OD-25 D1); per-user storage scoping consumes it in D2. */
  userId?: string;
  /** `{ brainUrl, workerUrl, toolExecutorUrl }` for the llm / knowledge / chat ports. */
  endpoints?: {
    brainUrl?: string;
    workerUrl?: string;
    toolExecutorUrl?: string;
  };
  /** `{ origin, depth, maxDepth }` cross-tick event-loop marker (§8.5). */
  loop?: { origin?: string; depth?: number; maxDepth?: number };
  [key: string]: unknown;
}

export function context<
  TInput = Record<string, unknown>,
  TConfig = Record<string, unknown>,
>(opts?: Stage7RuntimeContextOptions): Stage7RuntimeContext<TInput, TConfig>;

export function createRuntimeContext<
  TInput = Record<string, unknown>,
  TConfig = Record<string, unknown>,
>(opts?: Stage7RuntimeContextOptions): Stage7RuntimeContext<TInput, TConfig>;

export function hydrateDocument<T extends Record<string, unknown>>(
  doc: T,
  adapters: Array<{
    toVersion: number;
    upgrade: (doc: Record<string, unknown>) => Record<string, unknown>;
  }>,
  currentVersion: number,
): T;

export function stampForWrite<T extends Record<string, unknown>>(
  doc: T,
  schemaVersion: number,
): T;

export function recordId(doc: unknown): string | null;

export function reconcile(
  collection: string,
  incoming: unknown,
  current: unknown,
): { records: Record<string, unknown>[]; owned: Set<string> };
