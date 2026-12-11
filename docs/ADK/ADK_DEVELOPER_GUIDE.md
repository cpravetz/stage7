# Assistant Development Kit (ADK) — Developer's Guide

This guide details the technical contracts, file structures, TypeScript interfaces, runtime context APIs, and execution signatures required to build Assistants, Skills, and Tools using the Assistant Development Kit (ADK). It implements the architecture defined in **ADK_OVERVIEW.md**, which is the source of truth; where the two disagree, the Overview wins.

---

## 1. Directory Structure & Layout Protocol

Every Assistant is defined completely inside its own folder under `src/assistants/<assistant-id>/` (Overview §2.1, the Folder Rule). No code, prompt, configuration, or environment variable specific to an Assistant exists outside this directory, and **no Assistant-specific environment variables are declared at the system or container level**. Individual Skills *may* declare their own persistence env var (`persistenceEnvVar`, for example `SPORTS_GROUP_A_HOME` or `HR_HOME`) — it is resolved inside the Skill's own sandbox scope and defaults to `ASSISTANT_HOME`. What an Assistant manifest may **not** declare is approval or knowledge-delivery configuration: the reserved keys `confirmBeforeSend`, `requiresConfirmation`, `approvalPolicy`, `deliveryMode`, and `knowledgeDelivery` are rejected by manifest validation (`manifest.ts`), because gating and delivery are runtime-applied, never author-configured.

```text
src/assistants/<assistant-id>/
├── assistant.json             # Assistant identity and static domain knowledge refs
├── index.ts                   # Exported Assistant entry point, skills array, workflow registry
├── knowledge/                 # Static domain knowledge (.md, .txt, .json)
│   ├── best-practices.md
│   └── domain-rules.md
├── skills/                    # Higher-order Skills (isSkill: true)
│   └── manage-ticket.ts
├── tools/                     # Assistant-specific lower-order Tools / sub-skills (isSkill: false)
│   ├── ticket-understanding.ts
│   └── response-drafting.ts
└── prompts/                   # System prompt fragments and templates
    └── system-prompt.md
```

A **template blueprint** ships at `services/tool-executor/src/assistants/template/` with one file for each of the above slots (`assistant.json`, `index.ts`, `knowledge/`, `skills/example-skill.ts`, `tools/example-tool.ts`, `prompts/system-prompt.md`). Copy it to `services/tool-executor/src/assistants/<your-assistant-id>/` and replace the placeholder values. Then wire the new id in three places:

1. `src/adk/catalog.ts` — add the id to `ASSISTANT_IDS` (the `template` folder is deliberately kept out of this list; it is scaffolding, not a live Assistant).
2. `src/adk/bootstrap.ts` — add `import * as <id> from '../assistants/<id>'` and a `REGISTRY` entry mapping the id to its module and `<id>Workflow`.
3. The Assistant's `index.ts` must export `<id>Skills` (and, if it keeps them separate, `<id>LowerOrderTools`); `bootstrap.ts`'s `skillsFor` reads those names, and a missing `<id>Skills` export throws at build time.

The folder is an **immutable blueprint** that changes only at deployment time. Everything that changes at runtime (user configuration, persisted records, learned insights, dynamic trigger records) lives in stage7 persistence, never in this folder.

### 1.1 `assistant.json` Manifest

The manifest defines static metadata and the static domain knowledge files for the blueprint.

```json
{
  "id": "support",
  "name": "Customer Support Assistant",
  "description": "Handles ticket intake, sentiment analysis, knowledge retrieval, response drafting, and resolution operations.",
  "version": "1.0.0",
  "domainKnowledgeFiles": [
    "knowledge/best-practices.md",
    "knowledge/domain-rules.md"
  ]
}
```

**Domain knowledge delivery is not configurable per Assistant.** On deployment, stage7 seeds every file in `domainKnowledgeFiles` into the instance's **Vector Knowledge Store**, which also holds the Assistant's dynamic learnings. RAG retrieval queries that single unified store (Overview §4.1).

**Approval policy is not declared in the manifest.** Approval gating is applied by the runtime (see §7) and cannot be disabled per Assistant. The manifest may carry additional *domain* policies where an Assistant needs them (for example `enforceGroupIsolation` or `hipaaComplianceEnforced`) under an optional `policies` object.

---

## 2. Defining Skills and Tools

Skills and Tools are declared using the `createDeclarativeCodeSkill` factory function. The `isSkill` property determines whether the runtime mounts a UX panel on the Overview page or treats the handler as an internal lower-order step.

### 2.1 Skill vs. Tool Declaration Rules

* **Higher-Order Skill (`isSkill: true`):** Canonical entry point mounted on the Overview page with a dedicated UX panel, Action Button, configuration settings, and structured presentation template. Orchestrates overall workflow execution.
* **Sub-Skill / Lower-Order Tool (`isSkill: false`):** Internal, modular execution step called inside higher-order Skills. Mounts no independent UI and returns a raw data payload to the orchestrator. A lower-order step may be a deterministic Tool (data manipulation, external API adapter, state write) or an LLM-driven sub-skill.
* **Tool scope:** Assistant-specific tools live in the Assistant's `tools/` folder and are used only by that Assistant. Generalized, multi-assistant tools (File I/O, Slack, Jira, and so on) belong to the global stage7 Portfolio and are not copied into Assistant folders.

### 2.2 Approval Gating

Every Skill that acts on an external system on the user's behalf sets `confirmBeforeSend: true`, and that flag *is* the approval gate (see `src/adk/gates.ts`). Authors choose the flag; there is no separate tier vocabulary and no way to opt out of the gate for a Skill that needs it.

| `confirmBeforeSend` | Meaning | Gate |
| --- | --- | --- |
| `false` (or unset) | Reads state, produces assessments, or produces a work product the user reviews and delivers themselves. | Not gated. |
| `true` | Acts on an external system on the user's behalf. | Gated on **every** run, regardless of trigger kind. |

Consequences for authors:

* Set `confirmBeforeSend: true` on every Skill whose handler delivers externally (the scaffold leaves it unset). `npm run adk:validate` reports a Skill that declares a mutating external action without the gate so it is fixed at the definition site.
* The gate applies regardless of trigger. A gated Skill fired by a schedule or an event is gated exactly like one fired from the Action Button.
* Lower-order tools carry no gate of their own. A tool that performs external actions is reachable only through a gated higher-order Skill. `npm run adk:validate` rejects a gated tool that is registered as a standalone entry point.

The authoring surface is the `createDeclarativeCodeSkill` factory (`src/adk/code-skill-factory.ts`). Its options are:

#### Canonical presets: one construction path per shape

Three Skill shapes cover most authoring, and each has a canonical preset in
`src/adk/presets.ts`. A preset fixes the defaults the hand-written equivalent uses today and
changes no validation rule — `npm run adk:validate` sees the same Tool either way. Picking
`readOnlyAnalyzer` is a reviewed claim: it stamps `confirmBeforeSend: false` on the record.

| Preset | Declares | Use for |
| --- | --- | --- |
| `readOnlyAnalyzer(options)` | `confirmBeforeSend: false` (explicit, so the record shows the decision) | A Skill that reads an external system and changes nothing |
| `gatedMutator(options)` | `confirmBeforeSend: true` | A Skill that acts on an external system on the user's behalf — always gated |
| `scheduledWorker(options, { schedule })` | a `schedule` trigger (`cron`, `cadence`, `defaultInput`), no user trigger | A Skill fired by the scheduler |
| `eventWorker(options, { eventId, on?, eventSource? })` | an `event` trigger subscribed to `eventId` | A Skill fired when an upstream Skill announces the event |

The worker presets derive their triggers; you never pass a `triggers` array through them.
Anything outside these shapes uses `createDeclarativeCodeSkill` directly, unchanged.

```typescript
import { gatedMutator } from '../../adk/presets';

export const sendInvoice = gatedMutator({
  id: 'billing-send-invoice',
  name: 'Send Invoice',
  // ...the same DeclarativeSkillOptions as createDeclarativeCodeSkill
});
```

```typescript
export interface DeclarativeSkillOptions {
  id: string;
  name: string;
  description: string;
  confirmBeforeSend?: boolean;             // true = approval gate on every run (see table above)
  schemaVersion?: number;                  // record shape; defaults to 1
  isSkill: boolean;                        // true = Overview panel; false = lower-order step
  domainKnowledge?: string;
  inputSchema: SchemaRecord;
  configSchema?: SchemaRecord;
  outputSchema: SchemaRecord;
  triggers?: SkillTrigger[];
  emitEvent?: string | string[];           // business event id(s) announced on success
  persistenceEnvVar?: string;              // defaults to 'ASSISTANT_HOME'
  endpointConfigKey?: string;              // config field holding an external endpoint URL
  manifest?: Record<string, unknown>;      // actionLabel, lowerOrderTools, etc.
  handler: (input: any, ctx: ExecutionContext) => Promise<SkillExecutionResult>;
}
```

### 2.3 Skill Manifest Properties

The `manifest` object on a Skill carries static metadata and UX hints. The following properties are recognized:

| Property | Type | Description |
| --- | --- | --- |
| `actionLabel` | `string` | **Recommended for all Skills with `isSkill: true`.** The text displayed on the Action Button in the Overview panel. Should be a concise verb phrase describing what the Skill *does* (e.g., "Search & Rank", "Generate upskill plan", "Start mock interview"). |
| `lowerOrderTools` | `string[]` | Array of tool IDs that this Skill orchestrates. Used for dependency resolution and audit trails. |
| `emitEvent` | `string` | Event name emitted when the Skill completes successfully. Enables event-driven chaining between Skills. |
| `configSchema` | `JSONSchemaObject` | (Duplicate of top-level) Configuration schema for the Skill. |

If `actionLabel` is omitted, the factory resolves the button text to the Skill's own `name` rather than a
generic "Run" (see `resolveActionLabel` in `code-skill-factory.ts`), and `npm run adk:validate` emits an
`overview-action` warning. Declare it explicitly so the button stays short enough to read.

**Example:**

```typescript
manifest: {
  actionLabel: 'Search & Rank',
  lowerOrderTools: ['career-job-discovery', 'career-rank'],
  emitEvent: 'career.search.completed'
}
```

---

## 3. Schemas, Configs, and Secret Flagging

Input and configuration schemas use standard JSON Schema definitions extended with ADK property metadata.

### 3.1 Input Schema with Collection References

Inputs can reference persisted MongoDB collections to auto-populate selection controls on the Overview UX panel from the current instance state.

```typescript
inputSchema: {
  type: 'object',
  properties: {
    ticketId: SchemaProps.reference('tickets', {
      description: 'Ticket identifier' // renders as a picker populated from the 'tickets' collection
    }),
    issue: SchemaProps.text({ description: 'Issue description' }),
  },
  required: ['ticketId'],
}
```

A collection reference is a string property carrying `format: 'reference'` and `'x-referenceSource': '<collection>'` (produced by `SchemaProps.reference` / `SchemaProps.referenceArray`, see `code-skill-factory.ts`). The Overview panel populates the control from that collection and leaves it empty while the source is unconnected, so a value is chosen rather than hand-typed.

### 3.2 Config Schema and Secret Storage Flagging

Configuration keys defined in `configSchema` are managed on the Assistant's Settings page and stored in MongoDB. Any property marked `sensitive: true` is routed to the **stage7 Secrets Service** instead. Common keys (for example a shared `SLACK_API_KEY`) are stored centrally and shared across Skills and Assistants.

```typescript
configSchema: {
  type: 'object',
  properties: {
    apiEndpoint: SchemaProps.text({ description: 'External API base URL' }),
    apiKey: SchemaProps.password({
      description: 'Secret API Access Token',
      sensitive: true, // Directs storage to the stage7 Secrets Service
      required: true,
    }),
  },
}
```

`SchemaProps.password` sets `sensitive: true` and `format: 'password'` for you; set `sensitive: true` directly on any other property that must be stored as a secret.

At runtime, configuration is **merged on read**: `configSchema` defaults are merged with persisted Mongo and Secrets values before the handler sees them (Overview §5.1).

---

## 4. Execution Context (`ctx`) API Reference

The `ctx` object passed to every skill and tool handler provides safe access to state, configuration, render utilities, and secrets without exposing raw environment dependencies.

### 4.1 Core context

The runtime builds `ctx` in `src/adk/shared/stage7-runtime.js` — **that file is the implementation**, and the object it returns is the one a handler receives. `src/adk/context.ts` is the typed description of the same surface for readers and for tests that run a handler in-process; it is not what the executor calls. If the two ever disagree, the runtime is right and the description is the bug.

The settled surface is:

```typescript
export interface ExecutionContext {
  /** The resolved input for this run. */
  input: any;
  /** Merged configuration: configSchema defaults + persisted values (non-secret). */
  config: Record<string, any>;
  /** Decrypted secrets from the stage7 Secrets Service, keyed by logical key. */
  credentials: Record<string, string>;
  /** Resolves one declared credential, or undefined when it is not configured. */
  getCredential(logicalKey: string): string | undefined;
  store: {
    /** Synchronous read, hydrated through the collection's adapters (§5). */
    load<T = any>(collectionName: string, defaultValue?: T[]): T[];
    /** Remote-first read (Mongo copy first, local file as fallback). */
    loadAsync<T = any>(collectionName: string, defaultValue?: T[]): Promise<T[]>;
    /** Persists records; reconciles by id and stamps them (§4.3). */
    save<T = any>(collectionName: string, data: T[]): void;
    /** Creates one record; fails when its id is already present. */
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
    /** Structured presentation block for the Overview panel. */
    text(id: string, title: string, lines: string[]): RenderBlock;
    markdown(id: string, title: string, body: string): RenderBlock;
    list(id: string, title: string, items: string[]): RenderBlock;
  };
  /** Invokes a lower-order tool THROUGH the harness (retry, self-correction, schema stamping). */
  delegate<T = any>(toolId: string, input: any): Promise<SkillExecutionResult<T>>;
  /**
   * Verified tenancy for this run (OD-35 D9): the tenant and user the executor
   * threaded in from the authenticated request — the gateway stamps them from
   * the token, never from the wire. A Skill that needs to know who it is
   * running for reads this instead of hardcoding an id or guessing from
   * configuration. Either field is `null` on a host that runs without tenancy
   * (local dev) or for an ownerless system run.
   */
  tenant: {
    tenantId: string | null;
    userId: string | null;
  };
  emit: {
    success(result: SkillExecutionResult): SkillExecutionResult;
    failure(error: unknown): void;
    notConnected(reason: string, details?: Record<string, unknown>): SkillExecutionResult;
  };
}
```

`ctx.store.load` and `ctx.store.save` are **synchronous**, and `load` returns records (not a Promise) because that is how handlers use it. `loadAsync` is the remote-first read for a handler that can await.

There is no filesystem path accessor; all persistence goes through the stage7 persistence layer.

#### The tenancy port: `ctx.tenant`

`ctx.tenant` is the identity the executor threaded into the run: `tenantId` and `userId`,
verified by the gateway from the bearer token and stamped onto service-to-service headers —
never taken from the request body or query string. A Skill that writes tenant-scoped data
(for example a board slug keyed to the tenant) reads it instead of hardcoding an id:

```typescript
const tenant = ctx.tenant?.tenantId;
if (!tenant) return { success: false, error: 'No tenant on this run; a token is required.' };
```

Both fields are `null` when the host runs without tenancy (local development) or when the run
has no user marker (a system run). Tenancy is the ADK's job, not the Skill's: nothing in a
blueprint folder declares a tenant, and the helper Skills cannot opt out of scoping.

#### What a tenant can see: the shared catalog

Scoping hides other tenants; it does not hide the platform. Records stamped with the shared
`system` tenant — the `SYSTEM_TENANT_ID` constant and its visibility rule `tenantVisible()`, both in
`shared/src/constants/tenancy.ts` — are deployment-shared and resolve for every tenant-scoped
caller. In practice this means:

- **Assistants** — `AssistantLoader.getScoped`/`listScoped` return the seeded catalog (stamped
  `system`, or carrying no tenant) plus the caller's own tenant's assistants. An assistant owned by
  another tenant answers `404`, never a scoped-down copy. Within the visible set, an owner-scoped
  caller (a verified user) sees only assistants it created or that no one owns.
- **Authored knowledge** — knowledge written by services and seeding is stamped `system`;
  `KnowledgeService.search` and the per-assistant reads query the caller's tenant **plus** the
  `system` tenant, so platform-authored knowledge joins the tenant's own entries in every retrieval.
  Entries belonging to another tenant are never queried.
- **Missions** — the temporal routes filter mission lists to the caller's tenant, and an
  owner-scoped caller further matches only records it created plus the tenant's unattributed records
  (missions persisted without an owner, e.g. platform dispatches). A mission outside the scope
  answers `404` (verified via the artifacts-backed scope check before any read is served).
- **Interruption writes** — when the orchestrator persists a mission that paused for a user answer,
  the full-replace write restamps `createdBy` from the launch metadata, so owner attribution and the
  visibility that depends on it survive the pause.

#### Pausing for a user answer: `ctx.emit.awaitInput`

A run that needs a decision or a value from the user does not block the sandbox — it **ends
as a resumable checkpoint**:

```typescript
return ctx.emit.awaitInput('Which board should I search?', { inputField: 'boardSlug' });
```

The executor persists a checkpoint from the emitted `awaiting-input` envelope (status
`awaiting-input`, with `question` and `inputField` naming where the answer lands on resume)
and pauses the run. The queue is visible at `GET /api/tool-executor/checkpoints`, and
`POST /api/tool-executor/checkpoints/:executionId/answer` resolves one and resumes the work
with the answer in the named field. `chat.ask` remains a refusal — it cannot block a sandbox
process — so `awaitInput` is the only supported way to involve the user mid-mission.

### 4.2 LLM, knowledge, chat, and tool ports

The Overview commits Skills to LLM execution, RAG retrieval, chat interaction, and orchestration of lower-order steps. These are the handler-level APIs for them, so a handler never has to open its own socket to reach a stage7 service:

```typescript
export interface ExecutionContext {
  // ...core context above...

  /** Routed through the stage7 LLM interface (Brain). Validation failures feed the self-correction protocol (§9). */
  llm: {
    generateStructured<T = any>(prompt: string, outputSchema: SchemaRecord): Promise<T>;
  };

  /** Queries the unified Vector Knowledge Store (static domain knowledge + dynamic learnings). */
  knowledge: {
    query(text: string, opts?: { topK?: number }): Promise<Array<{ text: string; source: string }>>;
  };

  /** Dual-channel interaction (Overview §2.3): speak in the Assistant Chat Window. */
  chat: {
    ask(question: string): Promise<string>;
    notify(message: string): Promise<void>;
  };

  /** Invokes a lower-order tool or sub-skill THROUGH the harness (retry, self-correction, schema stamping). */
  tools: {
    call<T = any>(toolId: string, input: any): Promise<SkillExecutionResult<T>>;
  };

  /** The dispatch chain this run belongs to (§8.5). */
  loop: { origin: string; depth: number; maxDepth: number };
}
```

**`ctx.delegate` and `ctx.tools.call` are the same function.** `delegate` is the name §4.1 shipped first; `tools.call` is the name that groups it with the other ports. Both exist because removing either would break call sites written against it, and they are deliberately one implementation — two delegation paths that could diverge is exactly the bug worth avoiding.

Skills call lower-order steps with `ctx.tools.call(...)` or `ctx.delegate(...)`, **not** by invoking another definition's `.handler` directly, because a direct call would skip the harness protocols in §9.

#### Degradation, and the one port that cannot work

Each port is wired in `stage7-runtime.js` against the service that owns it: `llm` calls Brain's `/api/brain/complete`, `knowledge` calls the worker-pool knowledge search, `chat.notify` writes to the chat-notification store, and `tools.call` goes through the executor's delegation bridge. Endpoints resolve from the run options, then the Skill's configuration (`brainEndpoint`, `workerEndpoint`, `toolExecutorEndpoint`), then the container defaults.

- **`knowledge.query` returns `[]` when the store is unreachable.** Retrieval is enrichment, not a precondition; an empty result is a truthful answer and lets the handler continue.
- **`chat.notify` swallows a delivery failure.** A notification is advisory and must never fail the work it was reporting on.
- **`llm.generateStructured` throws on a non-conforming reply** rather than returning a half-typed object, so §9's self-correction sees a real validation failure.
- **`chat.ask` cannot work, and refuses with an explanation.** A clarifying question needs a human answer before the run can continue, and a sandboxed execution has no turn to receive one on — the executor answers synchronously. Rather than hang the run on a reply that never arrives, `ask` throws with user-safe wording telling the author to return `{ success: false, error }` naming the missing input. Input validation belongs in the return value, not in a mid-run question.

### 4.3 Store concurrency

A run is not the only writer. User, scheduled, and event-triggered runs of the same Skill can overlap, and `ctx.store.save(key, array)` used to overwrite the whole collection — so two runs that started from the same snapshot ended with one of them silently erased. The rules now are:

- **`save(key, array)` reconciles, it does not replace.** The array is a projection of the records the caller owns: a record it names is upserted by id, a record it does not name is left alone. Nothing is pruned. This is what makes the ~60 existing `save(key, [...])` call sites safe without rewriting them.
- **Deletion is explicit.** `remove(key, id)` or `delete(key)` says "these records are gone". `save` never implies it.
- **`save(key, object)` writes a document verbatim.** Handlers also store single documents under a key; that shape is not a collection, so it is neither reconciled nor stamped.
- **Optimistic concurrency is available.** Every write stamps `_rev`. `update(key, doc)` and a `save` of a record carrying a `_rev` fail with `StoreConflictError` when the stored record changed underneath the caller and its content actually differs — rather than overwriting the concurrent change. The handler reloads and decides; §9 escalates a conflict the handler does not resolve.
- **Prefer `put` / `update` / `remove` for per-record work.** They are the per-document operations, and they conflict-check rather than merge.

`save` remains synchronous, so a conflict it cannot observe synchronously is left to the host: the server reconciles by id and reports a 409 for a stale `_rev`.

---

## 5. Schema Versioning & On-Read Hydration Adapters

To update data structures without database migration scripts, declare a `schemaVersion` and provide a hydration adapter for each persisted collection (Overview §5).

1. Skill manifests state an integer `schemaVersion`.
2. On write, the ADK stamps `_schemaVersion` and `_updatedAt`.
3. On read, if `doc._schemaVersion < currentVersion`, the adapter transforms or defaults fields lazily in memory before the handler sees the record.
4. Adapters are **chained**, so a v1 document passes through every step up to the current version.

Steps 2 and 3 are enforced by the runtime store (`stage7-runtime.js`), not by the handler: `ctx.store.load` hydrates, and every collection write stamps. A Skill that never calls an adapter still gets correctly stamped documents.

### 5.1 Hydration Pattern Example

```typescript
export function hydrateTicket(rawDoc: any): TicketRecord {
  let doc = { ...rawDoc };
  let version = doc._schemaVersion || 1;

  if (version < 2) {
    // v1 (flat text) -> v2 (structured status + priority)
    doc = { ...doc, status: doc.status || 'open', priority: doc.priority || 'medium' };
    version = 2;
  }
  // if (version < 3) { ... } // add further steps here; never edit earlier ones

  return { ...doc, _schemaVersion: version } as TicketRecord;
}
```

### 5.2 Registering an adapter

An adapter reaches the runtime through the Assistant's own folder, and nowhere else. The folder is an immutable blueprint, so registration is an export, not a mutation of shared state:

```typescript
// src/assistants/support/index.ts
import type { HydrationAdapters } from '../../adk/hydration';

export const supportHydration: HydrationAdapters = {
  tickets: [
    { toVersion: 2, upgrade: (doc) => ({ ...doc, status: doc.status || 'open', priority: doc.priority || 'medium' }) },
  ],
};
```

1. **Export `<id>Hydration` from the Assistant's `index.ts`**, keyed by collection name. Each entry is `{ toVersion, upgrade }`; `upgrade` must be pure.
2. **`bootstrap.ts` gathers every `<id>Hydration` export** into one `HydrationRegistry` (`src/adk/hydration.ts`) when the catalog is built. An Assistant with no adapters exports nothing — that is correct, not an error.
3. **The executor hands the chains to the sandbox runtime** through `CodeExecutionOptions.runtime.hydration`, narrowed to the collections the running Skill declares in `manifest.collections`. A Skill that declares none receives every chain (hydration of a collection it never reads is a no-op; the alternative is a Skill whose reads silently skip the upgrade because its author forgot a field).

Rules that keep this checkable:

- **One chain per collection.** Two Assistants declaring an adapter at the same `toVersion` for the same collection is an error at catalog build, not a silent winner — the chain is chained by version, so a duplicate version is ambiguous.
- **Registration is idempotent per build.** Building the catalog twice in one process re-registers the same adapters as a no-op, so tests and `adk:validate` can each build their own.
- **Adapters travel as source.** They are serialized into the sandbox with `Function.prototype.toString` and re-materialized there, so the adapter the host describes is the one the write path runs. A bound or native function has no reconstructable source and is dropped — `npm test` asserts host/sandbox parity so that gap cannot ship silently.

---

## 6. Full Code Implementation Examples

### 6.1 Lower-Order Sub-Skill (`tools/ticket-understanding.ts`)

An internal step (`isSkill: false`). It mounts no UI and returns a raw payload to its orchestrator.

```typescript
// @ts-nocheck
import { createDeclarativeCodeSkill, SchemaProps } from '../code-skill-factory';

export const SUPPORT_SENTIMENT_ANALYSIS = createDeclarativeCodeSkill({
  id: 'support-sentiment-analysis',
  name: 'Analyze Ticket Sentiment',
  description: 'Analyze sentiment of customer communications.',
  schemaVersion: 1,
  isSkill: false, // Lower-order step: no Overview UX panel
  inputSchema: {
    type: 'object',
    properties: {
      text: SchemaProps.text({ description: 'Text to analyze' }),
    },
    required: ['text'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      data: { type: 'object' },
    },
    required: ['success'],
  },
  triggers: [],
  handler: async function handler(input, ctx) {
    // ctx.llm routes through Brain; output is validated against the schema, failures enter self-correction (§9)
    const result = await ctx.llm.generateStructured(
      `Classify the sentiment of this customer message:\n${input.text}`,
      {
        type: 'object',
        properties: {
          sentiment: { type: 'string', enum: ['positive', 'neutral', 'negative'] },
          confidence: { type: 'number' },
        },
        required: ['sentiment', 'confidence'],
      }
    );
    return { success: true, data: result };
  },
});
```

### 6.2 Higher-Order Skill (`skills/manage-ticket.ts`)

The canonical entry point (`isSkill: true`). It produces a draft for the user to review and send, so it records the draft but does not mark the ticket resolved or deliver anything externally.

```typescript
// @ts-nocheck
import { createDeclarativeCodeSkill, SchemaProps } from '../code-skill-factory';

export const SUPPORT_RESOLVE_TICKET = createDeclarativeCodeSkill({
  id: 'support-resolve-ticket',
  name: 'Resolve Support Ticket',
  description: 'Analyze an incoming customer issue and draft a resolution for review.',
  schemaVersion: 2,
  isSkill: true, // Mounts a UX panel on the Overview page
  inputSchema: {
    type: 'object',
    properties: {
      ticketId: SchemaProps.reference('tickets', { description: 'Ticket identifier' }),
      issue: SchemaProps.text({ description: 'Issue details provided by customer' }),
    },
    required: ['ticketId', 'issue'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      success: { type: 'boolean' },
      data: { type: 'object' },
    },
    required: ['success'],
  },
  triggers: [
    {
      kind: 'user',
      phrase_examples: [
        'Resolve this support ticket',
        'Process ticket',
        'Analyze issue and draft response',
      ],
    },
  ],
  handler: async function handler(input, ctx) {
    const { ticketId, issue } = input;

    // 1. Run the lower-order step through the harness (ctx.tools.call)
    const sentimentRes = await ctx.tools.call('support-sentiment-analysis', { text: issue });
    const sentiment = sentimentRes.data?.sentiment || 'neutral';

    // 2. Draft the resolution using static domain knowledge + learnings (ctx.knowledge / ctx.llm)
    const guidance = await ctx.knowledge.query(`resolution guidance: ${issue}`, { topK: 3 });
    const { draft } = await ctx.llm.generateStructured(
      `Draft a customer response. Sentiment: ${sentiment}.\nIssue: ${issue}\nGuidance:\n${guidance.map(g => g.text).join('\n')}`,
      { type: 'object', properties: { draft: { type: 'string' } }, required: ['draft'] }
    );

    // 3. Upsert the ticket record (update in place; never duplicate)
    const tickets = ctx.store.load('tickets', []);
    const existing = tickets.find(t => t.ticketId === ticketId);
    const record = {
      ...(existing || { ticketId }),
      issue,
      sentiment,
      draftResolution: draft,
      status: 'draft_ready', // The user, not this Skill, decides when it is sent or resolved
    };
    ctx.store.save('tickets', existing ? tickets.map(t => (t.ticketId === ticketId ? record : t)) : [...tickets, record]);

    // 4. Deterministic presentation for the Overview panel (no LLM-synthesized chat text)
    return {
      success: true,
      data: record,
      present: [
        ctx.render.text('report', `Ticket Resolution Draft (${ticketId})`, [
          `Issue: ${issue}`,
          `Customer Sentiment: ${sentiment.toUpperCase()}`,
          '',
          '━━━ PROPOSED RESOLUTION ━━━',
          draft,
        ]),
      ],
    };
  },
});
```

### 6.3 Assistant Entry Point (`index.ts`)

Registers the Assistant's canonical Skills, its lower-order Tools, and its declared scope. There are deliberately **no stages and no lanes** (`src/adk/workflow-common.ts`): `flow` is a human-readable summary of the territory the Assistant covers, not an execution order, and nothing validates or enforces it as one.

```typescript
import { Tool } from '../../types';
import { SUPPORT_RESOLVE_TICKET } from './skills/manage-ticket';
import { SUPPORT_SENTIMENT_ANALYSIS } from './tools/ticket-understanding';
import { createWorkflow } from '../../adk/workflow-common';

// Canonical higher-order skills (isSkill: true) -> mount a UX panel on Overview
export const supportCanonicalSkills: Tool[] = [
  SUPPORT_RESOLVE_TICKET,
];

// Lower-order steps (isSkill: false) -> internal only
export const supportLowerOrderTools: Tool[] = [
  SUPPORT_SENTIMENT_ANALYSIS,
];

export const supportSkills = [...supportCanonicalSkills, ...supportLowerOrderTools];

export const supportWorkflow = createWorkflow({
  assistant: 'Support',
  productObject: 'ticket / customer',
  flow: 'intake → resolution',
  skills: supportSkills,
});
```

`bootstrap.ts` reads `<id>Skills` (and, when present, `<id>LowerOrderTools`) from this module, so those export names are the contract — see §1 and the task list in §11.

---

## 7. Approval Gating

Approval behavior is applied by the runtime (§2.2); there is nothing to configure per Skill or per Assistant.

### 7.1 Authoring a Skill that acts on external systems

Write the handler. The runtime applies the `confirmBeforeSend` gate automatically.

```typescript
export const SEND_EXTERNAL_NOTIFICATION = createDeclarativeCodeSkill({
  id: 'send-external-notification',
  name: 'Send Customer Notification',
  description: 'Sends an official outbound email notification to a customer.',
  schemaVersion: 1,
  isSkill: true,
  // ...
  handler: async function handler(input, ctx) {
    // Reached ONLY after the user explicitly approves on the confirmation card
    const sent = await notifyExternalApi(input);
    return { success: sent, data: { status: 'delivered' } };
  },
});
```

### 7.2 Runtime behavior

When a gated Skill is triggered, from any trigger kind, the harness:

1. serializes the pending execution state (the resolved input and merged config),
2. records a **Pending Approval** (§7.3) and a `draft` entry on the Skill's workspace,
3. renders an approval card on the Skill's Overview panel,
4. sends a notification to the Assistant Chat Window,
5. does **not** execute the handler until the user approves.

Skills that hand their output to the user never reach an external system from the handler; the user performs final delivery. Advisory Skills run autonomously.

### 7.3 Pending approvals

A gate answers one question — "does a human agree?" — but a scheduled or event-triggered gate raises three more: who sees the request, how long it stays valid, and what happens if the world changed before anyone answered. A `draft` line on a workspace history answers none of them, and an event-triggered run has no workspace at all. So a gated run also writes a **pending approval**:

```typescript
interface PendingApproval {
  executionId: string;              // also the idempotency key
  toolId: string; toolName: string; assistantId: string;
  workspaceId?: string;
  triggerKind: 'user' | 'schedule' | 'event';
  triggerKey?: string;              // the schedule or event that produced the run
  input: Record<string, unknown>;   // exactly what the handler would run with
  config: Record<string, unknown>;  // merged config the run resolved
  inputHash: string;                // sha256 over the normalized input
  configHash: string;               // sha256 over the merged config
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'stale';
  createdAt: string; expiresAt: string;
  resolvedAt?: string; resolvedBy?: string; reason?: string;
}
```

The four semantics, and why each is what it is:

- **Queueing.** One record per pending run, persisted through the same artifacts-backed store as trigger records and workspaces (`pending-approvals` collection, local mirror). It is listable, so a queue of thirty scheduled approvals is a list rather than thirty silent rows in thirty histories.
- **Idempotency key = `executionId`.** That is the key the executor already uses for its own execution records, and the approve path resumes with it, so a double-click returns the existing execution instead of sending twice. A re-fired trigger mints a new execution and therefore a new request — except when a gate is already pending for that trigger, which the scheduler suppresses (§7.4).
- **Expiry.** A day for a scheduled run, an hour for an event-triggered one, overridable per run with `context.approvalTtlMs`. A cron re-fires on its own, so an unanswered card is a missed window; an event is a single occurrence, and approving it a week later acts on a world that has moved on. The `TriggerScheduler` sweeps expired records on each tick — it is the only clock that runs without anyone watching — and leaves them in place as an audit trail of "nobody answered".
- **Stale input.** `configHash` is taken when the card is created and recomputed on approval. If the merged configuration changed in between, the approval is **refused** and the record flips to `stale`: the user approved a specific action against a specific configuration, not "whatever this Skill is configured to do now". The input itself is not re-hashed against a caller's payload because it is not accepted from the caller — the stored input is the only input.

### 7.4 Answering an approval

```bash
# The queue
GET  /api/tool-executor/approvals?status=pending

# Approve and run, using the input the runtime recorded
POST /api/tool-executor/approvals/:executionId/approve   { "actor": "jane" }
# Reject
POST /api/tool-executor/approvals/:executionId/reject    { "actor": "jane", "note": "wrong customer" }
```

Approval **resumes the run the user was shown**, from the stored input plus `confirmation: true`. It does not accept a replacement input. Re-submitting a whole collection with `confirmation: true` was the only way to answer a gate before this existed, and it is exactly the lost-update hazard §4.3 describes — a stale copy of a collection overwriting a newer one.

A refused approval is a `409` with the record, not a silent no-op:

| Response | Meaning |
| --- | --- |
| `200` | Approved and executed (or rejected). |
| `409` | Already resolved, expired, stale, or refused a config change. Carries the record. |
| `404` | No such pending approval. |
| `410` | The Skill is no longer registered. |

`GET /api/tool-executor/approvals/:executionId/drift` returns the current fingerprint, so a client can show "this changed" before the user clicks rather than surfacing it as a `409` afterwards.

### 7.5 Scheduled and event-triggered gates

Gating is unchanged by trigger kind: the scheduler never sends `confirmation`, and a cron schedule is not a standing authorisation. What the scheduler adds is the queue discipline:

- **A pending approval suppresses that trigger's re-fire.** Firing again would stack a second card for an action nobody has approved yet. The occurrence is recorded as `skipped` with the blocking `executionId`, because silence would read as "it ran".
- **An expiry is swept, not retried.** The next occurrence creates a fresh request.
- **Approving one occurrence does not approve the next.** Each run is gated on its own.
- **An event-triggered run with no workspace still queues.** That was the case with nowhere to land before.

---

## 8. Triggers & Event Contracts

Skills can be invoked in three ways. The three kinds map directly to the Overview (§3.2).

```typescript
triggers: [
  // User-triggered: Overview Action Button or Chat phrase
  {
    kind: 'user',
    phrase_examples: ['Resolve ticket', 'Analyze issue']
  },
  // Schedule-triggered: recurring clock interval
  {
    kind: 'schedule',
    cron: '0 9 * * 1', // Every Monday at 9:00 AM
    defaultInput: { analysisType: 'weekly_summary' }
  },
  // Event-triggered: fired when another Skill announces a matching event id
  {
    kind: 'event',
    eventId: 'support.ticket.classified',
    mapEventToInput: (eventPayload) => ({
      ticketId: eventPayload.data.ticketId,
      issue: eventPayload.data.issue
    })
  }
]
```

A `schedule` trigger should carry `cron`. `cadence` is accepted as shorthand, but only where it has
exactly one interpretation: `hourly`, intervals like `Every 15 minutes`, and the bare named periods
`daily`, `weekly`, and `monthly`, which the parser resolves to fixed defaults (09:00 for daily and
weekly, Mondays and the 1st respectively; the 1st at 09:00 for monthly). A qualified cadence
(`during configured windows`, `After job discovery completes`) is conditional, so `TriggerScheduler`
reports those as issues naming the cron to write instead of inferring a frequency. That matters:
inferring "every 5 minutes" onto a run the author meant to hold back fires a Skill nobody asked to
run. Most `cadence` declarations in the shipped catalogue are cron or an accepted shorthand;
qualified cadences are reported this way. `npm run adk:validate` raises `unschedulable-cadence` at
authoring time, and a test asserts the validator and the scheduler reject the same declarations, so
a rule cannot drift from the runtime.

### 8.1 Dynamic triggers

Triggers declared in code are part of the immutable blueprint. At runtime an Assistant can adapt a user-triggered Skill into a scheduled or event-triggered one on the user's instruction (for example, "run this competitor search every Monday at 9 AM"). When it does:

- The Assistant **never modifies the folder blueprint**.
- The stage7 runtime writes a **Dynamic Trigger Record** to instance persistence
  (`TriggerRecordStore`, Mongo-backed with a local mirror).
- The `TriggerScheduler` evaluates persisted trigger records at runtime, alongside the
  triggers declared in code, and rebuilds its plan from the tool registry on every tick.
- Gating is unchanged: the scheduler never sends `confirmation`, so a dynamically
  scheduled Skill that carries a confirmation gate is still gated on every run.

### 8.2 Writing a Skill that can be subscribed to

Every run announces an event, so a Skill is subscribable without extra work: it emits
`<assistantId>.<your-skillId>.completed`. Two rules make that useful:

- **Declare `emitEvent` when the change is meaningful.** A derived completion event only says "this run
  finished". If another Skill or an operator should respond to *this specific* change — a contract booked, an
  invoice paid — declare an id for it. `npm run adk:validate` warns when a Skill that alters data declares
  none.
- **Subscribe with `eventId`, not prose.** The runtime matches event ids exactly. An event trigger
  carrying only `on:` text will never fire, and validation says so with the id it should name.

```ts
// Emitter: announces a business event, not just "finished".
createDeclarativeCodeSkill({
  id: 'vendor-contract-management',
  name: 'Vendor & Contract Management',
  description: 'Manages vendor contracts and payments for events.',
  emitEvent: 'vendor.contract.updated',
  // ...
});

// Subscriber: names the event it acts on.
triggers: [{
  kind: 'event',
  eventId: 'vendor.contract.updated',
  mapEventToInput: (p) => ({ contractId: p.data.contractId })
}]
```

### 8.3 Failures, aborts, and external producers

A run announces its outcome, not just its completion:

| Outcome | Id |
|---|---|
| Completed with a declared change | every declared `emitEvent` the run produced |
| Completed with no declaration, or nothing changed | `<assistantId>.<skillId>.completed` |
| Attempted and broke | `<assistantId>.<skillId>.failed` |
| Never attempted | `<assistantId>.<skillId>.aborted` |

### 8.3.1 A run announces every outcome it produced

`emitEvent` takes one id or a list, and a run announces **one event per outcome**, not one per run:

```ts
createDeclarativeCodeSkill({
  id: 'hotel-housekeeping-manager',
  // Every outcome this Skill is capable of producing.
  emitEvent: [
    'hotel.housekeeping.task_created',
    'hotel.housekeeping.task_updated',
    'hotel.housekeeping.task_assigned',
    'hotel.housekeeping.work_dispatched',
  ],
  handler: async (input, ctx) => {
    const action = resolveOperation(input);
    // ...perform one of the four...
    return {
      success: true,
      // Narrow to what actually happened. Omit the field and every declared id is
      // announced; return `[]` and the run only reports that it completed.
      emittedEvents: [`hotel.housekeeping.task_${past(action)}`],
    };
  },
});
```

A Skill that changes two things and announces one is asserting the other did not happen, which is
why the single-id shape was wrong rather than merely limiting. All events from one run share an
`executionId`, so a consumer can see they came from one execution, and a subscriber of two of them is
run once per execution rather than twice.

A reported id the Skill does not declare is dropped, with a warning. That keeps the event graph
statically checkable — `unresolvable-event-id` can still prove every subscription has a producer —
instead of letting a typo in a handler become a real event nothing can reach. For the same reason,
two Skills must not declare the same id: a delegation and the orchestrator around it would announce
the same change twice.

### 8.3.2 Dry runs announce nothing that did not happen

A Skill that can stage instead of act reports a dry run by `input.dryRun === true` or by its own
`status: 'dry-run'`. The runtime then announces **only** the derived `.completed` event, never the
declared business ids — `finance.report.published` says a board report was published, and a staged
report is not a published one. Fourteen Skills have a dry-run path and a declared event, and all
fourteen are covered by this one rule rather than fourteen patches.

Both signals are checked because neither suffices: `reporting-data-ops` defaults `dryRun` to true but
leaves it undefined on the input, so it announces its own `status: 'dry-run'`.

Note that a code Skill's execution output is an envelope, `{ output: "<handler JSON>", exitCode }`,
so both this check and `emittedEvents` read the handler's own result rather than the envelope. Reading
the envelope finds nothing, which is how both silently stopped working on real Skills while passing
against hand-built fixtures.

`aborted` covers the paths that stop before the Skill runs: `ConfirmationRequiredError`, missing
credentials, and a failed config schema. `failed` covers a run that went ahead and did not succeed —
including the case where `dispatch` returns `{ error }` rather than throwing, which is why the emit is
gated on `output.error === undefined` and not on the reported status.

Outcome ids are derived from the Skill's identity and **never** from its `emitEvent`. A declared id
names a business outcome, and publishing it for a run that broke would claim the outcome happened.

**Never subscribe to your own event.** A subscription is also a dispatch edge, and the runtime resolves
subscribers by id; naming your own event makes each run trigger another run of the same Skill. For a
gated Skill that performs the action twice. The factory used to append such a self-subscription
so the edge would appear in the Overview, and it is gone for this reason. `adk:validate` reports it as
`self-subscribing-event-trigger` at error severity.

**Do not both delegate and subscribe.** If an orchestrator lists a Skill in `lowerOrderTools` and calls
it with `ctx.delegate`, do not also subscribe that Skill to the orchestrator's event. Both paths arrive
on the same run, so a gated Skill reached twice allocates resources or sends the message twice.
`adk:validate` reports the overlap.

**External producers.** When an event originates outside stage7 — a door scanner, an odds feed, an EHR
webhook — declare a contract rather than a Skill subscription:

```ts
triggers: [{
  kind: 'event',
  on: 'Room status change requiring housekeeping turnover',
  externalEvent: true,
  eventId: 'hotel.external.stock_level.changed',
}]
```

`externalEvent: true` asserts that something outside this codebase publishes that exact id. Without it
`adk:validate` reports the id as `unresolvable-event-id`, which is the right default: most ids that
match nothing are typos, not integrations. Naming the contract turns an edge that could never fire into
one that is documented, matchable, and checked.

### 8.4 What validation now enforces

Six rules cover the event graph, all checked by `npm run adk:validate`:

| Rule | Severity | Catches |
|---|---|---|
| `emit-event-declared` | warning | A gated Skill that changes something and announces only "finished" |
| `matchable-event-trigger` | warning | An event trigger carrying prose instead of an id |
| `unresolvable-event-id` | warning | A subscription to an id no Skill publishes and no external contract declares |
| `self-subscribing-event-trigger` | **error** | A Skill subscribed to the event it announces |
| `declared-emit-event-unreachable` | warning | `emitEvent` in source that never reaches the manifest |
| `redundant-delegation-subscription` | warning | A Skill both delegated to and subscribed to the same producer |

The last two exist because source-text matching was not enough. `emit-event-declared` now reads the
**built Skill** rather than the file: the old source lookup was keyed on filename == skill id, so a
Skill in a differently-named file read as declaring nothing, and a factory can accept `emitEvent`
without forwarding it into the manifest, leaving a declaration that announces nothing.

`altersData` is likewise derived by the runtime from what the Skill does. It previously also treated "has an
external `system`" as mutating, which flagged six read-only analyzers — content analytics, learner
insight, market research, audience insights, product metrics, songwriter trend analysis — as Skills that
change data. Declaring a business event for a reader would have invented six.

### 8.5 Event loops in the runtime

A Skill subscribed to an event its own run announces re-fires itself, and a chain of two Skills can ping-pong. Two guards exist, and neither is sufficient alone:

- **The in-process re-entrancy guard** (`ToolEventDispatcher`) refuses to re-enter a dispatch chain that is still on the stack. That catches a direct cycle, and it cannot see a re-fire that arrives on a *later tick* — which is precisely what a durable event stream or a scheduler re-fire produces.
- **The cross-tick origin/depth marker.** Every event carries `origin` (the execution that started the chain) and `depth` (dispatches from it). The sandbox writes its marker to a sidecar (`__stage7Loop`), the executor reads it back and stamps it on the events the run announces, and the dispatcher passes `depth + 1` to the Skill it triggers. The scheduler and the dispatcher refuse to continue a chain past `MAX_EVENT_LOOP_DEPTH` (3), logging the origin so the cycle is diagnosable rather than a mystery spam.

```typescript
// A run learns the chain it is in without reading it from input:
const { origin, depth, maxDepth } = ctx.loop;   // e.g. { origin: 'exec_e3f', depth: 1, maxDepth: 3 }
```

The marker is transport, not input: the executor strips `__stage7Loop` before the handler sees `input`, so an internal dispatch detail never appears in a handler's payload or a Skill's output.

**Never subscribe to your own event**, and **do not both delegate and subscribe** (§8.3.2). Those are authoring rules that keep the graph acyclic; the runtime guards are the backstop for the cycles nobody declared on purpose. A cycle that reaches the depth limit is stopped, not silently allowed to burn a queue.

---

## 9. Error Handling & Self-Healing

Failure handling is a **harness protocol** (Overview §6), applied before anything is shown to the user. Handlers do not implement their own retry loops.

1. **Deterministic Retry (harness).** Let transient failures (network errors, rate limits, 5xx) propagate; the harness retries with exponential backoff.
2. **LLM Self-Correction (harness).** For invalid or missing input and for malformed or schema-violating **LLM replies** inside a run (`ctx.llm.generateStructured` throws on a reply that violates its schema), return `{ success: false, error }` with a clear reason. The harness feeds the validation error to stage7 code repair and re-prompting.
3. **Chat Escalation (harness).** When retry and self-correction fail, execution pauses and the harness surfaces an actionable card in the Assistant Chat Window. It explains the state issue without exposing raw stack traces.

**A Skill's own `outputSchema` mismatch is not self-corrected.** When a completed code-tool run
returns output that violates its declared `outputSchema`, the executor logs the issues and
attaches them to the execution as `outputSchemaIssues` (`ToolDispatcher.validateAgainstOutputSchema`)
— it does not invoke healing or rewrite the output. Code-execution and provider failures are
healed (up to `MAX_HEALING_ATTEMPTS = 2`); a schema mismatch on a successful run is made
**observable**, not silently fixed, so a contract drift shows up in the execution record instead
of being papered over. Keep your output contract test strict (§10) to catch it in CI.

```typescript
handler: async function handler(input, ctx) {
  if (!input.ticketId) {
    // Routed to the self-correction layer
    return { success: false, error: 'Missing required field: ticketId' };
  }

  // Do not wrap transient failures in try/catch just to retry; the harness handles that.
  const result = await performAction(input);
  return { success: true, data: result };
}
```

If a handler wants to give the user context on an unrecoverable failure, it may return a `present` card, but the card must contain user-safe wording only: no stack traces, internal paths, or raw exception text.

---

## 10. Local Verification & Testing

Assistants can be validated locally, without a full stage7 deployment, from `services/tool-executor/`:

```bash
# Validate blueprint structure, manifest integrity, folder-rule compliance,
# docs/ADK link + identifier lint, assistant-list drift, and approval-gate rules.
# Runs in CI on every push/PR and fails the build on any error-level finding.
npm run adk:validate

# Type-check and build the tool-executor (tsc + copy runtime assets)
npm run build

# Run the Jest unit tests (skills/tools against a local mock context)
npm test

# Lint (eslint + syntax-check the shared runtime files)
npm run lint

# Lint every Markdown file in the repository
npm run lint:md
```

There is no separate `adk:test` script: `adk:validate` is the blueprint checker and `npm test` runs the Jest suite.

### The dry-run harness (no sandbox, no services)

To execute a Skill's real compiled source in-process — without bwrap, Mongo, or any running
service — use the harness in `src/adk/testing/`:

```typescript
import { runSkillInHarness, MockStore, ScriptedLlm, RecordingDelegate } from '../src/adk/testing';

const result = await runSkillInHarness(mySkill, {
  input: { ticketId: 'T-1' },
  assistantId: 'support',
  executionId: 'test-run-1',
  tenantId: 'tenant-1',          // becomes ctx.tenant.tenantId for the run
  store: new MockStore(),        // in-memory store with the same _rev conflict semantics
  llm: new ScriptedLlm([{ /* the structured replies the run should see */ }]),
  delegate: new RecordingDelegate(), // records every nested call without executing it
});

expect(result.success).toBe(true);
expect(result.output).toMatchObject({ /* the emitted result */ });
```

The context the handler sees is built by the same `createRuntimeContext` code the bwrap sandbox
runs — only the transports differ (scripted `llm`/`knowledge`/`chat`, recording `delegate`,
in-memory `store`), injected through the same options channel `CodeExecutor` uses. A Skill that
passes the harness and the sandbox can still disagree on the edges, so keep one parity test per
assistant driving the same Skill through `ToolExecutor` (the shipped suites already do; see
`catalog-runtime-parity.test.ts` for the pattern).

---

## 11. Task List — Creating a New Assistant from the Scaffold

This is the end-to-end checklist for standing up a new Assistant. It uses the shipped template blueprint at `services/tool-executor/src/assistants/template/` as the starting point; each step names the scaffold file it replaces.

### 11.1 Scaffold the folder

- [ ] **Copy the template.** `cp -r services/tool-executor/src/assistants/template services/tool-executor/src/assistants/<your-assistant-id>` (keep the `knowledge/`, `skills/`, `tools/`, `prompts/` subfolders and `assistant.json` / `index.ts`).
- [ ] **Rename every id** from `template-*` to `<your-assistant-id>-*` (skill id, tool id, exported symbols, `assistant` name in the workflow).

### 11.2 Fill the manifest and static knowledge

- [ ] **`assistant.json`** — set `id`, `name`, `description`, `version`, and list every static knowledge file under `domainKnowledgeFiles` (the template ships `knowledge/best-practices.md` and `knowledge/domain-rules.md`). On deployment these are seeded into the instance Vector Knowledge Store (§1.1, Overview §4.1). Do **not** add approval/policy knobs here beyond optional *domain* `policies`.
- [ ] **`knowledge/*.md`** — replace the placeholder best-practices / domain-rules content with real domain knowledge.
- [ ] **`prompts/system-prompt.md`** — replace the placeholder with the Assistant's system-prompt fragments.

### 11.3 Author lower-order Tools (`tools/`, `isSkill: false`)

- [ ] Replace `tools/example-tool.ts`. Each tool is a `createDeclarativeCodeSkill({ isSkill: false, ... })` that returns a raw payload to its orchestrator and mounts no UI (§2.1, §6.1).
- [ ] Give each tool an `inputSchema` / `outputSchema`. Lower-order tools carry no gate of their own (§2.2).

### 11.4 Author higher-order Skills (`skills/`, `isSkill: true`)

- [ ] Replace `skills/example-skill.ts`. Each Skill is a `createDeclarativeCodeSkill({ isSkill: true, ... })` that mounts an Overview panel (§2.1, §6.2).
- [ ] Set `confirmBeforeSend: true` when the handler acts on an external system — this is the approval gate (§2.2). Leave it unset for read-only or user-delivered Skills.
- [ ] Set `manifest.actionLabel` (short verb phrase for the Action Button) and `manifest.lowerOrderTools` (the tool ids this Skill orchestrates) (§2.3).
- [ ] Declare `emitEvent` when the run produces a meaningful business change; keep it a single id or a list, and never subscribe the Skill to its own event (§8.2–8.3).
- [ ] Call lower-order steps with `ctx.tools.call(toolId, input)` or `ctx.delegate(toolId, input)` (the same function), never by invoking another definition's `.handler` directly (§4.1–4.2).
- [ ] Use `ctx.render.text`, `ctx.render.markdown`, or `ctx.render.list` for deterministic panel output; keep any `present` card free of stack traces and internal paths (§9).
- [ ] If the Skill reads or writes a collection whose shape has changed, register its hydration adapter from `index.ts` as `<id>Hydration` (§5.2) and declare the collection in `manifest.collections`.

### 11.5 Wire the Assistant entry point (`index.ts`)

- [ ] Replace `index.ts` with the shape in §6.3: export `<id>CanonicalSkills`, `<id>LowerOrderTools`, `<id>Skills`, and `<id>Workflow = createWorkflow({ assistant, productObject, flow, skills })` (no workflow-stage or stage-annotation APIs — they do not exist). If the Assistant ships hydration adapters, also export `<id>Hydration` (§5.2).

### 11.6 Register the Assistant

- [ ] Add the id to `ASSISTANT_IDS` in `src/adk/catalog.ts` (leave `template` out).
- [ ] Add `import * as <id> from '../assistants/<id>'` and a `REGISTRY` entry in `src/adk/bootstrap.ts`.

### 11.7 Verify locally

- [ ] `npm run adk:validate` — blueprint structure, folder-rule compliance, and gate/event rules (§8.4, §10).
- [ ] `npm run build` — type-check and build.
- [ ] `npm test` — unit tests for the new Skills/Tools.
- [ ] `npm run lint`.

### 11.8 Deploy

- [ ] Deploy the folder; the folder is the immutable blueprint. All runtime state (configs, records, learnings, dynamic triggers, pending approvals) lives in stage7 persistence, never in the folder (§1, Overview §2.1).## 11.8 Deploy

- [ ] Deploy the folder; the folder is the immutable blueprint. All runtime state (configs, records, learnings, dynamic triggers, pending approvals) lives in stage7 persistence, never in the folder (§1, Overview §2.1).