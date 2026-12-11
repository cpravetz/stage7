/**
 * Mock port implementations for the dry-run harness (OD-35 D3).
 *
 * Each mock mirrors the shape its production counterpart has on the context:
 * `ctx.store` is the in-memory stand-in for the skill store (with the same
 * `_rev` conflict semantics), `ctx.llm`/`ctx.knowledge`/`ctx.chat` are scripted
 * transports, and the delegate records who was called with what. None of them
 * performs I/O.
 */

/** In-memory record: every stored value carries a monotonic `_rev`. */
export interface MockStoreRecord {
  _rev: number;
  [key: string]: unknown;
}

export interface MockStoreConflict {
  ok: false;
  status: 409;
  key: string;
  expectedRev: number;
  gotRev: number | null;
}

export type MockStoreWrite = { ok: true; key: string; rev: number } | MockStoreConflict;

/**
 * In-memory store with `_rev` conflict behavior: a save without `_rev` creates
 * the record at rev 1; a save whose `_rev` no longer matches the stored one is
 * rejected with a 409-shaped conflict instead of silently overwriting — the
 * same contract the mirrored skill store enforces on optimistic writes.
 */
export class MockStore {
  private records = new Map<string, MockStoreRecord>();

  load(key: string, defaultValue: unknown = []): unknown {
    const record = this.records.get(key);
    if (!record) return defaultValue;
    return structuredClone(record);
  }

  save(key: string, value: unknown): MockStoreWrite {
    const existing = this.records.get(key);
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const candidate = value as Record<string, unknown>;
      if (typeof candidate._rev === 'number') {
        if (!existing || existing._rev !== candidate._rev) {
          return {
            ok: false,
            status: 409,
            key,
            expectedRev: existing ? existing._rev : 0,
            gotRev: candidate._rev,
          };
        }
        const next: MockStoreRecord = { ...candidate, _rev: candidate._rev + 1 };
        this.records.set(key, next);
        return { ok: true, key, rev: next._rev };
      }
    }
    const nextRev = existing ? existing._rev + 1 : 1;
    this.records.set(key, {
      ...(value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : { value }),
      _rev: nextRev,
    });
    return { ok: true, key, rev: nextRev };
  }

  /** Raw read for test assertions: the stored record including its `_rev`. */
  peek(key: string): MockStoreRecord | undefined {
    const record = this.records.get(key);
    return record ? structuredClone(record) : undefined;
  }
}

export interface ScriptedLlmCall {
  prompt: string;
}

/**
 * An `llm` transport that answers from a script: the first entry whose
 * `matches` accepts the prompt (or the next unclaimed entry when no matcher is
 * given) supplies the reply. Calls are recorded for assertions.
 */
export class ScriptedLlm {
  readonly calls: ScriptedLlmCall[] = [];
  private entries: Array<{ matches?: (prompt: string) => boolean; reply: unknown }>;

  constructor(entries: Array<{ matches?: (prompt: string) => boolean; reply: unknown }>) {
    this.entries = [...entries];
  }

  async respond(prompt: string, _outputSchema?: unknown): Promise<unknown> {
    this.calls.push({ prompt });
    const index = this.entries.findIndex((entry) => !entry.matches || entry.matches(prompt));
    if (index === -1) throw new Error(`No scripted llm reply for prompt: ${prompt.slice(0, 80)}`);
    const [entry] = this.entries.splice(index, 1);
    if (entry.reply instanceof Error) throw entry.reply;
    return entry.reply;
  }
}

export interface ScriptedKnowledgeHit {
  text: string;
  source?: string;
}

/** A `knowledge` transport returning fixed hits; queries are recorded. */
export class ScriptedKnowledge {
  readonly queries: Array<{ text: string; topK: number }> = [];

  constructor(private readonly hits: ScriptedKnowledgeHit[]) {}

  async query(text: string, opts: { topK?: number } = {}): Promise<Array<{ text: string; source: string }>> {
    this.queries.push({ text, topK: opts.topK ?? 5 });
    return this.hits.slice(0, opts.topK ?? this.hits.length).map((hit) => ({
      text: hit.text,
      source: hit.source ?? 'scripted',
    }));
  }
}

/** A `chat.notify` transport recording notifications; `ask` stays refused by the runtime itself. */
export class ScriptedChat {
  readonly notifications: string[] = [];

  async notify(message: string): Promise<void> {
    this.notifications.push(message);
  }
}

export interface RecordedDelegateCall {
  toolId: string;
  input: unknown;
}

/**
 * A `delegate` transport that records every call and answers from handlers
 * keyed by tool id. A call with no handler returns a plain success, so a dry
 * run of an orchestrating skill exercises its delegation path without a live
 * executor.
 */
export class RecordingDelegate {
  readonly calls: RecordedDelegateCall[] = [];

  constructor(private readonly handlers: Map<string, (input: unknown) => unknown> = new Map()) {}

  register(toolId: string, handler: (input: unknown) => unknown): void {
    this.handlers.set(toolId, handler);
  }

  async call(toolId: string, input: unknown): Promise<unknown> {
    this.calls.push({ toolId, input });
    const handler = this.handlers.get(toolId);
    if (!handler) return { success: true, toolId };
    return await handler(input);
  }
}

/** The transports object the harness passes into the runtime context. */
export interface HarnessTransports {
  llm?: (prompt: string, outputSchema: unknown) => Promise<unknown>;
  knowledge?: (text: string, opts: Record<string, unknown>) => Promise<unknown>;
  notify?: (message: string) => Promise<void>;
  delegate?: (toolId: string, input: unknown) => Promise<unknown>;
}
