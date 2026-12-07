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

### Changed
- Rewrote `setup.ps1` to match `setup.sh` functionality (tiered starts, sleeps, 300s health-check polling, 60s warm restart)
- Updated documentation to clarify Temporal is optional/not wired (active runner is in-process artifacts-backed-direct)

### Fixed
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