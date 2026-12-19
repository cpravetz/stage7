# Haux connection wiring — the stage7 operator path (OD-46 Part 5)

How a developer obtains and configures every credential the Haux integration
needs. The Haux side is consumed exactly as shipped in v0.12 — no wire,
protocol, or product changes — and its authoritative how-to lives in the
Haux repo's [`USER_GUIDE.md`](https://github.com/cpravetz/haux/blob/main/USER_GUIDE.md),
section **[Connect your app to Haux](https://github.com/cpravetz/haux/blob/main/USER_GUIDE.md#connect-your-app-to-haux)**.
This doc covers the stage7 side of that flow: what each variable is for, where
it is read, and the order to set them in.

## Who holds what

| Variable | Lives in | Read by | Purpose |
| --- | --- | --- | --- |
| `HAUX_OPERATOR_TOKEN` | Haux deployment | Haux server | Gates Haux's connection-**lifecycle** routes only (`POST /v1/connections`, `/rotate`, `/revoke`). Stage7 never sees it. |
| `HAUX_CONNECTION_ID` | stage7 `.env` | frontend (via `/config.json`) | The registered connection's `conn_…` id; resolves `{connectionId}` in the review surface's deep link. |
| `HAUX_CONNECTION_SECRET` | stage7 `.env` | tool-executor | The registered connection's key. Bearer credential on Haux's hook-ingest (`/v1/connections/:id/hooks`) and catalog routes. |
| `HAUX_REVIEW_BASE_URL` | stage7 `.env` | frontend (via `/config.json`) | Browser-reachable origin of the Haux web client (the iframe/pop-out target). |
| `HAUX_REVIEW_PROBE_URL` | stage7 `.env` | gateway | Network-internal probe target for the surface's reachability check (liveness, not auth). |
| `HAUX_REVIEW_PROBE_TIMEOUT_MS` | stage7 `.env` | gateway | Probe timeout; default 3000. |
| `HAUX_OBSERVER_URL` | stage7 `.env` | tool-executor | Full hook-ingest URL **including the path**: `http://<haux>/v1/connections/<connectionId>/hooks`. Empty disables run-lifecycle observation. |
| `HAUX_OBSERVER_CREDENTIAL` | stage7 `.env` | tool-executor | Optional explicit credential; **default when unset is `HAUX_CONNECTION_SECRET`**. |
| `HAUX_OBSERVER_AUTH_HEADER` | stage7 `.env` | tool-executor | Header the credential travels in; default `authorization` (Bearer-schemed). |

All of these are deployment-level environment variables — never per-assistant
(the ADK Folder Rule, `docs/ADK/ADK_OVERVIEW.md` §2.1). Assistants declare
*that* they have a surface in `assistant.json`; the deployment supplies the
credentials.

## Step 1 — Run Haux with an operator token

Set the token in the **Haux** deployment's environment (not stage7's):

```bash
export HAUX_OPERATOR_TOKEN='<a long random string>'
```

The guard is fail-closed in both directions: a Haux server with **no** token
answers 503 on every operator route; a wrong token is 401. (Development
default: `scripts/dev-server.ts` falls back to `dev-operator-token` — fine on
a laptop, never anywhere shared.)

## Step 2 — Register stage7 as a connection

One operator-authenticated call, per Haux's documented path:

```bash
curl -X POST http://localhost:8787/v1/connections \
  -H "Authorization: Bearer $HAUX_OPERATOR_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"displayName": "stage7-career", "ingressPreset": "agent-hooks"}'
```

Response — the only time the secret is ever shown:

```json
201 { "connectionId": "conn_<26 chars>", "secret": "hauxc_<64 hex chars>" }
```

Only the secret's SHA-256 hash is stored server-side; lose the plaintext and
the fix is rotation, not recovery. Register one connection per assistant
(`stage7-career`, `stage7-songwriter`, …) — each gets its own
`eng-auto-ingress-<connectionId>` engagement for free, which is what makes
per-assistant identity configuration-only.

## Step 3 — Configure stage7

Put the registration outputs in stage7's `.env`:

```bash
HAUX_CONNECTION_ID=conn_<26 chars>          # deep-link resolution
HAUX_CONNECTION_SECRET=hauxc_<64 hex>       # observer Bearer credential
HAUX_OBSERVER_URL=http://localhost:5173/v1/connections/conn_<26 chars>/hooks
```

The observer falls back to `HAUX_CONNECTION_SECRET` when
`HAUX_OBSERVER_CREDENTIAL` is unset — the normal case, since the hook-ingest
route authenticates pushes with exactly that key. Container deployments emit
`HAUX_CONNECTION_ID` and `HAUX_REVIEW_BASE_URL` into the SPA's runtime config
via `frontend/docker-entrypoint.sh` → `/config.json` (no rebuild needed).

## Step 4 — Verify, rotate, revoke

All operator-only (connection keys cannot rotate or revoke themselves):

```bash
# Key reads only its own record (another id with a key is a 404, by design)
curl http://localhost:8787/v1/connections/$HAUX_CONNECTION_ID \
  -H "Authorization: Bearer $HAUX_CONNECTION_SECRET"

# Zero-downtime key swap: old key honored for the grace window
curl -X POST http://localhost:8787/v1/connections/$HAUX_CONNECTION_ID/rotate \
  -H "Authorization: Bearer $HAUX_OPERATOR_TOKEN" \
  -H 'Content-Type: application/json' -d '{"graceSeconds": 300}'

# Stops the key immediately, no grace
curl -X POST http://localhost:8787/v1/connections/$HAUX_CONNECTION_ID/revoke \
  -H "Authorization: Bearer $HAUX_OPERATOR_TOKEN"
```

Rotation updates `HAUX_CONNECTION_SECRET` in stage7's `.env` before the grace
window closes; no service restart is needed — the credential is read per
process start, and the observer's pushes fail closed (warn lines, runs
unaffected) if the key is stale.

## Honest limitation

The gateway's surface probe (`HAUX_REVIEW_PROBE_URL`) is **liveness, not
auth**: it proves something listens, never that the connection is valid. A
revoked connection still probes "reachable" and the panel still renders; auth
health shows up only in the calls that carry the key (observer pushes fail
closed with warn lines; the embed itself renders the host's response).

## Where this lives in stage7

- Declarative surface contract: `services/worker-pool/src/data/assistantSurfaces.ts` and each `services/worker-pool/assistants/<id>/assistant.json` `surfaces` block.
- Connection binding + deep-link resolution: `frontend/src/utils/surfacesConfig.ts`, `frontend/src/pages/EntityWorkspace/hooks/useSurfaceEmbed.ts`.
- Observer emission (hook envelopes, Bearer attachment): `services/tool-executor/src/services/LifecycleObserver.ts`.
- Reachability probe: `services/gateway/src/routes/surfaces.ts`.
- Runtime config emission: `frontend/docker-entrypoint.sh` → `/config.json`.
