# stage7 - Self-Hosted Multi-Agent Platform and Assistant Development Kit

> `main` is under active revision and is ahead of the tagged releases — check `main` rather than assuming a release is current.

## Overview

stage7 is a modern, self-hosted agent platform built on a clean microservices architecture. It provides durable mission execution, dynamic assistant loading, MCP tool integration, and an entity-centric user interface.

The system is composed of independent Node.js services that communicate via REST and WebSocket, with
Redis providing caching and task queuing. Missions run on an Artifacts-backed runner that journals
checkpoints and recovers them after a crash; a Temporal connection is optional and used only when one
is wired.

## Project status

This repository is an implementation and examples workspace, not a claim of a completed commercial
product. The bundled ADK assistants are **examples and reference implementations** for skill,
workflow, tool, trigger, and memory design. They are useful for cloning, running, exploring, and
adapting, but every catalog entry should not be assumed to have the same external integrations,
reliability guarantees, or production readiness.

The repository contains open product decisions and skills that are not yet shippable. See
[the trigger decision register](./docs/decision-required-skill-triggers.md) and
[the comprehensive audit](./docs/Comprehensive%20Audit%20Report%20-%20Design%20Doc%20v8.md).
Before relying on a particular assistant, verify its skills, connectors, credentials, and tests.

### Here for the Career Coach Assistant with job search services?

The Career Coach is one of the sample Assistants provided with stage7 and has job search/apply/prep skills. If that is what you are looking for, see the [Job Search Quickstart](./JOBSEARCH_QUICKSTART.md)

### Tenancy and organizations

Stage7 enforces tenant and per-user isolation at the service boundary. The gateway verifies the
JWT and stamps `x-stage7-tenant-id`, `x-stage7-user-id`, `x-stage7-org-id`, and `x-stage7-roles`
onto every proxied request; services never trust a body/query `tenantId` or `userId` as a fact.

- **Documents** (`/api/artifacts/documents`) are keyed by `(tenantId, userId, collection, id)` and
  every read, write, delete, and search is filtered by the caller's tenant and user.
- **Missions** (`/api/artifacts/missions/*`, `/api/temporal/missions/*`) are scoped to their tenant
  and creator; a mission outside the caller's scope answers `404`. Mission plans, phases, tasks,
  events, artifacts, and approvals inherit that scope.
- **Knowledge base** entries are tenant-scoped: "shared" knowledge is shared within a tenant, never
  across tenants, and an entry owned by another user cannot be overwritten or deleted.
- **Skill store** records and the local mirror roots are scoped per user (`users/<id>/…`) and per
  tenant; reference-data pickers read only the caller's scope.
- **Assistants** are grouped by tenant; a caller sees and mutates only its own tenant's assistants,
  and the seeded catalog is shared.
- **Artifact blobs** served from `/files` are scoped to the caller's `tenants/<tenant>/<owner>/…`
  prefix.
- **Vault secrets** are tenant-scoped and **never resolved from a bare query/body `tenantId`**: every
  vault route requires a verified bearer token. A user token acts only on its own tenant; a service
  token may target another tenant only when it carries a vault scope (`vault:read`/`vault:write`),
  which is the internal credential-resolver identity. `/discovery` and `/decrypt` require a verified
  identity — `/decrypt` and `/encrypt` are restricted to vault-scoped service tokens, so the
  master-key boundary is not an open oracle.
- **Administrative** surfaces (brain logs, performance metrics, cleanup) require an admin role.

Internal service-to-service calls carry no identity headers and retain the deployment-wide scope
(the scheduler, mission runner, and event dispatcher rely on this). Operators that need tenant
isolation across *all* data (including infrastructure-level secrets and the UI) should verify each
surface for their deployment; the bundled local sample remains a single-operator deployment.

## Architecture

```mermaid
flowchart LR
    Browser[React frontend] --> Gateway[Unified API gateway]
    Gateway --> Auth[Authentication]
    Gateway --> Runtime[Agent runtime]
    Gateway --> Brain[LLM routing]
    Gateway --> Tools[Tool executor]
    Runtime --> Worker[Worker pool]
    Worker --> Tools
    Worker --> Artifacts
    Tools --> MCP[MCP servers and external APIs]
    Brain --> LLM[Cloud or local LLM provider]
    Runtime --> Mongo[(MongoDB)]
    Worker --> Redis[(Redis)]
```

## Screenshots

### Mission Room
The Mission Room is the central hub for running and monitoring missions. It shows the agent network graph, task execution, live event feed, and artifact flow.

![Mission Room](./docs/Screenshot1%20Mission%20Room.png)

### Artifacts Page
The Artifacts page displays all generated artifacts from missions, allowing users to browse, search, and inspect mission outputs.

![Artifacts Page](./docs/Screenshot02%20Artifacts.png)

## 🚀 Quick Start

The easiest way to set up and launch Stage7 is using the interactive `setup.sh` script. It checks prerequisites, creates `.env`, builds the Docker images, and starts the full stack.

### Prerequisites

- Docker Engine or Docker Desktop
- Docker Compose V2
- An LLM API key, or a reachable Ollama/OpenWebUI-compatible endpoint

### Launch

```bash
git clone https://github.com/cpravetz/stage7.git
cd stage7
cp .env.example .env
# Set at least one LLM provider or local Ollama/OpenWebUI endpoint in .env.
./setup.sh
```

After cloning, `setup.sh` is the one-command build and launch path. It creates secrets, asks which
assistants to deploy, rebuilds the stack, and waits for health checks. It can also select assistants
directly:

```bash
./setup.sh --assistants=cto,hr
```

After startup, see [First Steps After Installation](#first-steps-after-installation).

For manual builds, environment variables, and day-to-day rebuild commands, see the [Docker Build & Deployment Guide](./DOCKER_BUILD_GUIDE.md).

### Using Ollama

Set `OLLAMA_API_BASE` and, if required, `OLLAMA_API_KEY` in `.env`. See [Using Self-Hosted LLMs](#using-self-hosted-llms) for the full provider set and configuration details.

## Haux review surface (OD-46, declarative external surfaces)

Stage7's `career` and `songwriter` assistants surface Haux's **review surface** — a governed
review surface for the agents' consequential sends. When one of these assistants halts on a
`confirmBeforeSend` gate, the halt appears in Haux as an action proposal without any manual step;
approving it in Haux is what resumes the stage7 execution (Haux is the single sanctioned execution
path for these gates — the approve call consumes the runtime's pending record, so the side effect
happens exactly once). The view also renders the assistants' completed runs, reversible after
execution from Haux itself.

In the stage7 frontend the view lives on a declarative **surface tab** (`entity/:id` → the
surface's configured title), mounted from the assistant's `surfaces` block in
`assistant.json` (OD-46 Part 1) — no assistant ids appear in frontend code, and adding the tab to
a third assistant is configuration only. The panel embeds chrome-less via
`?embed=1&engagement=…` with a pop-out link to the standalone view. Deep links are
**connection-rooted** (v0.12): the `eng-auto-ingress-{connectionId}` template resolves from the
deployment's connection binding at panel render. Surface addressability is deployment-time
config, never a build bake (research R8): the SPA reads the surfaces and connections maps from
the nginx-served `/config.json`, written by `frontend/docker-entrypoint.sh` from `HAUX_*` env
vars.

### Bringing up Haux

Haux is a separate repo (`cpravetz/haux`) that joins stage7's Docker network:

```bash
# 1. stage7 first — its compose creates the mcs_network.
cd stage7 && ./setup.sh          # or: docker compose up -d

# 2. Haux second — joins mcs_network as an external network.
git clone https://github.com/cpravetz/haux.git
cd haux && docker compose up -d
```

This brings up a single service named `aux` (container `aux-aux-1`; the Haux web client, API,
credential broker, Postgres, and the **poller** that feeds Haux from stage7's tool-executor all run
in it), publishing port 5173 — the only Haux surface a browser reaches. Set
`HAUX_REVIEW_BASE_URL=http://localhost:5173` in stage7's `.env` (browser-reachable
origin — the iframe is loaded by the user's browser, which cannot resolve container-internal
names) and rebuild/refresh the frontend container so the entrypoint bakes it into `/config.json`.

### Configuration

| Variable | Default | Consumed by |
| --- | --- | --- |
| `HAUX_REVIEW_BASE_URL` | `http://localhost:5173` | frontend — the iframe/pop-out origin, runtime-resolved via `/config.json` |
| `HAUX_REVIEW_PROBE_URL` | `http://aux:5173` | gateway — network-internal probe target for the "review" surface (`/api/gateway/surfaces/review/health`) |
| `HAUX_REVIEW_PROBE_TIMEOUT_MS` | `3000` | gateway — probe timeout for the review surface |
| `HAUX_CONNECTION_ID` | (empty) | frontend — connection binding resolving `{connectionId}` in the surface deep link |
| `HAUX_CONNECTION_SECRET` | (empty) | tool-executor — Bearer credential on Haux's hook-ingest route; the observer's credential when `HAUX_OBSERVER_CREDENTIAL` is unset |
| `HAUX_OPERATOR_TOKEN` | (empty) | HAUX deployment only — gates Haux's connection-lifecycle routes (register/rotate/revoke); stage7 never holds it |

Credential issuance follows Haux v0.12's documented operator path — see
[docs/HAUX_INTEGRATION.md](docs/HAUX_INTEGRATION.md) and the "Connect your app
to Haux" section of Haux's `USER_GUIDE.md`.

### Graceful degradation

Cross-origin iframe load failure is opaque to the browser (research R7), so the surface panel judges
reachability through the gateway's backend probe (`HAUX_REVIEW_PROBE_URL` on the shared network). With
Haux down, the tab renders "Review is unavailable — external surface offline" with a retry — never a
blank frame — and recovers when Haux comes back. Gates that halt while Haux is down keep queueing in
stage7's tool-executor as usual; the poller pushes them when Haux returns.

### Trust posture and attribution gap (read before exposing anything)

- **Network locality is the whole access control.** Haux has no auth by design; whoever can load
  `:5173` can decide **and execute**. Keep 5173/8788/Postgres un-published (Haux's compose already
  does), and deploy this only where that reachability equals your operator set.
- **No per-user attribution.** Haux records every decision under a constant human actor — the
  Record shows *that* a person decided, never *which* stage7 user. A token handoff would be a new
  auth model and is deliberately out of scope.
- **The stage7 approve route stays reachable.** A caller on the network could approve through the
  tool-executor API directly, bypassing Haux. Haux is the sanctioned path; the poller treats a
  record that vanishes without a Haux decision as a reconciliation event, surfaced in the docs.

The haux-side runbook — the poller's env and behavior, the D3 executor's fail-closed walls, the
full port map, and the Vite-dev-server posture of the 5173 surface this round — is in haux's
`USER_GUIDE.md`, section "stage7 integration (OD-39)".

## Key Components

### Core Agentic Services (Primary)
- **Unified API Gateway**: Single entry point for routing requests to backend services with service registry and health checks.
- **MCP Client Integration**: Agents discover and call tools from external Model Context Protocol servers. Stage7 is an MCP *client*: it does not run an MCP server or expose its own tools over MCP.
- **Shared Worker Pool**: Dynamic worker pool for executing assistant tasks with Redis-backed task queue and retry logic.
- **Brain/LLM Layer**: Modern LLM orchestration with structured output sampling (Zod), semantic Redis caching, token-aware context windows, and cost-based model routing.
- **Mission Engine**: Durable mission execution backed by Artifacts. Missions are journaled as checkpoints and recovered by a lease-guarded runner, so they survive a crash; wiring a Temporal connection switches the same lifecycle onto Temporal workflows.
- **Recurring Missions and Entity Memory**: The Temporal service manages recurring schedules persisted through Artifacts, while Artifacts-backed entity memory rollups provide concise context nudges within the existing service boundaries.
- **Vault Integration**: AES-256-GCM encrypted secret storage for credentials, API keys, and configuration
- **Monitoring and Visualization**: The frontend also offers tools for observing system and agent behavior:
     - **Brain Metrics**: The Brain page surfaces live telemetry from the brain service. Users can view:
       - **Cache statistics**: Semantic cache hit and miss counts.
       - **Circuit breaker state**: Per-provider open or closed state and its failure count.
       - **Call log**: Recent completions, cache hits, and errors, with token usage per call.
       - **Available models**: The models the configured providers expose.
       This data helps in identifying provider failures and cache effectiveness.
     - **Dashboard Service Health**: The Dashboard polls the gateway service registry and shows the
       reported health of every registered service, alongside running missions and the live event feed.
     - **Agent Network Graph**: An interactive graph in the Mission Room's Agents tab (List | Graph toggle)
       visualizing the agent topology of a mission. It renders role-labeled, status-colored nodes for every
       mission agent, with:
       - **Observed Edges (solid)**: Solid lines show activity recorded in the mission feed — task dispatch
         from the Mission Director to each executing agent (with a count of task events), and the
         operator↔director conversation line.
       - **Planned Artifact Flow (dashed)**: Dashed lines show artifact dependencies declared in the mission
         plan (`dependsOnTaskIds`) between the agents that own the producing and consuming tasks. These are
         planned structure enforced by the orchestrator, not live agent-to-agent messaging — the feed does not
         record direct agent-to-agent delegation.
       - **Inspect Agent State**: Click on a node to view its current status, assigned role, task/brain/tool
         call counts, and latest activity.
       Note: the live event window holds the most recent 500 events per session; a freshly loaded mission room
       rehydrates the full persisted history, so reloading the page restores any edges an extended session
       trimmed.

### Infrastructure

The platform requires the following infrastructure services:
- **MongoDB**: Document persistence for mission and agent state
- **Redis**: Caching, task queuing, and session storage

## 🚀 Key Features

### Assistant Development Kit (ADK)
- **Contract-Driven Composition**: Define Assistant identity, product objects, skills, knowledge, context, approval, configuration, and persistence through typed contracts.
- **Typed Domain Modeling**: Configuration, input/output schemas, and approval requirements are validated before a skill runs, so domain rules stay typed contracts instead of imperative glue.
- **Object Continuity**: A context policy keeps one product object active across a session and
  rejects a changed object or an unflagged cross-object handoff.
- **Blueprint Layout**: Every assistant lives in its own folder (`assistant.json`, `knowledge/`,
  `skills/`, `tools/`, `prompts/`) that is immutable at runtime; static domain knowledge is seeded
  into the vector knowledge store.
- **Execution Receipts**: Every run records an execution receipt with its status, idempotency key,
  and whether the external outcome is known, so a lost response is never reported as success or
  blindly retried.
- **Reusable Builders**: Compose assistants with `createTool`, `createWorkflow`, `createAssistant`, `createContextPolicy`, `createApprovalPolicy`, and `createPersistencePolicy`.
- **Full Documentation**: See the current [ADK documentation](./docs/ADK/README.md) and [developer guide](./docs/ADK/ADK_DEVELOPER_GUIDE.md). Older architecture documents are historical references.

### Extensible Tool Ecosystem
- **Extensible Tool Types**: Register tools in TypeScript, Python, any language via Docker containers, or as OpenAPI/MCP tool definitions
- **Definition-Based Tools**: Integrate external APIs and proprietary services using OpenAPI definitions, or consume external Model Context Protocol (MCP) servers as a tool source
- **Unified Discovery**: The gateway and tool-executor expose one internal registry of tools with schema introspection and health checks

For generated-skill review guidance, batch API details, recurring mission requirements, and entity-memory behavior, see the [User Guide](./docs/USER_GUIDE.md) and [Tool & Skill Development Guide](./docs/ADK/TOOL_DEVELOPMENT_AND_HOST_API.md).

### Advanced AI Capabilities
- **Skills and Tools**: Tools are headless functions (JavaScript/Python) or wrappers around external MCP/OpenAPI services. Skills build on tools with a user-facing UX for inputs, outputs, and configuration; they may persist and support external triggers. The tool-executor creates tools (and, where useful, skills) at runtime (dynamic tool/function calling) when an agent needs a capability it does not have.
- **Runtime Error Handling**: The platform can classify failures and expose recovery or remediation paths
- **Self-optimizing**: Uses context to route LLM conversations to the best available LLM for processing
- **Mission Planning**: Missions use durable plans, checkpoints, and crash-tolerant recovery
- **Agent Awareness & Specialization**: The system utilizes a sophisticated framework of agent roles to ensure tasks are handled by the most appropriate specialist.
  - **Dynamic Role Assignment**: For each step in a mission plan, the system assigns one of the following roles to the executing agent:
    - **Coordinator**: Orchestrates activities, manages task allocation, and breaks down complex goals.
    - **Researcher**: Gathers, analyzes, and synthesizes information from various sources.
    - **Creative**: Generates novel ideas, content, and solutions.
    - **Critic**: Evaluates plans and content, identifying potential risks and issues.
    - **Executor**: Implements plans and executes tasks with precision and reliability.
    - **Domain Expert**: Provides specialized knowledge in specific fields.
    - **Coder**: Develops, tests, and maintains software and code.
    - **Analyst**: Analyzes data and provides insights to support decision-making.
    - **Product Manager**: Defines product vision, strategy, and roadmap. Manages the product lifecycle from conception to launch.

### Scalable Architecture
- **Microservices Design**: Independent components that can be scaled as needed
- **Container Support**: Docker-based service deployment and container-backed tool execution
- **Service Discovery**: Automatic service registration and discovery
- **Load Balancing**: Distribute workload across multiple service instances

### Security & Reliability
- **Authentication**: RS256 asymmetric key authentication for service-to-service communication
- **Tool Sandboxing**: Generated and code-backed tools run inside a bubblewrap sandbox with
  restricted namespaces, and container-backed tools remain available
- **Generated-Tool Review**: A tool an agent creates at runtime is validated and registered only
  after that; generated plugins run under the same sandbox executor as code tools, so review them
  before they act on live systems
- **Error Handling**: Comprehensive error analysis and recovery mechanisms
- **Resource Management**: Container resource allocation and monitoring

## Manual Setup & Launch

For advanced users, you can find detailed instructions for manual Docker builds, service-by-service rebuilds, assistant selection, and configuring environment variables directly in the [Docker Build & Deployment Guide](./DOCKER_BUILD_GUIDE.md). Each service reads only a subset of the environment; [env.summary](./env.summary) lists what each one reads and which variables have no effect.

### First Steps After Installation

1.  Access the frontend at `http://localhost:8080`.
2.  Register a new account through the frontend interface.
3.  Start with a simple mission (e.g., "Create a basic todo list") to test the system.
4.  Monitor agent creation and task execution through the UI.
5.  Review the Files tab to see deliverables and shared files.

### Using Self-Hosted LLMs

Stage7 supports integration with self-hosted LLM models through the Ollama and OpenWebUI providers, configured with `OLLAMA_API_BASE`, `OLLAMA_API_KEY`, `OPENWEB_URL`, and `OPENWEBUI_API_KEY` (see [env.summary](./env.summary)). For comprehensive instructions and configuration details, please refer to the [Self-Hosted LLM Guide](docs/ACTIVE_REFERENCE/SELF_HOSTED_LLM_GUIDE.md).

### Troubleshooting

Common issues and solutions:

1.  **Connection Errors**
    *   Verify all containers are running: `docker compose ps`
    *   Check container logs: `docker compose logs [service-name]`
    *   Ensure all required ports are available

2.  **LLM Integration Issues**
    *   Verify API keys are correctly set in environment variables (in your `.env` file).
    *   Check service logs for API response errors: `docker compose logs [service-name]`
    *   Ensure sufficient API credits/quota.
    *   For self-hosted LLMs, check network connectivity between containers and the LLM server.
    *   Verify the LLM server supports the OpenAI API format.

3.  **Performance Issues**
    *   Monitor container resource usage: `docker stats`
    *   Consider increasing container resource limits.
    *   Check Redis and MongoDB performance.
    *   For self-hosted LLMs, ensure the host has sufficient resources.

4. **Debugging Logs**
    *   Stage7 services now use structured logging (pino). To view human-readable logs for a specific service (e.g., gateway):
        ```bash
        docker compose logs -f gateway
        ```
    *   For advanced log analysis, consider setting up a centralized logging solution.

## Development

### Project Structure

 - `services/`: Stage7 service components (gateway, worker-pool, brain, temporal, vault, artifacts, auth, agent-runtime, tool-executor)
- `shared/`: Stage7 shared utilities and types
- `frontend/`: React + Vite frontend application
- `docs/`: Documentation including the Stage7 rebuild proposal
- `docker-compose.yaml`: Docker Compose file for running the system

### Adding a New Service

1. Create a new directory under `services/`
2. Implement the service with `src/`, `__tests__/`, `package.json`, `tsconfig.json`, and `dockerfile`
3. Use `@stage7/shared` for shared utilities (not legacy shared packages)
4. Add the service to the Docker Compose file
5. Register the service with the Unified API Gateway for service discovery
6. Update `.env.example` with any new environment variables

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for development setup, test commands, Docker workflows,
pull request requirements, and issue reporting.

### Code Style Guidelines

As stage7 was developed by LLMs, it has not always adhered to standards. This is something that
will be addressed as the system stabilizes and matures. You can help us avoid additional tech debts to resolve
by trying to comply with the following:

1. **TypeScript**
   - Use strict type checking
   - Follow interface-first design
   - Document complex type definitions
   - Use meaningful variable names

2. **React Components**
   - Use functional components with hooks
   - Implement proper error boundaries
   - Follow component composition patterns
   - Document props with TypeScript interfaces

3. **Testing**
   - Write unit tests for all new features
   - Include integration tests for component interactions
   - Maintain minimum 80% code coverage

### Pull Request Process

1. **Before Submitting**
   - Create a feature branch for your changes from the `develop` branch
   - Update documentation in-line
   - Add/update tests
   - Run linting and tests locally
   - Rebase on latest `develop`

2. **PR Requirements**
   - Clear description of changes
   - Link to related issue(s)
   - Screenshots for UI changes
   - Test coverage report
   - Updated documentation
   - Passing CI checks
## 🔌 Tool Ecosystem

Stage7 executes work through tools (headless functions) and skills (tools with a user-facing UX for inputs, outputs, and configuration), both served by the tool-executor. The tool-executor can create new tools (and, where useful, skills) at runtime based on an agent's responsibilities and assigned tasks.

### How Tools Are Produced

- **Tools** are headless functions, authored in JavaScript or Python, or wrappers around external
  MCP/OpenAPI services. They have no UI of their own.
- **Skills** are tools with a user-facing UX for inputs, outputs, and configuration, built on top of
  the same tool-executor registry.
- **Skills** are authored declaratively under `services/tool-executor/src/assistants/<id>/skills/`.
- **Skills** may persist and can be triggered externally; tools neither persist nor have external triggers.
- The **tool-executor** registers and serves tools and skills through discovery and execution endpoints.
- The **Tools page** in the frontend exposes that registry to users. Agents reach the same registry at
  runtime; Stage7 does not serve these tools over MCP.
- The tool-executor can create new tools (and, where useful, skills) at runtime based on an agent's
  responsibilities and assigned tasks.

### Tool Definition Formats

1. **Tools** – Headless functions written in JavaScript or Python, or wrappers/callers for external
   MCP or OpenAPI services.
2. **Skills** – TypeScript modules authored against the ADK contracts, with a user-facing UX for inputs, outputs, and configuration; may persist and support external triggers.
3. **OpenAPI Tools** – External API integration described by an OpenAPI 3.0+ definition.
4. **MCP Tools** – Tools on an external Model Context Protocol server, which agents discover and
   call. Stage7 acts as the MCP client and proxies calls through the tool-executor; the external
   server owns the tool. Configure discovery sources with `MCP_DISCOVERY_SOURCES`.

#### Documentation

- **ADK overview**: `docs/ADK/ADK_OVERVIEW.md`
- **ADK developer guide**: `docs/ADK/ADK_DEVELOPER_GUIDE.md`
- **Assistant reference**: `docs/ADK/` (one document per assistant)

#### Verifying a Change

```bash
# Validate ADK contracts, skills, and tool schemas
npm run adk:validate

# Unit and integration tests
npm test
```

### Tool Development Best Practices

1. **Skill structure**
   - Follow the ADK contracts for input and output schemas
   - Declare every environment variable the skill reads, and give each one a default
   - Set an explicit `timeoutMs` and an emit deadline below it
   - Report a not-connected result rather than throwing when an optional endpoint is absent

2. **Security considerations**
   - Validate all inputs before processing
   - Follow the principle of least privilege for credentials
   - Use container isolation for untrusted code
   - Never hardcode API keys in a skill; read them from the credential provider or the environment

3. **Testing requirements**
   - Unit tests for core logic
   - Integration coverage of the tool's execution path
   - Error handling and edge case scenarios

### Security Guidelines

1. **Authentication and Authorization**
   - The `auth` service issues HS256 JWTs for users and service accounts, and the frontend stores the
     resulting token to call the gateway.
   - When `JWT_SECRET` is unset, the auth service uses a process-random development secret. This
     removes the known signing-key risk, but restarts invalidate existing sessions until the secret
     is configured. Set `JWT_SECRET` for persistent deployments and normal session continuity.
   - Internal service-to-service calls on the compose network are not authenticated; they rely on
     network isolation.
   - Never commit `.env`, provider API keys, or the `MASTER_KEY` for the vault.

2. **Code Security**
   - No hardcoded credentials
   - Proper input validation
   - Regular dependency updates

3. **Data Protection**
   - Proper handling of sensitive data
   - Secure storage practices

4. **Tool Security**
   - Skills run through the tool-executor, which sandboxes code execution
   - Credentials for tools are resolved at run time by the credential provider, which can read from
     the vault
   - Container isolation is available for untrusted code execution

## Support

- GitHub Issues: Report bugs and feature requests
- Discussions: Ask questions and share ideas
- Wiki: Detailed documentation and guides

## License

Stage7 is licensed under the **MIT License**. See [LICENSE](./LICENSE).

The license is published both in the repository and in GitHub's repository metadata.
