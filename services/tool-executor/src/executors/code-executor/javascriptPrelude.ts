import { javascriptHttpMockPrelude } from './httpMocks';
import type { CodeExecutionOptions, SandboxRuntimeOptions } from './types';

export interface JavaScriptPreludeArgs {
  options: CodeExecutionOptions;
  resolvedCreds: Record<string, string | undefined>;
  sourceMapJson: string;
  vaultToken: string;
  authPrelude: string;
}

/**
 * Build the script the JavaScript sandbox runs: input/config/credentials,
 * credential helpers, the hydration/runtime-options globals, the per-run
 * vault token, the inlined stage7-auth module, any isolated HTTP fixtures,
 * then the tool's own code.
 *
 * Generated source code frequently contains backticks (template literals),
 * which would close an outer template literal early and truncate the
 * prelude. Build the wrapped script with plain string concatenation so a
 * backtick in generated code can never break the wrapper.
 */
export function buildJavaScriptPrelude(args: JavaScriptPreludeArgs): string {
  const { options, resolvedCreds, sourceMapJson, vaultToken, authPrelude } = args;
  const code = options.code;
  const prelude =
    'const __tool_input = ' + JSON.stringify(options.input || {}) + ';\n' +
    'const __skill_config = ' + JSON.stringify(options.config || {}) + ';\n' +
    'const __skill_credentials = ' + JSON.stringify({ ...resolvedCreds, ...options.credentials }) + ';\n' +
    'const __credential_sources = ' + sourceMapJson + ';\n' +
    'function __getCredential(logicalKey) {\n' +
    '  return __skill_credentials[logicalKey] || \'\';\n' +
    '}\n' +
    'function __getCredentialSource(logicalKey) {\n' +
    '  return __credential_sources.find(s => s.logicalKey === logicalKey);\n' +
    '}\n' +
    // Runtime context the sandbox cannot derive for itself (§4, §5, §8.5).
    // Hydration adapters arrive as source text and are re-created here, so the
    // adapter the host describes is the adapter the write path runs.
    'function __stage7Hydration() {\n' +
    '  const spec = ' + JSON.stringify(serializeHydration(options.runtime?.hydration)) + ';\n' +
    '  const chains = {};\n' +
    '  for (const collectionName of Object.keys(spec)) {\n' +
    '    chains[collectionName] = spec[collectionName].map(function (adapter) {\n' +
    '      let upgrade = function (doc) { return doc; };\n' +
    '      try {\n' +
    '        upgrade = new Function(\'return (\' + adapter.upgrade + \');\')();\n' +
    '      } catch (e) {\n' +
    '        // An adapter that cannot be rebuilt is skipped rather than silently\n' +
    '        // half-applied; the document stays at its stored version.\n' +
    '      }\n' +
    '      return { toVersion: adapter.toVersion, upgrade: upgrade };\n' +
    '    });\n' +
    '  }\n' +
    '  return chains;\n' +
    '}\n' +
    'const __stage7_runtime_options = ' + JSON.stringify({
      persistenceEnvVar: options.persistenceEnvVar,
      schemaVersion: options.runtime?.schemaVersion,
      executionId: options.runtime?.executionId,
      assistantId: options.runtime?.assistantId,
      tenantId: options.runtime?.tenantId,
      // The run's user (OD-25 D1/D2) travels into the sandbox too: the runtime
      // forwards it as x-stage7-user-id on remote skill-store calls, so the
      // API scopes the mirrored record to the same owner whose home root the
      // host injected. Without it the mirror request arrived identity-less.
      userId: options.runtime?.userId,
      endpoints: options.runtime?.endpoints,
      loop: options.runtime?.loop,
    }) + ';\n' +
    'globalThis.__STAGE7_RUNTIME_OPTIONS = __stage7_runtime_options;\n' +
    'globalThis.__STAGE7_HYDRATION = __stage7Hydration();\n' +
    'globalThis.__STAGE7_LOOP = JSON.parse(' + JSON.stringify(JSON.stringify(options.runtime?.loop || null)) + ');\n' +
    // Per-execution vault credential, consumed by the inlined stage7-auth.js
    // below (its vault fetch reads globalThis.__STAGE7_VAULT_TOKEN). Assigned
    // as a true global — a top-level `const` would not be visible through
    // globalThis inside the inlined module.
    'globalThis.__STAGE7_VAULT_TOKEN = ' + JSON.stringify(vaultToken) + ';\n' +
    // Inlined verbatim from src/adk/shared/stage7-auth.js — defines __resolveAuth
    // (and __resolveAuthValue). Never hand-maintain this logic here.
    authPrelude.replace(/\n$/, '') + '\n' +
    (options.httpMocks?.length ? javascriptHttpMockPrelude(options.httpMocks) : '') +
    code;
  return prelude;
}

/** The loopback bridge prelude exposing `__execute_tool` to the sandbox script. */
export function javascriptBridgeCode(bridgeUrl: string): string {
          return `const __bridge_url = '${bridgeUrl}';
// The stage7-runtime module cannot see this script's __execute_tool (module
// scope), so it reads the bridge URL from globalThis in ctx.delegate.
globalThis.__STAGE7_BRIDGE_URL = __bridge_url;
async function __execute_tool(toolId, input) {
  const res = await fetch(__bridge_url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ toolId, input }),
  });
  if (!res.ok) throw new Error('Tool execution failed: ' + await res.text());
  return res.json();
}
`;
}

/**
 * Serialize hydration adapter chains for the sandbox.
 *
 * The adapter's `upgrade` is its own source text, as `Function.prototype.toString`
 * renders it. A bound or native function has no reconstructable source, so it is
 * dropped with the chain left intact — a missing step is caught by the parity test
 * rather than silently shipping an adapter that does nothing in the sandbox only.
 */
function serializeHydration(
  hydration: SandboxRuntimeOptions['hydration'] | undefined,
): Record<string, Array<{ toVersion: number; upgrade: string }>> {
  const out: Record<string, Array<{ toVersion: number; upgrade: string }>> = {};
  for (const [collection, adapters] of Object.entries(hydration || {})) {
    const serialized: Array<{ toVersion: number; upgrade: string }> = [];
    for (const adapter of adapters || []) {
      const source = adapter?.upgrade ? Function.prototype.toString.call(adapter.upgrade) : '';
      if (!source || /\[native code\]/.test(source)) continue;
      serialized.push({ toVersion: adapter.toVersion, upgrade: source });
    }
    if (serialized.length > 0) out[collection] = serialized;
  }
  return out;
}
