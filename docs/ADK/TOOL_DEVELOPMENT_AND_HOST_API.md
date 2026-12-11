# Tool & Skill Development Guide

How to build executable Tools and higher-order Skills for Stage7 Assistants.

**Tools and Skills are different capabilities.** A Tool performs a bounded operation: it is
locally executed TypeScript/JavaScript or Python code, or an integration invoked through MCP or
OpenAPI. Its schemas and manifest describe how to call and configure it. A Skill is a higher-order
Assistant function that leverages LLM reasoning to interpret a goal, decide how to proceed, and
coordinate or compose Tools. A Skill may ask for user input; a Tool should receive its required
values through its declared input/configuration contract.

Some existing ToolExecutor and ADK APIs use “skill” in names such as `createDeclarativeCodeSkill`,
or represent a code-backed capability with a shared Tool descriptor. That is an implementation
compatibility detail, not a reason to treat an executable Tool as a higher-order Skill. When using
those APIs to register a lower-order executable Tool, set `isSkill: false` where supported and keep
LLM planning/orchestration in the Assistant/Skill layer.

## Generated plugin acceptance tests

ToolExecutor resolves a capability against the registered tool catalog and approved MCP
integrations before generating a plugin. For generated plugins, it asks Brain for a deterministic
acceptance contract in a separate request from the code-generation request. The contract contains
up to five named input/expected-output cases. Generated source is run against those cases before
deployment; every result must be a single JSON object matching the expected output exactly.
Passing contract metadata and the contract are persisted with the plugin for inspection and reuse.

These tests run without credentials, configuration, callbacks, persistence access, or network
access. On Linux, the test runner requires `bubblewrap` (`bwrap`) and `prlimit`; it creates network
and PID namespaces, exposes only the runtime and a temporary working directory, and applies time,
memory (Python address-space and Node data/heap), file-size, and descriptor limits. If that isolation
cannot be established, plugin testing fails closed and the plugin is not registered. Install both
system tools in every ToolExecutor runtime image and configure the host/container runtime to permit
bubblewrap's user, network, and PID namespaces. Do not work around unavailable isolation by
granting the service broad `CAP_SYS_ADMIN` privileges.

Contract tests establish only the behaviors covered by their deterministic cases. They do not prove
that a live third-party API, credentials, or external service is available or correctly configured.
HTTP integration cases can declare local fixtures by method, URL pattern, expected request body,
and fixed response. The harness intercepts JavaScript `fetch` and Python `urllib.request.urlopen`,
and fails tests for unmatched requests or fixtures the plugin did not use. Other HTTP clients are
not yet supported by the fixture interceptor and will fail closed in the network-isolated test
namespace. Live smoke tests require separate explicit authorization and must not run as part of
automatic plugin creation.

## Folder-hosted code tools

A `/tools` folder may carry a real JavaScript, TypeScript, or Python source file instead of an
executor binding. This is the folder-carries-code option: the folder is the tool's whole
implementation, portable by construction, with no compiled service build behind it.

Declare it with `type: "code"` and a `codeFile`:

```json
{
  "id": "text_fingerprint",
  "name": "Text Fingerprint",
  "description": "...",
  "type": "code",
  "manifest": {
    "language": "javascript",
    "codeFile": "text_fingerprint.js",
    "configSchema": { "...": "credential declarations, same conventions as any tool" },
    "testContract": { "...": "optional, same schema as generated-plugin contracts" }
  },
  "inputSchema": { "...": "..." },
  "outputSchema": { "...": "..." },
  "isSkill": false
}
```

How it executes:

- `ToolManifestLoader` reads the source file at load time and inlines it as
  `manifest.sourceCode`; dispatch routes the tool through the same `CodeExecutor` sandbox path
  runtime-built plugins travel. The file extension determines the sandbox language (`js`/`mjs`/`cjs`
  → JavaScript, `ts` → TypeScript, `py` → Python); the extension wins over a contradictory
  `manifest.language`.
- Credentials resolve through the standard `CredentialProvider` flow before dispatch and reach the
  tool through the sandbox prelude (`__getCredential` / `__skill_credentials`) — see
  [Tool Host API](#tool-host-api), below.
- Load-time validation follows the same fail-loud rules as native manifests: a code file with an
  unsupported extension, an empty file, or a malformed `testContract` fails the boot with a named
  error; a missing code file skips the folder with a warning.
- A folder tool may ship a `testContract` with the same schema generated plugins are held to
  (up to five deterministic cases, optional HTTP fixtures). The same acceptance runner executes it
  in the isolated sandbox; the shipped `tools/text_fingerprint` example demonstrates the full
  contract, including credential-injected cases.

The reference implementation is `tools/text_fingerprint/` — one JS source file, one manifest, no
shim and no build step.

## Vault-backed secret schemas

Do not pass a secret as ordinary mission text, a tool default, generated source, or a test
fixture. A Planner may request a missing secret by prefixing one clarification question with
`[secret:<key>] `, where `<key>` contains only letters, digits, underscores, or hyphens. The
Mission Room sends the entered value directly to Vault and sends only a `vault://<id>` reference
to the Planner and task Agents.

Generated tools must mark secret inputs with `x-stage7-secret: true`, `format: password`, and
`writeOnly: true`. ToolExecutor accepts a Vault reference in that field, resolves it immediately
before execution, and keeps the reference—not the plaintext—in execution input and Agent-visible
results. Mark secret-valued output properties with `x-stage7-secret: true`; ToolExecutor stores
those values in Vault and returns only a Vault reference. Never log, echo, or place real secrets in
acceptance tests. Use dummy values in contract tests.

The canonical secret flags are `x-stage7-secret: true` — or `sensitive: true` together with
`format: 'password'`; either form routes the value to Vault (`ToolConfig.isVaultSecretProperty`).
The legacy `isSecret` marker accepted by the blueprint validator is a deprecated alias kept for
the shipped assistant folders: it satisfies validation but does not itself route a value to Vault,
so new Skills must use one of the canonical forms.

`inputSchema`, `configSchema`, and `outputSchema` are separate tool contracts. Agents receive all
three schemas; the Tools page displays and edits them independently. Use `configSchema` only for
user-provided settings that should persist consistently across executions, such as an account or
service endpoint. Use `inputSchema` for values supplied or changed for a particular execution,
including mission-specific values such as a recipient, message, query, or one-time credential.
Per-execution credentials should be marked secret inputs, not stored as persistent configuration or
plaintext configuration defaults.

## Mission interruptions and tool permissions

When a task lacks a user-provided value, its Agent can pause by returning
`__ASK_USER__:{"question":"..."}` as its final response. The Mission Room stores the pending
task and question with the mission checkpoint. A user answer resumes that task as a continuation;
completed mission tasks and action receipts are carried forward so successful side effects are not
replayed. Prefix a question with `[secret:<key>] ` to render a password field and save its answer
directly to Vault. Only the resulting `vault://` reference is sent to the Agent.

When ToolExecutor discovers an MCP capability that needs consent, the mission pauses with a
permission card showing the tool, trust level, side effects, data classes, credential requirements,
and scope choices. Granting or denying permission resumes the interrupted task with the decision.
Pending MCP permission requests are persisted under `TOOL_PERMISSION_REQUEST_STORE_DIR` (default
`/tmp/stage7-tool-permissions`) so a ToolExecutor process restart does not silently discard the
request. Mission execution, Temporal management, checkpointing, and continuation run within the
existing Stage7 service containers.

For the composition model (workflows and assistant definitions) see
[ADK_DEVELOPER_GUIDE.md](./ADK_DEVELOPER_GUIDE.md).

## Mission-generated Skills and batch execution

Successful mission trajectories can be synthesized into reusable higher-order ADK Skills through
`POST /api/v1/compile-skill`. The request identifies the trajectory, target skill name and
category, and author Assistant; the response contains the registered Skill. ToolExecutor also
writes the generated TypeScript implementation under
`services/tool-executor/src/assistants/<assistant-id>/skills/generated/`. The compiler validates
the structured synthesis, declared schemas, and JavaScript syntax, but does not behaviorally test
the generated implementation. A Skill is not itself an executable Tool: if its implementation
needs to perform an operation, it should call an appropriate registered Tool. Review generated
source and its required credentials before granting or executing the Skill.

For one-off sequential execution, `POST /api/tool-executor/tools/execute-batch` accepts 1–20
registered tool steps and a JSON Schema for the final output. Each step may set
`includePreviousOutput` to pass the preceding result as `previousOutput`; only the last result is
returned, and only if it matches the supplied schema. Requests require Assistant context. Batch
steps execute through the existing CodeExecutor and nested-tool bridge, so they retain that
runtime's capabilities and limits rather than running in a separate isolation boundary.

See the [User Guide](./USER_GUIDE.md) for mission learning, recurring schedule, entity-memory,
and Agent skill-grant behavior.

## Tool and Skill responsibilities

A Tool is the executable capability an Assistant can call. Stage7 supports locally run code
(TypeScript/JavaScript or Python) and integrations through MCP or OpenAPI. Tools can access
computation, data, and external services within their declared contracts and runtime permissions.
A Skill is a higher-order Assistant capability: it leverages LLM reasoning to interpret and carry
out a user goal, calling one or more Tools as appropriate. Do not implement planning or open-ended
decision-making as a Tool handler.

**Examples:**
- A locally executed tool that validates or transforms data
- An OpenAPI tool that calls a CRM endpoint
- An MCP tool that sends an approved message
- A Skill that determines what information is missing, gathers it, and coordinates the tools needed
  to complete a user request

## Implementing a locally executed Tool

Use a code Tool for a bounded operation whose behavior is implemented in TypeScript/JavaScript or
Python. Use MCP or OpenAPI when the capability is provided by an external integration. A Tool may
delegate to another Tool where supported, but delegation does not turn it into a Skill: the
higher-order Skill/Assistant remains responsible for LLM-backed planning and coordination.

### Step 1: Declare the tool contract

```ts
import { createTool } from '../adk';

export const planningTool = createTool({
  id: 'event_planning_budgeting',
  name: 'Event Planning & Budgeting',
  description: 'Create an event plan and budget.',
  type: 'code',
  inputSchema: {
    type: 'object',
    properties: { eventName: { type: 'string' } },
    required: ['eventName'],
  },
  outputSchema: {
    type: 'object',
    properties: { success: { type: 'boolean' } },
  },
});
```

For a locally executed Tool, the registered manifest must also identify its language and provide
its executable source (or use the existing code factory described below to generate that source).
MCP and OpenAPI tools instead carry the corresponding integration details in their manifests.

`outputSchema` is enforced at runtime. A result that does not match is logged and the mismatches are
attached to the execution as `outputSchemaIssues`, so contract drift is observable rather than
silent.

### Step 2: Implement the bounded operation

The existing `createDeclarativeCodeSkill` factory is a compatibility API for producing a
locally-executed code Tool from a handler. Despite its name, a handler built this way is not an
LLM-backed Skill. It generates the executable `sourceCode` wrapper and wires persistence, Tool
delegation, and rendering. Use it for bounded tool behavior, not for LLM planning.

The remainder of this section documents that ToolExecutor code-handler API and its current
registry conventions. It is not a definition of an Agent Skill or a prescription to implement
LLM-backed Skills as ordinary Tool handlers.

```ts
import {
  createDeclarativeCodeSkill,
  SchemaProps,
  createSchemaRecord,
} from '../data/skills/code-skill-factory';

export const sendEmail = createDeclarativeCodeSkill({
  id: 'send-email',
  name: 'Send Email',
  description: 'Sends an email to a specified recipient',
  isSkill: false,
  persistenceEnvVar: 'EMAIL_HOME',
  emitEvent: 'email-sent',
  inputSchema: createSchemaRecord({
    to: SchemaProps.text({ description: 'Recipient email' }),
    subject: SchemaProps.text(),
    body: SchemaProps.text({ description: 'Email body (HTML)' }),
    cc: SchemaProps.textArray({ description: 'Optional CC recipients' }),
  }),
  outputSchema: createSchemaRecord({
    success: SchemaProps.boolean({ description: 'Whether the email was sent' }),
    data: SchemaProps.object({ messageId: SchemaProps.text(), timestamp: SchemaProps.text() }),
  }),
  handler: async function handler(input, ctx) {
    const to = String(input.to || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      return { success: false, status: 'invalid-input', error: `Invalid email address: ${to}` };
    }

    const transporter = createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      from: process.env.SMTP_FROM,
    });
    const result = await transporter.sendMail({
      from: process.env.SMTP_FROM,
      to,
      subject: input.subject,
      html: input.body,
    });

    const sent = { messageId: result.messageId, timestamp: new Date().toISOString() };
    ctx.store.save('last-sent', sent);
    const report = ctx.render.text('report', 'Email Sent', [`To: ${to}`, `Message ID: ${sent.messageId}`]);

    return { success: true, status: 'ok', data: sent, present: [report] };
  },
});
```

### Step 3: Register the Tool

The current assistant/domain registry may use a `skills` array for compatibility. Export and add
the code-backed Tool there as required by that registry, marking it `isSkill: false` where
supported; this registry naming does not change its architectural role. Higher-order Skills belong
in the Assistant/Agent orchestration layer and call Tools through the available runtime interface.

```ts
import { leadDealAdvisory } from './lead-deal-advisory';

export const salesSkills = [leadDealAdvisory, /* ... */];
```

## The `ctx` object

| Property        | Type                                                            | Description                                       |
|-----------------|-----------------------------------------------------------------|---------------------------------------------------|
| `ctx.input`     | `Record<string, unknown>`                                       | The validated input object                        |
| `ctx.store`     | `{ collection, load, save, loadAsync, getFilePath, delete, list }` | JSON key-value store resolved from `persistenceEnvVar` |
| `ctx.delegate`  | `(toolId, input) => Promise<any>`                                | Call another skill or tool                        |
| `ctx.render`    | `{ text, markdown, list }`                                      | Build presentation blocks for the UI              |
| `ctx.emit`      | `{ success, failure, notConnected }`                            | Emit the final result envelope                    |

```ts
// Persistence — no fs, no path joins
const previous = ctx.store.load('scored-leads', []);
const filePath = ctx.store.getFilePath('scored-leads');   // for display / diagnostics only
ctx.store.save('scored-leads', next);
const keys = await ctx.store.list();
await ctx.store.delete('scored-leads');

// Delegation
const research = await ctx.delegate('market-research', { query: input.query });
if (research && research.success) {
  // use research.data
} else {
  // record the failure; do not report a complete evaluation you did not perform
}

// Rendering — returns PresentationBlock values for `present`
const report = ctx.render.text('report', 'Lead Scores', ['Line 1', 'Line 2']);
const md = ctx.render.markdown('notes', 'Notes', '## Heading');
const bullets = ctx.render.list('items', 'Items', ['a', 'b']);
```

Delegation returns `{ success, error, ... }` on failure instead of throwing, so always check the
result. Nested execution is bounded by `MAX_NESTING_DEPTH` in ToolExecutor. Follow the registered
Tool's permission and confirmation requirements; a Tool handler is not a substitute for the
higher-order Skill's planning or user interaction.

### Store keys and scoping

Store data is **scoped per store key, per user, and per tenant**. The local file store resolves
under the run's user (`userStorePath(key, currentRunUserId)`, `SYSTEM_USER_ID` bucket for
ownerless runs), and the Mongo-backed mirror forwards the run's verified tenant so a mirrored
record never lands in another tenant's scope. Two runs for different users (or tenants) that
use the same key see different data; two Skills in the same run scope that use the same key
share it. Never put anything in a store key you could not show every user who runs the Skill
under their own scope.

Within one run scope sharing is exact-key, so a **shared domain collection must agree on one
canonical key**. The convention is a collection prefix with a record id: `collection/<id>`. The
canonical keys in the shipped catalogue:

| Key | Producer | Consumers |
|-----|----------|-----------|
| `listings/default` | career Job Discovery (and Fit Ranking's merge-back) | Fit Ranking, Market Positioning, Application Execution, the reference-data endpoint |
| `profiles/<profileId>` | career Profile Intake | Fit Ranking, career-rank, career-outcome, Job Discovery, Profile Intake reloads |
| `characters/<scriptId>` | scriptwriting Scene Beat & Dialogue Copilot (`save: true`) | Pacing evaluator and other scriptwriting Skills for the same script |

Legacy per-skill keys (`listPath`, bare `profilePath`, `profilePath/<id>`) are migrated
read-through in the runtime: reading a canonical key whose store is empty copies the
first legacy key that has data to the canonical key before returning it, on both the
file store and the Mongo-backed documents (record ids and `_rev`s preserved). The
legacy source is then retired — its local files removed and its Mongo document
deleted — once the canonical copy is confirmed written, so a later canonical delete
stays deleted instead of being resurrected by the next read-through migration. Saves
always write the canonical key. New Skills must not read or write the legacy keys —
they exist only so pre-existing deployments do not lose data on upgrade.

### Store-write event nouns

A run's writes announce `assistant.<noun>.<operation>` events. The noun for a store
key is resolved in `COLLECTION_NOUNS` (`src/adk/events.ts`) with a two-step lookup:
an **exact key** entry first (`listings/default` → `job-listing`), then a **bare
collection name** entry matched against the key's first path segment (`profiles` →
`profile`, so `profiles/<profileId>` writes announce `career.profile.*`). Both shapes
exist side by side on purpose: use the exact-key form when one canonical key needs a
noun its prefix would get wrong, and the bare form when every key under a collection
prefix should share one noun. An unmapped key falls back to a slug of the key itself.

## Options

| Option              | Type                                          | Description                                                    |
|---------------------|-----------------------------------------------|----------------------------------------------------------------|
| `id`, `name`, `description` | `string`                             | Identity, used for routing and model selection                 |
| `persistenceEnvVar` | `string`                                      | Env var (e.g. `SALES_HOME`) the runtime uses for storage       |
| `emitEvent`         | `string \| string[]`                          | Event id (or ids) announced on completion; does **not** add a trigger — declare your own event trigger to respond to it (a self-subscription would re-run the Skill) |
| `endpointEnvVar`    | `string`                                      | Env var holding the external API endpoint URL                  |
| `configSchema`      | `SchemaRecord`                                | Documents the operator-supplied configuration; credential sources are declared inline on each property (`vaultSecretId`, `envVar`, `configKey`, `label`, `sensitive`) |
| `confirmBeforeSend` | `boolean`                                     | Requires user confirmation before the skill runs               |
| `domainKnowledge`   | `string`                                      | Domain guidance handed to the model                            |
| `triggers`          | `SkillTrigger[]`                              | User, schedule, or event triggers (`data` is not a native kind — express a collection change as an event trigger) |
| `timeoutMs`         | `number`                                      | Execution budget                                                |

## Error handling

Handlers do not throw and there is no `ToolExecutionError`. Return a failure envelope:

```ts
return { success: false, status: 'error', error: `Failed to send email: ${err.message}` };
```

Rules that keep output parseable:

- **Return a plain object.** The generated wrapper calls `ctx.emit.success(result)` for you. Do not
  `return ctx.emit.failure(...)`: the handler prints one JSON line and the wrapper prints a second,
  and `JSON.parse` of the skill output then fails.
- **Use method or named-function form** for the handler (`async function handler(input, ctx) { ... }`).
  An arrow like `async (input, ctx) => { ... }` is normalised into invalid JavaScript by the factory.
- **Use `ctx.emit.notConnected(...)` for unconfigured external actions.** It is the intended path for
  a skill whose endpoint env var is unset; it returns the `not-connected` status shape.
- **Delegation failures are envelopes, not throws.** `ctx.delegate` / `ctx.tools.call` returns
  `{ success: false, error, status: 'not-connected', ... }` for an unresolvable tool, a depth
  overrun, a refused nested gate, or a credential pause — always check `result.success`. The
  only case that raises is an environment with no delegation bridge at all (for example an
  isolated acceptance-test sandbox), where the runtime throws because no result path exists.

## Timeouts and budgets

Bound external work with `Promise.race`, and always clear the timer:

```ts
let budgetTimer: any = null;
try {
  const timeout = new Promise((resolve) => {
    budgetTimer = setTimeout(() => resolve(null), SKILL_BUDGET_MS);
  });
  result = await Promise.race([ctx.delegate('some-skill', input), timeout]);
} catch (err) {
  result = null;
} finally {
  if (budgetTimer) clearTimeout(budgetTimer);
}
```

A pending timer keeps the sandbox node process alive, so a leaked timer makes the run take the full
budget even after the handler has returned — which shows up as a timeout under test and blows past
the request deadline in production.

## Tool result presentation

A code Tool can control its user-facing result layout by returning `present` blocks. The contract lives in
[../../shared/src/types/common.ts](../../shared/src/types/common.ts) and is the only
thing a renderer needs to know:

```ts
export interface PresentationLink {
  label: string;
  url: string;
  detail?: string;
}

export interface PresentationAction {
  type: 'delete';
  label: string;
  target: string;
  collection: string;
  key: string;
  itemId: string;
}

export interface PresentationBlock {
  id: string;
  title?: string;
  body: string;                    // pre-formatted plain text, rendered verbatim
  kind?: 'text' | 'markdown' | string;
  links?: PresentationLink[];      // outbound links rendered under the body
  actions?: PresentationAction[];  // declarative UI actions, e.g. delete a stored item
}
```

- `body` is plain text with the layout you want the user to see; never put raw JSON in it.
- `data` stays available for programmatic consumers and for skills that delegate to you. When
  `present` is present the UI renders `present` and does not dump `data` as JSON.
- `present` is optional. A skill that emits only `data` still renders, via a generic key/value view
  driven by its declared `outputSchema`. Emitting `present` is how you avoid that fallback.
- Declare `present`, `links`, and `actions` in your `outputSchema` when you emit them, so validation
  catches drift.

## Best practices

### 1. Single responsibility

Each Tool should do one bounded thing well. Instead of one broad Tool:

- ✅ `create-opportunity`
- ✅ `update-contact`
- ✅ `lookup-account`
- ❌ `crm-everything`

### 2. Clear input/output contracts

Schemas are the contract. Keep field names stable and describe every field:

```ts
createSchemaRecord({
  to: SchemaProps.text({ description: 'Recipient email' }),
  subject: SchemaProps.text({ description: 'Email subject' }),
  body: SchemaProps.text({ description: 'Email body (HTML)' }),
  cc: SchemaProps.textArray({ description: 'Optional CC recipients' }),
});
```

### 3. Runtime configuration, never hardcoded or read from Skill environment variables

  Credential sources are declared inline on each `configSchema` property. A property
  that declares `vaultSecretId`, `envVar`, or `configKey` is resolved by the runtime
  and is requested from the operator when missing; the rest are plain config values.

  ```ts
  configSchema: {
    type: 'object',
    properties: {
      apiKey: { type: 'string', sensitive: true, vaultSecretId: 'tool:provider:apiKey', label: 'Provider API key' },
      baseUrl: { type: 'string', configKey: 'provider.baseUrl', label: 'Provider endpoint' },
    },
    required: ['apiKey', 'baseUrl'],
  };
  ```

  In a Skill handler, read the configured values through the runtime context.
  `ctx.getCredential('apiKey')` returns the resolved credential, while
  `ctx.config['baseUrl']` returns the resolved config value.

  ```ts
  const apiKey = ctx.getCredential('apiKey');
  const baseUrl = ctx.config['baseUrl'];
  ```

  Required `configSchema` fields that declare a credential source are requested
  from the user when they are not already configured. Mark secrets as
  `sensitive: true` so the runtime presents them as secret input. Do not read
  provider settings or credentials from `process.env`, `os.environ`, or
  `os.getenv`; environment variables are for deployment settings controlled by
  the operator, not values that a mission can request or change.
  Legacy `envVar` mappings remain only for deployment-managed integrations while
  they are migrated to runtime configuration.

### 4. Stateless handlers

Handlers are invoked per execution. Anything that must survive between runs belongs in `ctx.store`:

```ts
// ❌ WRONG: closure-held state
const history = [];
handler: async function handler(input, ctx) { history.push(input); }

// ✅ RIGHT: persisted state
const history = ctx.store.load('history', []);
ctx.store.save('history', history);
```

### 5. Retry with backoff, then report

```ts
let lastError = '';
for (let attempt = 1; attempt <= 3; attempt++) {
  try {
    return await ctx.delegate('some-skill', input);
  } catch (err) {
    lastError = String(err);
    await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
  }
}
return { success: false, status: 'error', error: lastError };
```

### 6. Log through the result, not stdout

`console.log` inside a handler corrupts the captured stdout the executor parses. Return data or
build a presentation block instead:

```ts
// ❌ Wrong
console.log(`[send-email] sent to ${input.to}`);

// ✅ Right
return {
  success: true,
  status: 'ok',
  data: { to: input.to },
  present: [ctx.render.text('report', 'Email Sent', [`To: ${input.to}`])],
};
```

## Testing

A code Tool created through the declarative code factory runs the generated script in the
sandbox. Assert on `manifest.sourceCode`, not just on the Tool descriptor: the factory rewrites
the handler (type stripping, `ctx` wiring), so the emitted text is what counts.

### Unit test: assert on the emitted source

```ts
import { sendEmail } from './send-email';

describe('send-email generated source', () => {
  const source = sendEmail.manifest.sourceCode as string;
  if (typeof source !== 'string') {
    throw new Error('send-email.manifest.sourceCode is missing; the guards below would be vacuous');
  }

  it('contains no raw filesystem access', () => {
    expect(source).not.toMatch(/\brequire\(['"]fs['"]\)/);
    expect(source).not.toMatch(/\bfs\.(readFileSync|writeFileSync|existsSync)/);
  });

  it('does not log to stdout outside the emit path', () => {
    // stdout is what the executor parses; stray output makes the result unparseable.
    const logLines = source.split('\n').filter((line) => /console\.log\(/.test(line));
    expect(logLines).toEqual([]);
  });

  it('declares the persistence env var on the generated wrapper', () => {
    expect(source).toContain('EMAIL_HOME');
  });
});
```

### End-to-end test: run the code Tool through the executor

For behaviour, drive the skill through `ToolExecutor` the way production does. `CodeExecutor`
spawns a real `node` child, so an in-process `global.fetch` mock does not intercept its requests.
For generated plugin acceptance tests, use the isolated contract runner and its HTTP fixtures
described above. For manually-authored skills executed through the normal production path, use a
test-only `NODE_OPTIONS=--require <preload>` interceptor or a controlled test service; do not use
live external services in unit tests.

```ts
import { ToolExecutor } from '../../services/ToolExecutor';
import { sendEmail } from './send-email';

const executor = new ToolExecutor();

async function runTool(input: Record<string, unknown>) {
  // execute() resolves a ToolExecution whose `output` is already the parsed
  // object the Tool emitted on stdout.
  const execution = await executor.execute(sendEmail, input);
  if (execution.status !== 'completed') {
    throw new Error(execution.error ?? `Tool exited ${execution.status}`);
  }
  return execution.output ?? {};
}

describe('send-email', () => {
  it('reports a failure envelope for an invalid address', async () => {
    const out = await runTool({ to: 'invalid-email', subject: 'Test', body: 'Test' });
    expect(out.success).toBe(false);
    expect(out.error).toContain('Invalid email address');
  }, 30000);

  it('emits exactly one JSON line on the success path', async () => {
    const out = await runTool({ to: 'test@example.com', subject: 'Test', body: 'Test' });
    expect(out.success).toBe(true);
    expect(out.data.messageId).toBe('msg-123');
  }, 30000);
});
```

Give any test that spawns the sandbox an explicit `timeout` — a leaked `setTimeout` in a handler
holds the child process open and makes a fast skill look like a hanging one.

### Output contract test

Validate results against the declared schema so contract drift fails loudly, matching what the
executor does at runtime:

```ts
import { validateAgainstOutputSchema } from '../../utils/schemaValidator';

it('result matches its declared outputSchema', async () => {
  const out = await runTool({ to: 'test@example.com', subject: 'Test', body: 'Test' });
  expect(validateAgainstOutputSchema(out, sendEmail.outputSchema)).toEqual([]);
}, 30000);
```

## Deploying

1. **Create the skill file** under `services/tool-executor/src/assistants/<assistant-id>/skills/`
2. **Register it** in that assistant's `index.ts` skill array
3. **Build**: `npm run build` in `services/tool-executor`
4. **Test**: `npm test`
5. **Run**: `npm start`

Skills are discovered from the registry when the assistant starts.

---

See [ADK_DEVELOPER_GUIDE.md](./ADK_DEVELOPER_GUIDE.md) for workflows and assistant definitions, and
[README.md](./README.md) for integration examples.

---

## Tool Host API

The second half of this file is the runtime contract for executed tools — the
prelude globals, limits, and credential conventions a tool meets when the sandbox
runs it. Read it after the authoring half above; the glossary disambiguates the
names the two halves share.

## Glossary: the two layers of the same names

The merge above puts two layers in one file. They reuse names for different things, and
reading one layer's rules into the other is the classic mistake; this is the disambiguation
the two former guides could not make:

| Name | Sandbox prelude (Host API) | Runtime context (`ctx`) |
|---|---|---|
| `getCredential` | `__getCredential(key)` returns `''` for a missing key (`CodeExecutor` builds it as `__skill_credentials[key] \|\| ''`). | `ctx.getCredential(key)` returns `undefined` for a missing key (`stage7-runtime.js`). Treat `''` and `undefined` alike as "not connected". |
| `delegate` | `__execute_tool(toolId, input)` — the raw nested-execution bridge. | `ctx.delegate` / `ctx.tools.call` — the same nested callback, wrapped by the runtime; raises only when no bridge exists. |
| Secret flag | `x-stage7-secret: true` (or `sensitive` + `format: 'password'`) routes the property to Vault at dispatch. | `isSecret: true` is a deprecated validator alias only; it never routes a value. |
| Store scope | `__skill_config` / `__skill_credentials` are per-process globals built once per run. | `ctx.store` reads/writes through `userStorePath` (per user) and mirrors under the run's verified tenant. |

### The execution contract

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

#### The two binding types behind the same contract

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

### Host functions for sandboxed code tools

A sandboxed code tool's process is created with a **prelude** of host globals before its
own source runs. These are the only stage7 capabilities a tool can reach from inside the
sandbox; everything else in the process is unreachable (no filesystem outside the
sandbox dir, no network except through `fetch` to explicitly configured endpoints, and —
in acceptance-test isolation — no network at all).

#### Calling other tools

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

#### Reading input, config, and credentials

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

#### The runtime context object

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

#### Result contract for code tools

A code tool communicates by printing **exactly one JSON object** to stdout. The
execution output is that object, parsed. Exit code 0 with no output becomes
`{ success: true, output: 'Execution completed with no output' }`; a non-zero exit
fails the execution with stderr as the error. Output is capped at 10 MB, the default
timeout at 30 s (5 minutes max), and either limit kills the process.

Result-emit helpers (`ctx.emit.*`) exist because consumers — including dispatch's own
failure detection — read the shape. A payload carrying `error` is a failed result
unless it also carries `success: false` (a nested callee's failure being relayed by a
tool that itself exited 0).

### Credential and config schema conventions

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

### Host functions for native executor tools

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

### What a tool may NOT do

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

### File map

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
