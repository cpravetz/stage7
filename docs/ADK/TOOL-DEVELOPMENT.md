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
  [Tool Host API](./TOOL-HOST-API.md).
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

For the composition model (workflows, lanes, stages, assistant definitions) see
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

See the [User Guide](../USER_GUIDE.md) for mission learning, recurring schedule, entity-memory,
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

Store data is **scoped per store key, globally per deployment**. The runtime hardcodes
`tenantId: 'stage7'` for the Mongo-backed mirror, and neither the file store nor the
skill-store API carries a user, assistant, or skill dimension. Two Skills that use the
same key share data; two Skills that use different keys do not, even when the two keys
mean the same thing. There is no per-user isolation — plan keys accordingly, and never
put anything in a store you could not show every user of the deployment.

Because sharing is exact-key, a **shared domain collection must agree on one canonical
key**. The convention is a collection prefix with a record id: `collection/<id>`. The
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
- **Wrap `ctx.delegate` in try/catch** when the callee may be unresolvable. It throws synchronously
  in that case, while the `Promise.race` argument list is being evaluated.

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
  const baseUrl = ctx.getCredential('baseUrl');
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
