# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

#### ADK capability improvements (feat/adk-advancement)

- **Authoring presets** (`adk/presets.ts`): `readOnlyAnalyzer`, `gatedMutator`, `scheduledWorker`,
  and `eventWorker` — thin wrappers over `createDeclarativeCodeSkill` that fix the defaults each
  canonical Skill shape uses. No validation changes; existing blueprints are untouched.
- **Assistant folder/list drift validation** (`adk/validate.ts`): `adk:validate` walks
  `src/assistants/` and errors on a folder missing from `ASSISTANT_IDS` or a listed id with no
  folder (`template/` excluded); the runtime catalog list stays the source of truth.
- **Dry-run test harness** (`adk/testing/`): `runSkillInHarness` executes a Skill's compiled
  source in-process against the real `stage7-runtime.js` with injected mock transports —
  `MockStore` (in-memory store with `_rev` conflict semantics), `ScriptedLlm`,
  `ScriptedKnowledge`, `ScriptedChat`, and a recording delegate — no bwrap, Mongo, or services
  required.
- **Capability budgets for runtime-compiled skills**: a budget (TTL, status
  `generated`/`reviewed`/`revoked`) is created with every `POST /api/v1/compile-skill` result;
  `POST /skill-compilation/promote-budget` moves generated → reviewed; dispatch consults the
  latest budget for the tool and refuses unreviewed (still `generated`), expired, or revoked ones,
  and refuses a tool whose declared endpoint is not a valid URL when the budget's allowlist has
  allowed hosts to bind.
- **Typed cross-assistant handoff contracts** (`adk/handoffs.ts`): `registerHandoffContract`
  declares which top-level payload keys cross an assistant boundary; event fan-out and nested
  delegation project payloads through the contract (opt-in — no contract, no projection) and
  log declared keys the sender did not carry.
- **Checkpointed clarification**: a run that needs a user answer ends with
  `ctx.emit.awaitInput(question, { inputField })` (`awaiting-input` status); the executor
  persists a resumable checkpoint; `GET /api/tool-executor/checkpoints` lists waiting
  checkpoints and `POST /api/tool-executor/checkpoints/:executionId/answer` resolves one and
  resumes the run with the answer in the named field. `ctx.chat.ask` remains an explicit
  refusal — `awaitInput` is the supported mid-mission user interaction.
- **Side-effect classification and idempotency receipts**: Tools declare
  `sideEffectClass: 'read' | 'idempotent-write' | 'external-side-effect'` (safe default:
  `external-side-effect`); a receipt showing the handler was reached blocks re-attempts of an
  `external-side-effect` Skill on the same execution id, while read/idempotent-write Skills may
  be re-attempted freely.
- **executionId-correlated run tracing** (`services/RunTrace.ts`): executor, dispatcher, and
  event dispatcher record phase-tagged trace entries (`schedule`/`dispatch`/`execute`/`approval`)
  per executionId, in memory and under `RUN_TRACE_DIR` (default `/tmp/stage7-run-trace`),
  readable via `runTraceFor(executionId)`.
- **Verified tenant context on Skills** (`ctx.tenant`): every run's context carries
  `tenant: { tenantId, userId }` threaded from the gateway-verified token, never the wire;
  `career-job-discovery`'s hardcoded `'stage7'` tenant fallback was removed in favor of the
  run's verified tenant (a board entry with neither token nor tenant claims no board).

#### ADK documentation consolidation

- `docs/ADK/` reduced to five canonical guides — `README.md` (entry point, navigation, status
  banner), `ADK_OVERVIEW.md` (conceptual model), `ADK_DEVELOPER_GUIDE.md` (authoring, presets,
  `ctx` API incl. `ctx.tenant` and `awaitInput`, approvals, events, hydration, dry-run harness),
  `TOOL_DEVELOPMENT_AND_HOST_API.md` (authoring guide and former Tool Host API merged, with a
  glossary disambiguating the prelude vs `ctx` layers), and `USER_GUIDE.md` (UI workflows,
  approval queue + `403` re-send dual path, REST reference incl. the `/approvals` and
  `/checkpoints` endpoints) — plus per-assistant reference docs and `docs/ADK/archive/`.
- `ADK Walkthrough.md` archived under `docs/ADK/archive/` with a non-canonical banner; the
  superseded `docs/assistants_design_0922_v9.md` moved to `docs/archive/`; the platform-level
  `docs/USER_GUIDE.md` replaced by a redirect stub to the canonical ADK guide.
- Doc corrections against verified source: the false "No approval queue" claim replaced with
  the implemented queue + `403` re-send dual path; `outputSchema` mismatches documented as
  logged `outputSchemaIssues` (not self-corrected); `persistenceEnvVar` documented as a
  per-Skill option while manifests forbid approval/delivery keys; secret-flag canonical form
  (`x-stage7-secret` or `sensitive` + `format: 'password'`) with `isSecret` marked a deprecated
  validator alias; `__getCredential` (`''` on miss) vs `ctx.getCredential` (`undefined`) and the
  delegate envelope-vs-throw contradiction fixed; store scoping updated to per-user/per-tenant.
- **Docs lint in `adk:validate`**: every relative Markdown link in `docs/ADK/` must resolve, and
  forbidden legacy identifiers (`isSecret` as canonical guidance, `sourceCollection`,
  `annotateStages`, backticked `stages`, references to the archived design spec) fail the build
  outside `docs/ADK/archive/`. Covered by `doc-lint.test.ts`.

- Setup script tiered service startup with health-check polling and warm restart (setup.sh, setup.ps1)
- `DOCKER_BUILDKIT_MAX_PARALLEL=4` and `docker compose build --parallel` for faster builds
- Assistant ID listing from `services/worker-pool/assistants/` in setup scripts
- Correct assistant examples (cto, hr) in setup documentation
- `.env` generation of `SHARED_SECRET`, `ADMIN_SECRET`, `JWT_SECRET` in setup scripts
- CHANGELOG.md for tracking modifications from v0.8.0-alpha forward
- Multi-tenant isolation across artifacts, knowledge base, assistants, skill store, artifact blobs, and vault
- Shared tenancy guards in `@stage7/shared`: `requestTenantId`, `requestRoles`, `isAdminRequest`,
  `requireAuthenticatedContext`, `requireAdmin`, and `tenantFilter`
- Gateway stamping of `x-stage7-org-id` and `x-stage7-roles` from the verified token
- Vault tenant-designation model: a service token with a vault scope (`vault:read`/`vault:write`) may
  resolve credentials for a designated tenant; user tokens are confined to their own tenant
- Tests: `shared/__tests__/requireTenantContext.test.ts`, `services/artifacts/src/__tests__/tenancy-route-isolation.test.ts`,
  and tenant-isolation cases in the artifacts Mongo owner-scope suite and the worker-pool knowledge suite

### Changed
- Rewrote `setup.ps1` to match `setup.sh` functionality (tiered starts, sleeps, 300s health-check polling, 60s warm restart)
- Updated documentation to clarify Temporal is optional/not wired (active runner is in-process artifacts-backed-direct)
- Artifacts documents are now keyed on `(tenantId, userId, collection, id)`; reads, writes, and searches are
  filtered by the caller's tenant and user, and an id from another tenant resolves to nothing
- Artifacts missions, plans, phases, tasks, events, and approvals are scoped to the mission's tenant and creator;
  a mission outside the caller's scope answers `404`
- Knowledge base entries are tenant-scoped on every read, write, and search; cross-tenant "shared" knowledge and
  foreign-owned entries are no longer visible or overwritable
- Skill-store records, document ids, local mirrors, reference-data pickers, and event-run staging are scoped by
  tenant in addition to user
- Assistants are grouped by tenant; list/get/update/delete/execute act only on the caller's tenant's assistants,
  and tenant/owner are forced from the verified identity
- Local artifact blobs are written under `tenants/<tenant>/<owner>/…` and served only within the caller's prefix
- The README "Tenancy and organizations" section now documents the enforced boundary

### Fixed

#### Assistant catalog visibility and mission attribution (fix/assistant-tenant-visibility, PR #222)

- The seeded assistant catalog and deployment-authored knowledge are visible to every tenant:
  records stamped with the shared `system` tenant (`SYSTEM_TENANT_ID`) resolve for any
  tenant-scoped caller via `tenantVisible()` (`shared/src/constants/tenancy.ts`), while a
  record from another tenant stays hidden — an assistant outside the caller's scope answers
  `404` rather than leaking existence.
- Owner-scoped mission reads match the caller's own records plus the tenant's unattributed ones
  (missions persisted without an owner, e.g. platform dispatches); missions from another tenant
  remain invisible and answer `404`.
- Interruption persistence writes stamp `createdBy` from the launch metadata, so owner attribution
  survives the full-replace mission-state write that records a pause for a user answer.

- Fixed cross-tenant document access by id (reads, updates, deletes, and searches no longer leak across tenants)
- Fixed cross-tenant and cross-user mission access (any authenticated caller could previously read, mutate, delete,
  or attach artifacts to any mission by id, and list all pending approvals)
- Fixed cross-tenant knowledge leakage from "shared" entries and unowned knowledge writes/deletes
- Fixed assistant catalog/user APIs exposing every tenant's assistants
- Fixed vault tenant resolution trusting a bare query/body `tenantId` with no verified bearer
- Fixed unauthenticated vault `/discovery` enumeration and the open `/decrypt`/`/encrypt` oracle
- Corrected stale v7 Part C row and refreshed ADK docs for post-OD-28 trigger facts
- Fixed skill test persistence seeding and tenant scoping
- Fixed picker controls and visible automatic-run outcomes
- Fixed identity stamping on gateway workers proxy and vite dev routing
- Fixed reference data refresh after saves and identity-scope gap reporting
- Fixed template storage where pickers read and failed write reporting
- Fixed stale mirrors on read, listing reconciliation, template `_rev` preservation, store conflict surfacing
- Fixed event-generated data persistence in receiving skills
- Fixed event envelope staging and event-run outcome persistence
- Fixed career consumer reaction to consumed data changes
- Fixed ownerless mirror auth and Advisor upstream resume persistence
- Fixed reference picker empty hint possessive duplication
- Fixed reference picker fetch failure recovery without user action
- Removed vulnerable dependency versions

### Security
- Restricted vault `/encrypt` and `/decrypt` to vault-scoped service tokens, so the master-key boundary is no
  longer an unauthenticated encryption/decryption oracle
- Restricted deployment-wide administrative surfaces (brain logs, brain performance metrics, metric cleanup) to
  admin-role callers
- Removed the query/body tenant fallback from vault identity resolution, eliminating tenant spoofing by an
  unauthenticated caller

### Known Limitations
- Vault secrets are logically isolated (tenant-filtered in Mongo) but still encrypted under a single
  `MASTER_KEY`; cryptographic per-tenant isolation (per-tenant data keys) is not implemented.
- Internal service-to-service calls carry no identity headers and retain deployment-wide scope by design
  (scheduler, mission runner, event dispatcher).
- Cross-tenant store-level tests are gated behind `MONGO_INTEGRATION_TESTS=1` and skip when Mongo is unavailable.

## [0.8.0-alpha] - 2026-12-05

### Added
- Stage7 Self-Hosted Multi-Agent Platform and Assistant Development Kit (ADK)
- Unified API Gateway with service registry and health checks
- MCP Client Integration for external Model Context Protocol servers
- Shared Worker Pool with Redis-backed task queue and retry logic
- Brain/LLM Layer with structured output sampling (Zod), semantic Redis caching, token-aware context windows, cost-based model routing
- Mission Engine with durable execution backed by Artifacts (checkpoints, crash recovery, lease-guarded runner)
- Vault Integration with AES-256-GCM encrypted secret storage
- Tool Executor with sandboxed code execution (bubblewrap)
- Agent Runtime for agent execution
- Artifacts Service for mission/agent state persistence
- Authentication Service with RS256 asymmetric keys
- Frontend (React + Vite) with Mission Room, Artifacts page, Brain Metrics, Dashboard, Agent Network Graph

### Infrastructure
- MongoDB for document persistence
- Redis for caching, task queuing, sessions
- Temporal service (optional - not wired in active execution path)
- Docker Compose deployment with 12 services

### ADK Features
- Contract-Driven Composition (Assistant identity, product objects, skills, knowledge, context, approval, configuration, persistence)
- Typed Domain Modeling with validation before skill execution
- Object Continuity with context policy
- Blueprint Layout (immutable assistant folders)
- Execution Receipts with idempotency keys
- Reusable Builders (createTool, createWorkflow, createAssistant, createContextPolicy, createApprovalPolicy, createPersistencePolicy)

### Security
- Tool Sandboxing with bubblewrap (restricted namespaces)
- Generated-Tool Review before registration
- Container isolation for untrusted code
- Vault-backed credential resolution

## [0.2.0-alpha] - 2026-XX-XX

### Added
- Initial Stage7 architecture implementation
- Core microservices framework
- Basic assistant and skill system

## [0.1.0-alpha] - 2026-XX-XX

### Added
- Project initialization
- Base repository structure
- Initial documentation