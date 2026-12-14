import { Tool, SchemaRecord, SkillTrigger } from '../../types'
import { DeclarativeSkillOptions, CodeSkillManifest } from './types'
import { stripTypeScript } from './strip-typescript'
import { desugarSandboxImports } from './desugar-sandbox-imports'
import { resolveActionLabel } from './action-label'
import { createCodeSkill } from './create-code-skill'
import { resolveSchemaVersion } from '../schema-version'
import { extractJsonObject } from '../resilience'

export function createDeclarativeCodeSkill(options: DeclarativeSkillOptions): Tool {
  const persistenceEnvVar = options.persistenceEnvVar || 'ASSISTANT_HOME'
  let rawFnStr = desugarSandboxImports(stripTypeScript(options.handler.toString().trim()))
  // Arrow functions first: an arrow source also matches the named-function patterns
  // below (`async (a, b) => {}` looks like an identifier call), and prefixing it with
  // `function` yields `function async (a, b) => {}`, a syntax error.
  if (/^(async\s+)?\([^)]*\)\s*=>/.test(rawFnStr)) {
    const isAsync = /^async\s/.test(rawFnStr)
    const prefix = isAsync ? 'async ' : ''
    const inner = isAsync ? rawFnStr.slice(5).trimStart() : rawFnStr
    const match = inner.match(/^\(([^)]*)\)\s*=>/)
    if (match) {
      rawFnStr = prefix + 'function(' + match[1] + ')' + inner.slice(match[0].length)
    }
  } else if (/^async\s+[a-zA-Z0-9_$]+\s*\(/.test(rawFnStr)) {
    rawFnStr = rawFnStr.replace(/^async\s+[a-zA-Z0-9_$]+/, 'async function')
  } else if (/^[a-zA-Z0-9_$]+\s*\(/.test(rawFnStr) && !rawFnStr.startsWith('function')) {
    rawFnStr = 'function ' + rawFnStr
  }

  const sourceCode = `(async () => {
    const schemaVersion = ${JSON.stringify(resolveSchemaVersion(options.schemaVersion))};
    let stage7Runtime;
    try {
      stage7Runtime = require('./stage7-runtime');
    } catch (e) {
      // Fallback
    }
    // Config and credentials must be passed in, not read from module-scope
    // globals: stage7-runtime is loaded with require(), so it has its own scope
    // and cannot see __skill_config / __skill_credentials declared above. Relying
    // on the globals silently gave every Skill an empty config and no credentials.
    const ctx = stage7Runtime ? stage7Runtime.context(Object.assign({
      persistenceEnvVar: ${JSON.stringify(persistenceEnvVar)},
      config: typeof __skill_config !== 'undefined' && __skill_config ? __skill_config : {},
      credentials: typeof __skill_credentials !== 'undefined' && __skill_credentials ? __skill_credentials : {},
      // Everything the runtime cannot derive: this run's identity and the chain it
      // belongs to (§8.5), the hydration chains (§5.2), and where the llm /
      // knowledge / chat ports send their requests (§4.2). schemaVersion is NOT
      // taken from here: it is the Skill's declared version, set below, and the run
      // context must not be able to override what the record was written with.
    }, typeof globalThis.__STAGE7_RUNTIME_OPTIONS !== 'undefined' && globalThis.__STAGE7_RUNTIME_OPTIONS ? globalThis.__STAGE7_RUNTIME_OPTIONS : {}, {
      schemaVersion: ${JSON.stringify(resolveSchemaVersion(options.schemaVersion))},
      hydration: typeof globalThis.__STAGE7_HYDRATION !== 'undefined' ? globalThis.__STAGE7_HYDRATION : {},
    })) : (function () {
      // Fallback runtime (tests, or a host without the shared module). Mirrors the
      // stage7-runtime context shape so handlers that touch ctx.store / ctx.delegate
      // / ctx.render keep working: store is an in-memory map, delegate rejects, and
      // render builds the same blocks the real runtime builds.
      var memory = {};
      return {
        input: typeof __tool_input !== 'undefined' ? __tool_input : {},
        // Resolved configuration. Mirrors stage7-runtime so handlers that read
        // ctx.config behave the same whether or not the runtime module loaded.
        config: typeof __skill_config !== 'undefined' && __skill_config ? __skill_config : {},
        credentials: typeof __skill_credentials !== 'undefined' && __skill_credentials ? __skill_credentials : {},
        getCredential: function (logicalKey) {
          var v = this.credentials[logicalKey];
          return typeof v === 'string' && v.length > 0 ? v : undefined;
        },
        store: {
          collection: 'default',
          getFilePath: function (key) { return String(key) + '.json'; },
          load: function (key, defaultValue) {
            return Object.prototype.hasOwnProperty.call(memory, key) ? memory[key] : (defaultValue === undefined ? [] : defaultValue);
          },
          loadAsync: async function (key, defaultValue) { return this.load(key, defaultValue); },
          save: function (key, data) { memory[key] = data; },
          delete: function (key) { delete memory[key]; },
          list: async function () { return Object.keys(memory); }
        },
        emit: {
          success: (res) => { console.log(JSON.stringify(res)); return res; },
          failure: (err) => { console.log(JSON.stringify({ success: false, error: String(err) })); },
          notConnected: (reason, details) => {
            const out = { success: false, status: 'not-connected', data: null, error: 'Not connected: ' + reason };
            console.log(JSON.stringify(out));
            return out;
          }
        },
        delegate: async function (toolId) { throw new Error('Tool execution environment does not support delegation to ' + toolId); },
        // Same surface as the real runtime (§4.2). Each port fails the way the
        // runtime fails without a host, rather than being absent: a handler that
        // reads ctx.llm should get the documented refusal, not a TypeError.
        tools: {
          call: async function (toolId) { throw new Error('Tool execution environment does not support delegation to ' + toolId); }
        },
        llm: {
          generateStructured: async function () {
            throw new Error('ctx.llm.generateStructured is not available in this runtime');
          }
        },
        knowledge: {
          query: async function () { return []; }
        },
        chat: {
          ask: async function () {
            throw new Error('ctx.chat.ask cannot pause a run for a reply; return { success: false, error } instead');
          },
          notify: async function () {}
        },
        loop: { origin: '', depth: 0, maxDepth: 3 },
        render: {
          text: function (id, title, bodyOrLines) {
            return { id: id, title: title, kind: 'text', body: Array.isArray(bodyOrLines) ? bodyOrLines.join('\\n') : String(bodyOrLines) };
          },
          markdown: function (id, title, bodyOrLines) {
            return { id: id, title: title, kind: 'markdown', body: Array.isArray(bodyOrLines) ? bodyOrLines.join('\\n') : String(bodyOrLines) };
          },
          list: function (id, title, items) {
            return { id: id, title: title, kind: 'text', body: (items || []).map(function (i) { return '- ' + i; }).join('\\n') };
          }
        }
      };
    })();
    // The runtime is a separate require()d module, so the module-scoped
    // __tool_input is not visible to it and ctx.input comes back empty. Hand
    // the real input over explicitly.
    if (typeof __tool_input !== 'undefined') {
      ctx.input = __tool_input;
    }
    // Same for resolved configuration: the runtime is a separate module, so it
    // cannot see this module-scoped global. Hand it over explicitly.
    if (typeof __skill_config !== 'undefined' && __skill_config) {
      ctx.config = __skill_config;
    }
    // Same scoping problem for __execute_tool: the executor defines it on the
    // wrapper script, the runtime module cannot see it, so a handler calling
    // ctx.delegate would always hit the runtime's "no delegation" rejection.
    // Rebind it to the executor's bridge when one is present.
    if (typeof __execute_tool === 'function') {
      var __bridge = __execute_tool;
      ctx.delegate = async function (toolId, toolInput) { return await __bridge(toolId, toolInput); };
    }

    // Shared LLM-output parser, serialized verbatim from src/adk/resilience.ts
    // via Function.prototype.toString: the sandboxed handler has no module
    // scope, so skills call the same single implementation the host-side
    // executors use instead of re-rolling the greedy-regex extraction.
    const extractJsonObject = ${extractJsonObject.toString()};
    ${options.preamble ? desugarSandboxImports(options.preamble) + '\n' : ''}const handler = ${rawFnStr};
    try {
      const result = await handler(ctx.input, ctx);
      if (result) {
        ctx.emit.success(result);
      }
    } catch (err) {
      ctx.emit.failure(err);
    }
  })();`

  // The gate is confirmBeforeSend, full stop (checklist §4.3). An author cannot
  // switch it off for a Skill that needs it, for any trigger kind.

  return createCodeSkill({
    id: options.id,
    name: options.name,
    description: options.description,
    manifest: {
      ...(options.manifest || {}),
      sourceCode,
      persistenceEnvVar,
      // The Overview Run button reads manifest.actionLabel and falls back to a
      // bare "Run", which told the user nothing about what pressing it would do.
      // Defaulting the label to the Skill's own name means every button is
      // Skill-specific, without each Skill having to remember to set one -- only
      // the 16 career Skills did, and the other 59 user-triggered Skills all read
      // "Run". An explicit actionLabel in options.manifest still wins.
      ...(resolveActionLabel(options.name, (options.manifest as { actionLabel?: string } | undefined)?.actionLabel)),
      ...(options.emitEvent ? { emitEvent: options.emitEvent } : {}),
      ...(options.configSchema ? { configSchema: options.configSchema } : {}),
      ...(options.endpointConfigKey ? { endpointConfigKey: options.endpointConfigKey } : {}),
    },
    configSchema: options.configSchema,
    inputSchema: options.inputSchema,
    outputSchema: options.outputSchema,
    // No self-subscription is appended for `emitEvent`. An earlier version added
    // one so the event would show up in the Overview trigger graph, but a
    // subscription is also a dispatch edge: the runtime resolves subscribers by
    // id and does not exclude the emitter, so declaring `emitEvent` made the
    // Skill re-run itself. For a gated Skill that meant one user action
    // sending the email twice. The event is already visible from the
    // declaration itself, and `GET /triggers` reports it as an emitted event.
    triggers: options.triggers,
    confirmBeforeSend: options.confirmBeforeSend,
    sideEffectClass: options.sideEffectClass,
    domainKnowledge: options.domainKnowledge,
    isSkill: options.isSkill,
    schemaVersion: options.schemaVersion,
  })
}
