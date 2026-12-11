/**
 * The execution context (ADK_DEVELOPER_GUIDE.md §4).
 *
 * This file is the **typed description** of `ctx`. The object a handler actually
 * runs with is built by `src/adk/shared/stage7-runtime.js`, which CodeExecutor
 * copies into the sandbox; a second implementation here was never reachable from
 * a running Skill, so anything added to it — hydration, the llm/knowledge/chat/
 * tools ports — had no effect on real execution. Payload-affecting changes belong
 * in the runtime; this file describes them and must follow.
 *
 * Two properties this description states, and the runtime implements:
 *
 * - The store's `load` returns hydrated records and `save` stamps them, so §5's
 *   read/write rules hold for a handler that never thought about schema versions.
 * - Every port degrades to a loud, user-safe failure rather than `undefined`: an
 *   absent port surfacing as `TypeError` from inside a handler hides the real
 *   cause behind the escalation card (§9).
 */

import type { SchemaRecord } from '../types';
import type { ExecutionContext, RenderBlock, SkillExecutionResult } from './types';
import {
  HydrationAdapter,
  HydrationRegistry,
  createHydrationRegistry,
  getAdapters,
  hydrateAll,
  stampForWrite,
} from './schema-version';
import { escalationCard, classifyFailure } from './resilience';

export interface StorePort {
  /**
   * Reads a collection. Synchronous, like the sandbox store: `ctx.store.load`
   * returns records, not a Promise, because that is what ~40 handlers iterate.
   * A host with an async backing store buffers it before building the context.
   */
  load(collectionName: string): Record<string, any>[];
  loadAsync?(collectionName: string): Promise<Record<string, any>[]>;
  save(collectionName: string, docs: Record<string, any>[]): void;
  /** Per-record writes (§4.3); optional so a minimal in-process host still works. */
  put?(collectionName: string, doc: Record<string, any>): void;
  update?(collectionName: string, doc: Record<string, any>): void;
  remove?(collectionName: string, id: string): boolean;
  delete?(collectionName: string): void;
  list?(): Promise<string[]>;
}

/**
 * A collection the runtime has upgraded, from its stored version toward
 * `currentVersion`. The transform is in memory only (§5.1).
 */
export function hydrate(collectionName: string, docs: Record<string, any>[], hydration: HydrationRegistry, currentVersion: number): Record<string, any>[] {
  return hydrateAll(docs, getAdapters(hydration, collectionName), currentVersion);
}

export interface ExecutionContextPorts {
  store: StorePort;
  /** Merged configuration: configSchema defaults + persisted values. */
  config?: Record<string, any>;
  credentials?: Record<string, string>;
  secrets?: { get(key: string): Promise<string | null> };
  llm?: { generateStructured(prompt: string, outputSchema: SchemaRecord): Promise<any> };
  knowledge?: { query(text: string, opts?: { topK?: number }): Promise<Array<{ text: string; source: string }>> };
  chat?: { ask(question: string): Promise<string>; notify(message: string): Promise<void> };
  tools?: { call(toolId: string, input: any): Promise<SkillExecutionResult> };
  /** Which collections this Skill writes, and at which version. */
  schemaVersion?: number;
  hydration?: HydrationRegistry;
  /** The run's id, used to root the dispatch chain (§8.5). */
  executionId?: string;
  /** Verified tenancy for the run (OD-35 D9); defaults to nulls in local dev. */
  tenant?: { tenantId?: string | null; userId?: string | null };
}

function unavailable(capability: string): never {
  throw new Error(`${capability} is not available in this runtime`);
}

/**
 * Builds an ExecutionContext.
 *
 * This is the typed, in-process description of `ctx`, used by tests and by a
 * host that runs a handler without a sandbox. The runtime that a code Skill
 * actually receives is `stage7-runtime.js`; the two must describe the same
 * surface, and the store semantics here mirror its: `load` hydrates, `save`
 * stamps and reconciles.
 *
 * `schemaVersion` is the writing Skill's declared version; every document it
 * saves is stamped with it, which is what lets a later, newer blueprint tell
 * which records still need upgrading.
 */
export function createExecutionContext(input: any, ports: ExecutionContextPorts): ExecutionContext {
  const hydration = ports.hydration ?? createHydrationRegistry();
  const writeVersion = ports.schemaVersion ?? 1;
  const config = ports.config ?? {};
  const credentials = ports.credentials ?? {};

  const store = {
    load<T = any>(collectionName: string, defaultValue: T[] = [] as unknown as T[]): T[] {
      const docs = ports.store.load(collectionName);
      if (!Array.isArray(docs) || docs.length === 0) return defaultValue;
      const adapters: HydrationAdapter[] = getAdapters(hydration, collectionName);
      return hydrateAll(docs, adapters, writeVersion) as T[];
    },

    /**
     * Persists records, reconciled by id against the current collection.
     *
     * The host store decides how it merges (§4.3): a record this call names is
     * upserted, a record it does not name is left alone, and a record whose
     * `_rev` moved underneath the caller raises `StoreConflictError` rather than
     * overwriting a concurrent change.
     */
    save<T = any>(collectionName: string, data: T[]): void {
      const stamped = (data ?? []).map((doc) => stampForWrite(doc as Record<string, any>, writeVersion));
      ports.store.save(collectionName, stamped as unknown as Record<string, any>[]);
    },

    /** Remote-first read (Mongo copy first); falls back to `load` when unported. */
    async loadAsync<T = any>(collectionName: string, defaultValue: T[] = [] as unknown as T[]): Promise<T[]> {
      if (!ports.store.loadAsync) return store.load(collectionName, defaultValue);
      const docs = await ports.store.loadAsync(collectionName);
      if (!Array.isArray(docs) || docs.length === 0) return defaultValue;
      const adapters: HydrationAdapter[] = getAdapters(hydration, collectionName);
      return hydrateAll(docs, adapters, writeVersion) as T[];
    },

    /** Create one record. */
    put<T = any>(collectionName: string, doc: T): T {
      const stamped = stampForWrite(doc as Record<string, any>, writeVersion) as T & Record<string, any>;
      if (!ports.store.put) return unavailable('ctx.store.put');
      ports.store.put(collectionName, stamped);
      return stamped;
    },

    /** Update one record. */
    update<T = any>(collectionName: string, doc: T): T {
      const stamped = stampForWrite(doc as Record<string, any>, writeVersion) as T & Record<string, any>;
      if (!ports.store.update) return unavailable('ctx.store.update');
      ports.store.update(collectionName, stamped);
      return stamped;
    },

    remove(collectionName: string, id: string): boolean {
      if (!ports.store.remove) return unavailable('ctx.store.remove');
      return ports.store.remove(collectionName, id);
    },

    delete(collectionName: string): void {
      if (!ports.store.delete) return;
      ports.store.delete(collectionName);
    },

    async list(): Promise<string[]> {
      return ports.store.list ? ports.store.list() : [];
    },
  };

  // Id-first signatures and envelope-returning emit, matching the runtime
  // implementation in `adk/shared/stage7-runtime.js`.
  const render = {
    text(id: string, title: string, body: string | string[]): RenderBlock {
      return { id, title, kind: 'text', body: Array.isArray(body) ? body.join('\n') : String(body ?? '') };
    },
    markdown(id: string, title: string, body: string | string[]): RenderBlock {
      return { id, title, kind: 'markdown', body: Array.isArray(body) ? body.join('\n') : String(body ?? '') };
    },
    list(id: string, title: string, items: string[]): RenderBlock {
      return {
        id,
        title,
        kind: 'text',
        body: (items ?? []).map((item) => `- ${item}`).join('\n'),
      };
    },
  };

  const chatMessages: string[] = [];

  return {
    input,
    config,
    credentials,
    getCredential(logicalKey: string) {
      const value = credentials[logicalKey];
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    },
    store,
    render,
    llm: {
      async generateStructured<T = any>(prompt: string, outputSchema: SchemaRecord): Promise<T> {
        if (!ports.llm) return unavailable('ctx.llm.generateStructured');
        return ports.llm.generateStructured(prompt, outputSchema) as Promise<T>;
      },
    },
    knowledge: {
      async query(text: string, opts?: { topK?: number }) {
        if (!ports.knowledge) return unavailable('ctx.knowledge.query');
        return ports.knowledge.query(text, opts);
      },
    },
    chat: {
      async ask(question: string): Promise<string> {
        if (!ports.chat) return unavailable('ctx.chat.ask');
        return ports.chat.ask(question);
      },
      async notify(message: string): Promise<void> {
        chatMessages.push(message);
        if (!ports.chat) return;
        await ports.chat.notify(message);
      },
    },
    tools: {
      async call<T = any>(toolId: string, toolInput: any): Promise<SkillExecutionResult<T>> {
        if (!ports.tools) return unavailable('ctx.tools.call');
        return ports.tools.call(toolId, toolInput) as Promise<SkillExecutionResult<T>>;
      },
    },
    // The delegation name §4.1 shipped first, behind the same port as
    // `tools.call`: one capability, two names, never two implementations.
    delegate<T = any>(toolId: string, toolInput: any): Promise<SkillExecutionResult<T>> {
      return this.tools.call<T>(toolId, toolInput);
    },
    loop: {
      origin: ports.executionId ?? '',
      depth: 0,
      maxDepth: 3,
    },
    tenant: {
      tenantId: ports.tenant?.tenantId ?? null,
      userId: ports.tenant?.userId ?? null,
    },
    emit: {
      success(result: SkillExecutionResult) {
        return result;
      },
      failure(error: unknown, result?: Partial<SkillExecutionResult>) {
        const res = result ?? {};
        const message = typeof error === 'string'
          ? error
          : (error instanceof Error ? error.message : String(error));
        const classified = classifyFailure(error);
        const card = escalationCard(classified);
        const output = {
          success: false,
          data: res.data || null,
          error: message,
          present: res.present || [card],
          ...res,
        };
        // The sandbox surfaces a Skill's result on stdout, so it has to be
        // printed here or the executor reports "no output".
        console.log(JSON.stringify(output));
        return output as SkillExecutionResult;
      },
      notConnected(reason: string, details: Record<string, any> = {}) {
        return {
          success: false,
          status: 'not-connected',
          data: null,
          error: `Not connected: ${reason}`,
          ...details,
        } as SkillExecutionResult;
      },
    },
  };
}
