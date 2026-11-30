# Stage7 Deployment Guide

Stage7's documented deployment path is Docker Compose on a single Linux host or a local
development machine. External secret managers, distributed observability, and cluster orchestration
are outside the supported setup described here.

## Supported topology

- Docker Engine or Docker Desktop
- Docker Compose V2
- MongoDB
- Redis
- Stage7's built-in `vault` service
- Temporal components used by the Stage7 Compose stack
- A React frontend and the Stage7 Node.js services

The complete topology is declared in [docker-compose.yaml](../docker-compose.yaml). Run the root
setup script for the first build and launch:

```bash
cp .env.example .env
# Configure at least one LLM provider or a self-hosted Ollama/OpenWebUI endpoint.
./setup.sh
```

The setup script builds and starts the entire stack. It waits for configured health checks and is
the shortest supported sample deployment path.

## Manual Docker Compose deployment

```bash
cp .env.example .env
docker compose build
docker compose up -d --wait --timeout 300
docker compose ps
```

The frontend is available at `http://localhost:8080`. Stop the stack with:

```bash
docker compose down
```

Do not use `docker compose down -v` unless you intentionally want to erase local MongoDB and Redis
data.

## Configuration

- Configure one or more provider credentials or a local LLM endpoint in `.env`.
- Set `MASTER_KEY` for vault and keep `.env` private.
- Set `STAGE7_ASSISTANTS` or pass `--assistants=<ids>` to limit which assistant examples are loaded.
- Review [env.summary](../env.summary) before changing service behavior.
- Restart containers after environment changes:

```bash
docker compose up -d --force-recreate
```

## Health and logs

```bash
docker compose ps
docker compose logs --tail=200 gateway
docker compose logs --tail=200 temporal
docker compose logs --tail=200 tool-executor
```

The gateway health endpoint is available at `http://localhost:3900/api/gateway/health`.

## Backups

At minimum, back up Docker volumes before changing or deleting local data:

```bash
docker compose ps
docker run --rm -v stage7_mongo_data:/data -v "$PWD:/backup" alpine \
  tar czf /backup/mongo-data.tgz -C /data .
```

The exact Compose volume names may vary with the Compose project name.

## Scope and production status

This guide describes self-hosting and local evaluation. It does not claim that the same setup is
verified for internet-facing, regulated, or multi-tenant production use. Other production
topologies are not shipped by this repository and are outside the documented deployment baseline.
