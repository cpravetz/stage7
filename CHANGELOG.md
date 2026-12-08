# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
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