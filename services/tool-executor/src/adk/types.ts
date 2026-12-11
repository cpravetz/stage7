/**
 * Core ADK vocabulary.
 *
 * The three primitives in ADK_OVERVIEW.md §1 — Assistants, Skills and Tools —
 * meet here as types. Everything else in `src/adk` is a rule about these types
 * rather than a rule of its own: `confirmBeforeSend` drives approval (an author
 * sets it per Skill), `isSkill` draws the UI boundary (Overview §3.1), and
 * `schemaVersion` lets a deployed folder keep working against records written by
 * an older one (Overview §5).
 */

import type { SchemaRecord, SkillTrigger, Tool } from '../types';

/**
 * The immutable blueprint of an Assistant, as read from its own folder
 * (ADK_OVERVIEW.md §2.1, the Folder Rule).
 *
 * There is deliberately no `deliveryMode`, `knowledgeDelivery`, or any other
 * knob for how domain knowledge reaches the runtime. On deployment stage7 seeds
 * every `domainKnowledgeFiles` entry into the instance Vector Knowledge Store
 * alongside the Assistant's dynamic learnings, and RAG queries that one store
 * (Overview §4.1).
 */
export interface AssistantManifest {
  id: string;
  name: string;
  description: string;
  /** Blueprint version. Deployments are stamped `9.0.0` for the ADK layout. */
  version: string;
  /** Folder-relative paths of the static domain knowledge documents. */
  domainKnowledgeFiles: string[];
  /** Optional *domain* policies, e.g. `enforceGroupIsolation`. Never approval. */
  policies?: Record<string, unknown>;
}

/** A rendered block for the Skill's Overview panel (Overview §2.2). */
export interface RenderBlock {
  id: string;
  title: string;
  kind: 'text' | 'markdown' | 'table' | 'chart';
  body: string;
}

export interface SkillExecutionResult<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  present?: RenderBlock[];
  /** Escalation card text; must never carry a stack trace or internal path. */
  escalate?: { title: string; body: string; actions?: string[] };
}

/**
 * The `ctx` handed to every handler (ADK_DEVELOPER_GUIDE.md §4).
 *
 * The `store` half is the one contract the developer guide treats as settled;
 * the `llm` / `knowledge` / `chat` / `tools` halves are the additions the guide
 * marks **[PROPOSED]** in §4.2, and are therefore typed here but always
 * resolved defensively by the runtime so a host that has not wired them yet
 * degrades to an honest failure instead of a crash.
 */
export interface ExecutionContext {
  input: any;
  /** Merged config: configSchema defaults + persisted Mongo values (Overview §5.1.4). */
  config: Record<string, any>;
  /** Decrypted secrets from the stage7 Secrets Service. */
  credentials: Record<string, string>;
  getCredential(logicalKey: string): string | undefined;
  /**
   * Persistence for instance data (Overview §5, §5.2).
   *
   * `load`/`save` are **synchronous**, and `load` returns hydrated records: the
   * runtime that actually runs a Skill is `stage7-runtime.js`, whose handlers use
   * the return value directly. Typing them as `Promise` here described an
   * implementation nothing executed, and cost every handler that followed it.
   * `loadAsync` is the remote-first read for a handler that can await.
   */
  store: {
    /** Synchronous read, hydrated through the collection's adapter chain. */
    load<T = any>(collectionName: string, defaultValue?: T[]): T[];
    /** Remote-first read (Mongo copy first, local file as fallback). */
    loadAsync<T = any>(collectionName: string, defaultValue?: T[]): Promise<T[]>;
    /**
     * Persists records. Reconciles by record id against the stored collection
     * rather than replacing it, so a concurrent run's records survive; stamps
     * `_schemaVersion`, `_updatedAt` and `_rev` on the records it touches.
     * Throws `StoreConflictError` when a record carrying a stale `_rev` changed.
     */
    save<T = any>(collectionName: string, data: T[]): void;
    /** Creates one record; fails when its id already exists. */
    put<T = any>(collectionName: string, doc: T): T;
    /** Updates one record by id; fails on a stale `_rev`. */
    update<T = any>(collectionName: string, doc: T): T;
    /** Removes one record by id. Returns whether it was there. */
    remove(collectionName: string, id: string): boolean;
    /** Removes a collection locally and remotely (best effort). */
    delete(collectionName: string): void;
    /** Lists collection keys from the remote store. */
    list(): Promise<string[]>;
  };
  render: {
    /**
     * Builds a render block from a caller-supplied block id, a title, and a
     * body (a string or lines joined by the runtime). Id-first, matching the
     * runtime implementation in `stage7-runtime.js`.
     */
    text(id: string, title: string, body: string | string[]): RenderBlock;
    markdown(id: string, title: string, body: string | string[]): RenderBlock;
    list(id: string, title: string, items: string[]): RenderBlock;
  };
  llm: {
    generateStructured<T = any>(prompt: string, outputSchema: SchemaRecord): Promise<T>;
  };
  knowledge: {
    query(text: string, opts?: { topK?: number }): Promise<Array<{ text: string; source: string }>>;
  };
  chat: {
    ask(question: string): Promise<string>;
    notify(message: string): Promise<void>;
  };
  tools: {
    call<T = any>(toolId: string, input: any): Promise<SkillExecutionResult<T>>;
  };
  /**
   * Delegation, under the name §4.1 shipped first. Identical to `ctx.tools.call`:
   * one function behind two names, because having them behave differently would
   * be the bug.
   */
  delegate<T = any>(toolId: string, input: any): Promise<SkillExecutionResult<T>>;
  /** The dispatch chain this run belongs to (§8.5). */
  loop: {
    origin: string;
    depth: number;
    maxDepth: number;
  };
  /**
   * Verified tenancy for this run (OD-35 D9): the tenant and user the executor
   * threaded in from the authenticated request — gateway-stamped from the token,
   * never from the wire. Tenancy is the ADK's job, not the Skill's; a Skill that
   * needs to know who it is running for reads this instead of hardcoding an id
   * or guessing from configuration.
   */
  tenant: {
    /** The run's tenant id, or `null` when the host runs without tenancy (local dev). */
    tenantId: string | null;
    /** The run's user id, or `null` when the run has no user marker (a system run). */
    userId: string | null;
  };
  emit: {
    success(result: SkillExecutionResult): SkillExecutionResult;
    /** Prints the failure envelope; the optional result fills `data`/`present`. */
    failure(error: unknown, result?: Partial<SkillExecutionResult>): SkillExecutionResult;
    notConnected(reason: string, details?: Record<string, unknown>): SkillExecutionResult;
  };
}

/**
 * A Skill or Tool as declared inside an Assistant folder.
 *
 * `isSkill` is not optional in practice: every blueprint file sets it, and
 * `npm run adk:validate` rejects a definition that leaves it implicit, because
 * an unset flag silently decides whether a capability gets a UX panel.
 */
export interface SkillBlueprint {
  id: string;
  name: string;
  description: string;
  schemaVersion: number;
  isSkill: boolean;
  inputSchema: SchemaRecord;
  outputSchema: SchemaRecord;
  configSchema?: SchemaRecord;
  triggers: SkillTrigger[];
  domainKnowledge?: string;
  /** Lower-order tool ids this higher-order Skill orchestrates, when any. */
  calls?: string[];
}

/**
 * A hydrated Assistant folder: its manifest plus the runtime artefacts the
 * loader materialised from it.
 */
export interface AssistantBlueprint {
  manifest: AssistantManifest;
  /** Absolute path of the folder this blueprint was loaded from. */
  root: string;
  /** Absolute paths of every file listed in `domainKnowledgeFiles`. */
  knowledgeFiles: string[];
  /** Absolute path of the system prompt fragment, when the folder ships one. */
  systemPrompt?: string;
  canonicalSkills: Tool[];
  lowerOrderTools: Tool[];
}

export function allBlueprintSkills(blueprint: AssistantBlueprint): Tool[] {
  return [...blueprint.canonicalSkills, ...blueprint.lowerOrderTools];
}
