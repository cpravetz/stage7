# Tool Host API

The contract every stage7 tool runs under — native executor tools, sandboxed code tools
(JavaScript / TypeScript / Python), and MCP tools — and the host functions a tool may call
to reach other tools, configuration, credentials, and persistence.

Everything here describes behavior that already exists and is pinned by tests
(`services/tool-executor/__tests__/tool-host-api.test.ts` and the suites it cites).
Nothing on this page is aspirational.

## The execution contract

Every tool execution is one call:

```
execute(input, resolvedCredentials)
```

- `input` — the caller's input, passed as-is (schemas describe the contract; dispatch
  does not re-validate). For native executor tools, dispatch shallow-copies input and
  adds camelCase aliases for every `snake_case` key before the executor sees it
  (`ToolDispatcher.dispatch`, native-binding branch).
- `resolvedCredentials` — credentials the **CredentialProvider already resolved** from
  Vault, environment, or stored configuration *before* dispatch. A tool never resolves
  credentials itself; it receives the plaintext values as this second argument. See
  [Credential and config schema conventions](#credential-and-config-schema-conventions).

Results flow back through one envelope. Native executors return
`{ success: boolean, error?: string, durationMs?: number, ...data }` — a result without a
`success` flag is a dispatch failure, not a silent pass-through. Code tools print exactly
one JSON object to stdout and it becomes the execution output verbatim. MCP tools return
`{ content, isError }` from the server's `tools/call`.

Permission semantics live outside the tool. `ToolExecutor.executeOrRequestCredentials`
resolves credentials first (a missing required credential pauses with HTTP 428, a required
confirmation with 403), then dispatches. A tool that cannot proceed should return a
failure envelope — it should not throw raw errors at its caller.

### The two binding types behind the same contract

| | Native tool | Code tool |
|---|---|---|
| `manifest.json` | `type: "native"`, `executor: <NativeExecutorKey>` | `type: "code"` (or `manifest.language` set) with `sourceCode`, or a folder-hosted source file (`codeFile`) |
| Implementation lives | an executor class in `services/tool-executor/src/executors/` | the tool's own folder or `manifest.sourceCode` |
| Where `execute` runs | in-process, bound through `ExecutorBindings` | child process, sandboxed by `CodeExecutor` (bwrap isolation in acceptance tests) |
| Sees credentials | second argument to `executor.execute` | `__skill_credentials` global / `ctx.credentials`, plus per-key env vars for declared `envVar`/`configKey` sources |
| Calls other tools | not through the host API (compose at the Skill layer instead) | `__execute_tool(toolId, input)` / `ctx.delegate(toolId, input)` |

MCP tools do not implement `execute` at all — dispatch forwards to the registered MCP
server's `callTool`. They are listed here because callers see one contract: credential
resolution, confirmation gating, idempotency, and audit logging happen identically for all
three bindings before and after the tool's own code runs.

## Host functions for sandboxed code tools

A sandboxed code tool's process is created with a **prelude** of host globals before its
own source runs. These are the only stage7 capabilities a tool can reach from inside the
sandbox; everything else in the process is unreachable (no filesystem outside the
sandbox dir, no network except through `fetch` to explicitly configured endpoints, and —
in acceptance-test isolation — no network at all).

### Calling other tools

```js
// JavaScript
const r = await __execute_tool(toolId, input);
```

```python
# Python
r = await __execute_tool(tool_id, input)
```

Runs another registered tool by id (or exact tool name) and returns its normalized
`{ success, data, ... }` envelope. This is the documented form of the historical
`__execute_tool` mechanism: the same `NestedExecutor` callback every skill uses, at
`ToolExecutor.nestedExecutorCallback`.

- **Depth limit:** nesting deeper than `MAX_NESTING_DEPTH` (4) fails with
  `{ success: false, error: 'Maximum nesting depth (4) exceeded…' }`.
- **Confirmation inheritance:** a callee marked `confirmBeforeSend` runs nested only if
  the *caller's* execution was already approved (or the call passes `dryRun: true`).
  Re-deriving the gate at the callee would discard a decision the user already made —
  the approval propagates down, never up.
- **Missing tool:** returns a classified error envelope with `status: 'not-connected'`
  and a `classified` record (category, severity, retryable), not a throw.
- **Credential pauses:** a nested call to a tool with missing credentials returns
  `{ success: false, error: 'Credentials required for nested tool: <name>' }` — the
  nested boundary does not open a credential prompt inside the caller's execution.
- **Output normalization:** non-envelope callees (native, openapi, mcp) get their raw
  payload wrapped into `{ success, data, status, error }` so a caller reading
  `result.success` sees a real answer for every tool type.

In the runtime context (below), `ctx.delegate(toolId, input)` is the same call. It works
in every sandboxed code tool: CodeExecutor publishes the execution-scoped bridge URL to
`globalThis.__STAGE7_BRIDGE_URL`, and the runtime module — which cannot see the script's
own `__execute_tool` binding — falls back to that URL. It throws only when the sandbox
has no bridge at all (e.g. isolated acceptance tests).

> **JavaScript gotcha:** a tool that uses both `require('./stage7-runtime')` and a
> top-level `await` is treated as an ES module by Node (top-level await wins over the
> CommonJS heuristics), where `require` is undefined. Wrap async work in an IIFE:
> `const ctx = require('./stage7-runtime').context(); (async () => { ... })();`

### Reading input, config, and credentials

These globals exist in every sandbox (JavaScript and Python):

| Global | Type | Meaning |
|---|---|---|
| `__tool_input` | object | The execution input, exactly as passed. |
| `__skill_config` | object | The tool's merged configuration: `externalConfig` over `manifest.config`, plus credential properties that declare a `configKey`. |
| `__skill_credentials` | object | The CredentialProvider-resolved credentials, keyed by the logical keys from `configSchema.properties`. Missing keys are `''`, never absent. |
| `__credential_sources` | array | The `NamedCredentialSource` list (`logicalKey`, `vaultSecretId`/`envVar`/`configKey`, `sensitive`) behind those credentials. |
| `__getCredential(logicalKey)` | function | `__skill_credentials[logicalKey]` — resolved credential by key, or `''`. |
| `__getCredentialSource(logicalKey)` | function | The credential source record for a key, if it declared one. |
| `__resolveAuth(auth)` | function | Resolves one `auth` descriptor into request headers (see below). |
| `__execute_tool(toolId, input)` | function | Nested tool execution (above). |

`__resolveAuth` is the canonical auth-to-header resolution (inlined verbatim from
`src/adk/shared/stage7-auth.js` in JavaScript; mirrored semantically in the Python
prelude). Given `{ type: 'bearer' | 'basic' | 'api_key' | 'custom', … }`, it returns
`{ headers, type }` with every value resolved: an object value may reference the Vault
(`vaultSecretId`, fetched with the per-execution service token CodeExecutor mints and
injects as `__STAGE7_VAULT_TOKEN`) or the environment (`envVar`, `configKey`); a string
value may use `${VAR}` environment references. Everything that cannot be resolved
degrades to `''` — a missing credential must never throw inside tool code.

### The runtime context object

`require('./stage7-runtime')` (available in every JavaScript sandbox, copied in by
CodeExecutor) exports `context(opts?)` — the same function Skills use
(`src/adk/shared/stage7-runtime.js`):

```js
const ctx = require('./stage7-runtime').context();
```

| Member | Signature | What it does |
|---|---|---|
| `ctx.input` | — | Same as `__tool_input`. |
| `ctx.config` | — | Same as `__skill_config`. |
| `ctx.credentials` | — | Same as `__skill_credentials`. |
| `ctx.getCredential(key)` | `(logicalKey: string) => string \| undefined` | Resolved credential, or `undefined` when not configured. Treat `undefined` as "not connected"; do not guess. |
| `ctx.store.load(key, default?)` | sync | Local-first read (assistant dir, then the shared collection store). |
| `ctx.store.loadAsync(key, default?)` | async | Mongo-backed read (artifacts service), falling back to the local file. |
| `ctx.store.save(key, data)` | sync write, async mirror | Writes locally and mirrors to the artifacts service. The write is logged so cleanup can tell created from pre-existing keys. |
| `ctx.store.delete(key)` | — | Removes local files and the remote copy. |
| `ctx.store.list()` | async | Keys in the artifacts collection (remote only). |
| `ctx.emit.success(result)` / `ctx.emit.failure(error, result)` / `ctx.emit.notConnected(reason, details?)` | — | Print the standard result envelope (`success: true/false` / `status: 'not-connected'`) and return it. Prefer these to hand-building JSON — they are what the result-contract tests assert against. |
| `ctx.delegate(toolId, input)` | async | `__execute_tool` through the context (throws when the sandbox has no bridge). |
| `ctx.render.text(id, title, bodyOrLines)` / `.markdown(...)` / `.list(id, title, items)` | — | Build presentation blocks for `present`. |

Persistence scope: `ctx.store` reads and writes the directory named by the
`persistenceEnvVar` (default `ASSISTANT_HOME`), plus the shared collection store —
the sandbox cannot reach arbitrary filesystem paths.

### Result contract for code tools

A code tool communicates by printing **exactly one JSON object** to stdout. The
execution output is that object, parsed. Exit code 0 with no output becomes
`{ success: true, output: 'Execution completed with no output' }`; a non-zero exit
fails the execution with stderr as the error. Output is capped at 10 MB, the default
timeout at 30 s (5 minutes max), and either limit kills the process.

Result-emit helpers (`ctx.emit.*`) exist because consumers — including dispatch's own
failure detection — read the shape. A payload carrying `error` is a failed result
unless it also carries `success: false` (a nested callee's failure being relayed by a
tool that itself exited 0).

## Credential and config schema conventions

Declared in `manifest.configSchema` (JSON Schema). Resolution happens in
`ToolConfigResolver` before dispatch; a tool only ever sees resolved values.

A configSchema property is a **credential** when it declares a source annotation;
otherwise it is plain operator configuration resolved into `__skill_config`:

| Annotation | Meaning |
|---|---|
| `vaultSecretId` | Resolve from Vault by explicit secret id/name. |
| `envVar` | Resolve from the process environment of the tool-executor service — a deliberate deployment-level binding. |
| `configKey` | Resolve from the tool's stored `externalConfig` at this (possibly nested) path. |
| `sensitive: true` (+ `format: 'password'`) | Marks the value a secret: redacted from logs, never echoed in execution records. |
| `x-stage7-secret: true` | Vault-backed secret field on generated tools (see TOOL-DEVELOPMENT.md). |

Resolution order per credential, first value wins: caller-provided input →
`externalConfig` / `manifest.config` → declared source (`envVar` / `configKey`) →
Vault (`secret:<logicalKey>`, created empty on first use so operators have a place to
fill it). A required credential that resolves to nothing produces a
`CredentialRequiredError` (HTTP 428 on the execute route) naming the missing keys —
the execution pauses; it does not run half-configured.

Vault secret naming is `secret:<credentialKey>` — the logical key from
`configSchema.properties` — so multiple tools can share one secret without coupling to
a tool id. Generated tools that invent a `vaultSecretId` are matched by name against
existing Vault entries using the tool name, property label/description, and recorded
capability request as hints.

## Host functions for native executor tools

A native executor runs in-process and does not get the sandbox prelude. Its host
interface is the `NativeExecutor` contract itself
(`services/tool-executor/src/services/ExecutorBindings.ts`):

```ts
export interface NativeExecutor {
  execute(input: unknown, credentials: ToolCredentials): Promise<unknown>;
}
```

One factory per key in `NATIVE_EXECUTOR_FACTORIES`; `createNativeExecutor(key)` builds
the executor for dispatch, and `isResolvableExecutorKey(key)` is the load-time check
`ToolManifestLoader` runs — a manifest naming an unknown executor key fails at boot,
before the tool can ever dispatch. Executors share the service's own integrations
(CredentialProvider results, audit log, reconciliation) rather than calling host
functions.

Composition that today goes through `__execute_tool` in code tools (higher-order
skills delegating to lower-order base tools) has its native analog in the
`NestedExecutor` type — the same callback dispatch hands to code tools; event triggers
use it too. Native executors that need another tool's result should receive it as
input data; if a native executor genuinely must invoke another tool, it goes through
the same `NestedExecutor` callback wiring, not ad-hoc HTTP.

## What a tool may NOT do

- Resolve or receive credentials by any path other than the resolved-credentials
  argument / prelude globals. Generated code that reads `process.env` directly fails
  its acceptance tests (`generatedToolUsesProcessEnvironment`).
- Open network connections during acceptance-test isolation, or use HTTP clients other
  than `fetch` (JS) / `urllib.request.urlopen` (Python) when HTTP fixtures are declared
  — unmatched or unused fixtures fail the test closed.
- Exceed `MAX_NESTING_DEPTH` nested tool calls (4), including transitively.
- Bypass confirmation gates: a `confirmBeforeSend` callee nested without inherited
  approval is refused.
- Write outside its persistence scope (`ASSISTANT_HOME` / collection store) — the
  sandbox cannot see other paths.

## File map

| Surface | Source |
|---|---|
| Dispatch + native binding | `services/tool-executor/src/services/ToolDispatcher.ts` |
| Executor registry / `NativeExecutor` | `services/tool-executor/src/services/ExecutorBindings.ts` |
| Credential resolution | `services/tool-executor/src/services/ToolConfig.ts`, `CredentialProvider.ts` |
| Nested execution + output normalization | `services/tool-executor/src/services/ToolExecutor.ts` (`nestedExecutorCallback`, `normalizeNestedPayload`) |
| Sandbox prelude + `__execute_tool` bridge | `services/tool-executor/src/executors/CodeExecutor.ts` |
| Auth-to-header resolution | `services/tool-executor/src/adk/shared/stage7-auth.js` |
| Runtime context (`ctx.*`) | `services/tool-executor/src/adk/shared/stage7-runtime.js` |
| Manifest schema (`createToolSchema`) | `services/tool-executor/src/types/manifest.ts` |
| Tool-facing tests | `services/tool-executor/__tests__/tool-host-api.test.ts` |

Related: [TOOL-DEVELOPMENT.md](./TOOL-DEVELOPMENT.md) for generated-plugin acceptance
tests and vault-backed secret schemas; [ADK_DEVELOPER_GUIDE.md](./ADK_DEVELOPER_GUIDE.md)
for the assistant/skill layer.
