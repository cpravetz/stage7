# Contributing to Stage7

Thank you for helping improve Stage7. Contributions should preserve the separation between the
Node.js services, the React frontend, and the shared ADK contracts.

## Development setup

### Prerequisites

- Git
- Node.js 20
- npm
- Docker Engine or Docker Desktop
- Docker Compose V2
- 8 GB of memory available to Docker

### First-time setup

Clone the repository and start the complete stack:

```bash
git clone https://github.com/cpravetz/stage7.git
cd stage7
./setup.sh
```

On Windows, run `setup.ps1` or `setup.bat`.

The setup script creates `.env` from `.env.example`, generates local secrets, asks which assistants
to deploy, builds all service images, and starts Docker Compose. See
[DOCKER_BUILD_GUIDE.md](./DOCKER_BUILD_GUIDE.md) for manual builds and environment configuration.

Create an upstream remote if you cloned your own fork:

```bash
git remote add upstream https://github.com/cpravetz/stage7.git
git fetch upstream
```

Never commit `.env` or credentials. It is git-ignored, and local provider keys should only be kept
in your environment.

## Repository layout

- `services/*` - backend microservices and their tests
- `shared/` - shared TypeScript types and utilities
- `frontend/` - React and Vite frontend
- `docs/ADK/` - assistant and skill development documentation
- `services/tool-executor/src/assistants/` - declarative assistant skills
- `docker-compose.yaml` - complete local stack

Frontend dependencies use `frontend/package-lock.json`. Backend and workspace dependencies
use the root `package-lock.json`.

## Making changes

Create a feature branch from `main`:

```bash
git switch main
git pull upstream main
git switch -c fix/short-description
```

Keep changes focused. Add or update tests with behavior changes, update directly affected
documentation, and do not add unrelated cleanup to the same pull request.

### Backend and shared workspaces

Install the root workspaces:

```bash
npm ci
```

Use the dependency-ordered build for backend work:

```bash
npm run build
```

Run the relevant service tests first. For example:

```bash
npm test --workspace=@stage7/tool-executor -- --runInBand
npm test --workspace=@stage7/agent-runtime -- --runInBand
npm test --workspace=@stage7/temporal -- --runInBand
```

Other useful commands:

```bash
npm run adk:validate
npm run lint
npm run test:integration
npm test
npm run lint:md
```

The full root test suite may require Docker, Redis, MongoDB, Bubblewrap, or provider configuration
depending on the tests selected. If a test is environment-dependent, document that requirement in
the pull request. The root test scripts enable Node's experimental VM modules for the MongoDB
driver. When running a workspace's Jest script directly, set
`NODE_OPTIONS=--experimental-vm-modules` (on Windows PowerShell, use
`$env:NODE_OPTIONS = '--experimental-vm-modules'`) before invoking it.

### Assistant and skill changes

Skills live under `services/tool-executor/src/assistants/<assistant-id>/skills/`. Validate assistant
contracts and tool schemas after changing skill definitions:

To scaffold a new assistant, copy `services/tool-executor/src/assistants/template/` to
`services/tool-executor/src/assistants/<your-assistant-id>/`, replace the placeholder values,
then register the new id in `ASSISTANT_IDS` (`src/adk/catalog.ts`) and `REGISTRY`
(`src/adk/bootstrap.ts`).

```bash
npm run adk:validate
npm test --workspace=@stage7/tool-executor -- --runInBand
```

Follow the contracts and guidance in [docs/ADK/ADK_DEVELOPER_GUIDE.md](./docs/ADK/ADK_DEVELOPER_GUIDE.md)
and [docs/ADK/TOOL-DEVELOPMENT.md](./docs/ADK/TOOL-DEVELOPMENT.md).

### Frontend changes

Install the frontend's separate workspace dependencies:

```bash
cd frontend
npm ci
npm run test:run
npm run build
npm run dev
```

The frontend development server uses `http://localhost:8080`; the normal Docker Compose frontend
also uses that address.

## Docker workflow

For a Docker-based change, verify the affected service and inspect its logs:

```bash
docker compose build <service>
docker compose up -d --wait --timeout 300
docker compose ps
docker compose logs --tail=200 <service>
```

Use `docker compose down` to stop the stack. Use `docker compose down -v` only when you
intentionally want to erase MongoDB and Redis volumes, including local secrets and mission data.

The full setup script tears down the existing stack before rebuilding. It is not suitable for
preserving a running deployment.

## Before opening a pull request

Run the checks that cover your change:

- Relevant unit tests pass.
- Integration tests pass when your change crosses service boundaries.
- `npm run adk:validate` passes for assistant or skill changes.
- `npm run build` passes for backend or shared TypeScript changes.
- Frontend tests and build pass for frontend changes.
- Documentation is updated where behavior or setup changed.
- No secrets, generated credentials, or local volume data are included.

Open a pull request against `main` and include:

1. The problem and the intended behavior.
2. The implementation approach.
3. Related issue numbers.
4. Test commands run and their results.
5. Screenshots or short recordings for user-interface changes.
6. Any known environment-dependent test gaps.

Pull requests are expected to pass CI. A reviewer may ask for focused tests or additional
documentation to make a change maintainable.

## Reporting issues

Use the issue tracker and include:

- Stage7 version or commit SHA
- Operating system
- Docker and Docker Compose versions
- Relevant service logs
- Steps to reproduce
- Expected and actual behavior

Redact API keys, secrets, private URLs, and personal data before posting logs.

## License

By contributing, you agree that your contributions are licensed under the MIT License,
as described in [LICENSE](./LICENSE).
