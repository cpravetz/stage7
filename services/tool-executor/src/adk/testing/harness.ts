/**
 * The dry-run harness (OD-35 D3): runs a compiled Skill's source in-process
 * against the real shared runtime (`stage7-runtime.js`) with injected mock
 * transports, instead of through the bwrap sandbox. The context the handler
 * sees is built by the same `createRuntimeContext` code the sandbox runs — the
 * only difference is that the ports resolve to the harness's mocks.
 */

import * as vm from 'vm';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const runtimeModule = require('../shared/stage7-runtime.js') as {
  context: (opts: Record<string, unknown>) => unknown;
};

import type { Tool } from '../../types';
import {
  HarnessTransports,
  MockStore,
  RecordingDelegate,
  ScriptedChat,
  ScriptedKnowledge,
  ScriptedLlm,
} from './mock-ports';

export interface HarnessRunOptions {
  input?: Record<string, unknown>;
  config?: Record<string, unknown>;
  credentials?: Record<string, unknown>;
  assistantId?: string;
  executionId?: string;
  userId?: string;
  tenantId?: string;
  /** In-memory store the handler's ctx.store resolves to. */
  store?: MockStore;
  /** Scripted llm transport. */
  llm?: ScriptedLlm;
  /** Scripted knowledge transport. */
  knowledge?: ScriptedKnowledge;
  /** Scripted chat (notify) transport. */
  chat?: ScriptedChat;
  /** Recording delegate transport. */
  delegate?: RecordingDelegate;
}

export interface HarnessRunResult {
  success: boolean;
  /** The emitted output object, or the failure output on a failed run. */
  output: Record<string, unknown> | null;
  error?: string;
  /** Raw JSON lines the run emitted (emit.success/emit.failure). */
  emittedLines: string[];
}

/**
 * Runs one Skill's compiled source in-process. The compiled source is an async
 * IIFE that reads `__tool_input` / `__skill_config` / `__skill_credentials`
 * globals, requires `./stage7-runtime`, and reports through `ctx.emit` — which
 * logs the result as JSON, exactly the channel the sandbox host parses. The
 * harness captures those lines instead of a subprocess's stdout.
 */
export async function runSkillInHarness(
  skill: Tool,
  opts: HarnessRunOptions = {},
): Promise<HarnessRunResult> {
  const sourceCode = (skill.manifest as { sourceCode?: string }).sourceCode;
  if (!sourceCode) throw new Error(`Skill ${skill.id} has no compiled sourceCode to dry-run`);

  const transports: HarnessTransports & { store?: MockStore } = {};
  if (opts.llm) transports.llm = (prompt, schema) => opts.llm!.respond(prompt, schema as never);
  if (opts.knowledge) transports.knowledge = (text, queryOpts) => opts.knowledge!.query(text, queryOpts as { topK?: number });
  if (opts.chat) transports.notify = (message) => opts.chat!.notify(message);
  if (opts.delegate) transports.delegate = (toolId, input) => opts.delegate!.call(toolId, input);
  if (opts.store) transports.store = opts.store;

  const emittedLines: string[] = [];
  const passthrough = ['warn', 'error', 'info', 'debug'] as const;

  // The compiled source builds its own options object and forwards the
  // `__STAGE7_RUNTIME_OPTIONS` global into context(), so the harness injects
  // its transports and run identity there — the same channel CodeExecutor uses.
  const runtimeOptions: Record<string, unknown> = {};
  if (opts.executionId) runtimeOptions.executionId = opts.executionId;
  if (opts.assistantId) runtimeOptions.assistantId = opts.assistantId;
  if (opts.userId) runtimeOptions.userId = opts.userId;
  if (opts.tenantId) runtimeOptions.tenantId = opts.tenantId;
  runtimeOptions.transports = transports;

  // The runtime module logs through its own console — outside this vm — so the
  // emit channel is captured by wrapping it: the real emit still builds the
  // result shape, and the harness records the returned object. Same shape the
  // sandbox host parses from process stdout.
  const runtimeShim = {
    context: (opts: Record<string, unknown>) => {
      const ctx = runtimeModule.context(opts) as {
        emit: {
          success: (result?: unknown) => Record<string, unknown>;
          failure: (error: unknown, result?: unknown) => Record<string, unknown>;
        } & Record<string, unknown>;
      };
      const inner = ctx.emit;
      const record = (out: Record<string, unknown>) => {
        emittedLines.push(JSON.stringify(out));
        return out;
      };
      ctx.emit = {
        ...inner,
        success: (result?: unknown) => record(inner.success(result)),
        failure: (error: unknown, result?: unknown) => record(inner.failure(error, result)),
      };
      return ctx;
    },
  };

  const sandbox: Record<string, unknown> = {
    require: (id: string) => {
      // The compiled source requires its runtime by relative path.
      if (id.endsWith('stage7-runtime')) return runtimeShim;
      throw new Error(`Dry-run harness does not provide module ${id}`);
    },
    module: { exports: {} as Record<string, unknown> },
    exports: {} as Record<string, unknown>,
    __tool_input: opts.input ?? {},
    __skill_config: opts.config ?? {},
    __skill_credentials: opts.credentials ?? {},
    // The channel the compiled source forwards into context(): transports,
    // run identity. Nothing else rides in.
    __STAGE7_RUNTIME_OPTIONS: runtimeOptions,
    // Delegation goes through the transports seam; no bridge global is published.
    console: {
      log: (...args: unknown[]) => {
        emittedLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
      },
      ...Object.fromEntries(passthrough.map((level) => [level, () => undefined])),
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: undefined,
    AbortController,
    structuredClone,
    Buffer,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    JSON,
    Math,
    Date,
  };
  sandbox.globalThis = sandbox;

  const context = vm.createContext(sandbox);
  let failure: unknown = null;
  try {
    // The compiled source is `(async () => { ... })();` — evaluating it starts
    // the run; the returned promise settles when the handler finishes.
    await vm.runInContext(sourceCode, context, { filename: `${skill.id}.dry-run.js` });
  } catch (err) {
    failure = err;
  }

  // Parse the emitted result the same way the sandbox host does: the last
  // JSON line emitted through ctx.emit.
  for (let i = emittedLines.length - 1; i >= 0; i -= 1) {
    const line = emittedLines[i];
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed.success === 'boolean') {
        return {
          success: parsed.success,
          output: parsed,
          error: parsed.success ? undefined : String(parsed.error ?? 'unknown error'),
          emittedLines,
        };
      }
    } catch {
      // Not a result line (a stray log from a port, say) — keep scanning.
    }
  }

  return {
    success: false,
    output: null,
    error: failure instanceof Error ? failure.message : failure ? String(failure) : 'run emitted no result',
    emittedLines,
  };
}
