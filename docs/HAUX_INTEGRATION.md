# Haux Integration — Operator Runbook

Stage7 assistants report their run lifecycle to [Haux](https://github.com/cpravetz/haux)
(v0.13.1+), a human-in-the-loop platform where agent work is visible, attributable, and
gated by human approval. This runbook takes an operator from zero to stage7 appearing as
**one backend connection** on Haux's `/watch` page — its assistants rendered as robots
inside that column — and covers the global **Open Haux** entry point in the stage7 app.

What you get at the end:

- **One connection named for the backend** ("stage7") on Haux `/watch` — one column.
- **One agent robot per assistant inside that column**: every hook envelope names its
  own assistant (`actor {id, name}`), so assistants stay distinct without one connection
  per assistant.
- Task entries (run started), disclosure entries (run completed), a **failed** signal on
  the Watch when a run fails, and an observed **waiting-for-you** row — with the wait's
  reason text — when a run is aborted pending approval or parked on missing credentials.
- A global **Open Haux** entry in stage7's sidebar that opens the Watch standalone.
  There is no per-assistant Haux tab or embed anymore.

No prompt text, skill input/output, or credentials ever leave stage7: hook payloads
carry ids, tool names, status, wait reason text, and timestamps only.

---

## 0. Ordering: Haux is optional until you want pushes

Stage7 builds and runs fine with **no Haux anywhere**: emission is best-effort and an
empty `HAUX_HOOK_URL` disables it entirely. Haux is only needed when you want live
pushes to the Watch, and when registering the connection (§3, a one-time call against
a running Haux). So the practical order is: bring stage7 up first, stand up Haux when
you're ready to observe, register once, then fill the two tool-executor variables.

---

## 1. Prerequisites

- **Haux v0.13.1+** running one of two ways:
  - **Compose:** `docker compose up` in the haux repo. One container serves the API,
    broker, and web client; only port **5173** is published. The API is reachable
    through the same origin's `/v1` proxy (`http://localhost:5173/v1/...`).
  - **Native dev:** the haux dev server — API on **:8787**, web client on **:5173**.
- **stage7** with the tool-executor built and running (see the
  [local dev recipe](../README.md#local-dev-without-docker-verified-recipe) in the README).
- **Topology note:** haux's compose file has **no** `mcs_network` wiring and no
  `STAGE7_URL` — the two stacks integrate over **localhost URLs** in dev. Run one
  haux instance per setup (a native instance and a compose instance both bind :5173,
  and the second one lands on :5174 — pick one topology per runbook and stick to it).

## 2. How identity works (read this first)

Haux stamps every ingested lifecycle event with identity from two places:

- The **connection** — one connection is one backend column. stage7 uses exactly one,
  named for the app.
- The envelope's **`actor {id, name}`** field (Haux wire v0.11) — one connection may
  carry many assistants; each event names the assistant that emitted it. The actor is
  stamped `agent:<id>` with `name` as the display name. An envelope without `actor`
  falls back to the connection-derived identity.

Per-assistant connections — one Haux connection per assistant, the pre-v0.11 topology —
are retired. Do not register them; the emission path no longer reads per-assistant env.

## 3. Register the ONE backend connection

Registration is operator-token gated. In dev, haux's operator token defaults to
`dev-operator-token` — **fine for local development only, never production**.

Where the token comes from: it is **minted and set by the haux deployer** in Haux's
own environment (the operator-token variable in the haux `.env`; see haux's
`USER_GUIDE.md`, operator-token section — dev default `dev-operator-token`, ~lines
460–480) — haux rejects every operator-token-gated request (connection create,
rotate, revoke) with **503 fail-closed** when it is unset. **No stage7 service reads
this variable**; it lives in the operator's shell (e.g. `export
HAUX_OPERATOR_TOKEN=...` before the curl below), never in a stage7 `.env`.

Register **one** connection, displayed under the backend's name:

```bash
curl -X POST http://localhost:5173/v1/connections \
  -H "Authorization: Bearer $HAUX_OPERATOR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"displayName": "stage7", "ingressPreset": "agent-hooks"}'
# → 201 {"connectionId": "conn_...", "secret": "..."}

# Native dev server instead of compose: use http://localhost:8787/v1/connections
```

- `displayName` is the backend **column** header on `/watch` — use the app's name
  ("stage7"), not an assistant's.
- **The `secret` is shown exactly once.** Copy it into stage7's environment (§4)
  before moving on. If lost, rotate the connection (`POST /v1/connections/:id/rotate`)
  rather than re-registering.
- Re-registering the same `(tenant, displayName)` **upserts** — it overwrites the
  existing connection.
- Assistant display names on the Watch come from each assistant's registry manifest
  (`assistant.json`'s `name`), carried per-event by the emission path — no per-assistant
  registration step exists or is needed.

## 4. Configure stage7

There are two configuration paths, and they can coexist:

- **Tenant self-service (hosted/SaaS, OD-54):** a signed-in tenant registers, rotates,
  and removes their connection in stage7's **Settings → Haux Connection** card — no
  shell, no env vars, no operator token in the browser. The card calls Haux's lifecycle
  routes with the tenant's **registration credential** (a `hauxr_…` token a Haux
  operator mints for the tenant — see haux's `USER_GUIDE.md`, registration-token
  section). The hook secret and the registration token are stored vault-encrypted
  (AES-256-GCM, tenant-scoped); the connection id, full hook URL, and the Haux origin
  live in the tenant's settings document. The **Open Haux** sidebar entry reads the
  origin from that document at runtime.
- **Self-hosted operator (env):** the original path below — one operator configures
  both stacks by hand, setting the tool-executor env pair and the frontend build
  variable.

**Precedence:** per-tenant config first, environment variables second, and when
neither exists emission is disabled (a silent no-op — runs are never affected). An
env-only deployment behaves exactly as it did before per-tenant configuration existed;
saving a tenant connection switches that tenant's pushes to the stored config on the
next run. Two deliberate degradation rules inside the tenant path:

- A configured tenant connection whose **vault secret cannot be read** (vault
  unreachable, secret missing) skips the push entirely — it never attempts an
  unauthenticated POST and never falls through to the env pair (tenant data must not
  route through the deployment-wide default beneath an explicit tenant config). Still
  warn-and-skip: the run is never failed or delayed.
- The **register call can fail with `402 HAUX_PLAN_LIMIT`** — Haux's plan-cap refusal
  (D1), passed through with the plan state so the tenant sees "you hit your connection
  limit" instead of a generic upstream error.

Set these in the **tool-executor's** environment for emission (`.env` when running
natively; the template lives in [`.env.example`](../.env.example)), and in the
**frontend build** for the Open-Haux entry point (env path only — a tenant-configured
origin overrides it at runtime):

| Variable | Read by | Meaning |
|---|---|---|
| `HAUX_HOOK_URL` | tool-executor | **Full hook-ingest URL including the path**: `http://localhost:5173/v1/connections/<connectionId>/hooks`. One connection — every assistant's events go here. Empty disables emission entirely. **Fallback only** for tenants with no saved connection. |
| `HAUX_HOOK_SECRET` | tool-executor | The connection `secret` from §3. Sent Bearer-prefixed on `authorization`. Never logged, never in payloads. **Fallback only.** |
| `HAUX_ORIGIN` | frontend build + tool-executor | The Haux deployment's origin. Injected at build time (Vite `define`) for the Open-Haux entry when no tenant origin is saved; the tool-executor also reads it as the default origin for lifecycle calls. |
| `HAUX_OPERATOR_TOKEN` | operator shell only | The token for the §3 registration curl and §8 hygiene. **No stage7 service reads this** — it belongs in your shell, not a deployed `.env`. |

Emission env is read per run (the connection URL/secret are resolved at push time), but
the **frontend** variable is baked at build — restart the Vite dev server (or rebuild)
after changing it. Emission is best-effort by contract: a dropped push costs a warn line
(ids only) and **never fails a run** — and a failed tenant-config lookup (vault or
artifacts unreachable) degrades to the env fallback, never to an error.

### Where each value comes from

| Value | Who mints it | Where it lives | Who reads it |
|---|---|---|---|
| `hauxr_…` registration credential | Minted by a **Haux operator** for the tenant (haux's registration-token route, D1) | stage7 vault, tenant-scoped (`haux-registration-token`) | The Settings card's register/rotate/remove calls (server-side) |
| connection `secret` | Minted by the registration call itself — `POST /v1/connections` returns it in the `201`, **shown exactly once** | stage7 vault, tenant-scoped (`haux-hook-secret`) | tool-executor, per run (tenant config path) |
| connection id + full hook URL | Returned by the same registration call; the card assembles the URL | Tenant settings document (`haux/connection`) | tool-executor, per run; the Settings card's status view |
| Haux origin (tenant) | Entered by the tenant in the Settings card (validated: https, or http on localhost for a self-hosted local Haux — private-network targets refused) | Tenant settings document (`haux/connection`) | The Open-Haux sidebar link (runtime); lifecycle calls' default origin |
| `HAUX_OPERATOR_TOKEN` | Set by the **haux deployer** in Haux's own `.env` (dev default `dev-operator-token`) | The operator's shell | Only the §3/§8 registration/ops curls — **no stage7 service** |
| connection `secret` (env path) | Minted by the registration call itself — the `201` response from `POST /v1/connections` | stage7 tool-executor env | tool-executor, per run (env fallback path) |
| `HAUX_HOOK_URL` (env path) | Assembled by the operator from the `connectionId` returned by the same registration call | stage7 tool-executor env | tool-executor, per run (env fallback path) |
| `HAUX_ORIGIN` (env path) | Chosen by the operator (the Haux deployment's origin) | `frontend/.env.local` (build-time Vite define) | Frontend build — the Open Haux sidebar link when no tenant origin is saved |

Two distinctions worth being explicit about:

- **`HAUX_HOOK_URL` is not `HAUX_ORIGIN`.** `HAUX_HOOK_URL` is the server-side push
target **including the path** (`http://localhost:5173/v1/connections/<connectionId>/hooks`),
read by tool-executor per run. `HAUX_ORIGIN` is a frontend **build-time** value (and
the lifecycle-call default) used for the Open Haux sidebar link. They happen to share
a host in dev; they are different surfaces with different lifecycles.
- **The connection secret is a per-connection key, not a global Haux key.** It works
only for the `connectionId` in its URL — a mismatched pair gets `404 unknown_connection`
(§5). There is no global stage7↔Haux credential.

> **Tenant self-service flow (OD-54).** A signed-in tenant opens **Settings → Haux
> Connection**, pastes the `hauxr_…` registration credential a Haux operator minted
> for their tenant, enters the Haux origin, and registers. The card shows the minted
> hook secret exactly once; afterwards the card shows the connection id, hook URL, and
> origin, with **Rotate secret** (Haux honors the previous secret for a short grace
> window) and **Remove connection** (revokes the key — pushes stop and the backend
> leaves the Watch immediately; the connection's record stays on Haux so its past
> events stay attributable). Re-registering after removal restores the connection.

> **Self-hosted operator path.** The env-var + operator-token flow documented in the
> table above remains fully supported: one operator configures both stacks by hand.
> It is also the **fallback** — a tenant with no saved connection uses the deployment's
> env configuration, and an env-only deployment needs nothing new.

> **Retired variables.** `HAUX_OBSERVER_URL`, `HAUX_OBSERVER_CREDENTIAL`,
> `HAUX_OBSERVER_AUTH_HEADER`, `HAUX_OBSERVER_TIMEOUT_MS`, and their
> `__<ASSISTANT_ID>` per-assistant variants are no longer read by any stage7 code.
> Neither is `HAUX_CONNECTION_SECRET` (it never existed in stage7). Remove them from
> deployment env when you upgrade.

## 5. Verify

1. **Connection:** open Haux `/ops` or `GET /v1/ops/connections` with the operator
   token — the one `stage7` connection should be listed.
2. **Backend column with robots:** run a skill from an assistant, then open Haux
   `/watch` (or stage7's **Open Haux** sidebar entry). Expected:
   - one **stage7** column containing one agent robot per assistant that signaled —
     e.g. "Career & Executive Search Assistant" from the `career` assistant — with
     states moving from live pushes (working → waiting/finished/failed);
   - a **task** entry when the run starts and a **disclosure** entry when it completes
     — tool and target names only, no prompt text;
   - a **failed** state on the Watch when a run fails (the failure rides `stop
     {failure: true}`, not a disclosure);
   - aborting a gated run (confirmation required, spend limit, invalid config) or a run
     parked on missing credentials shows the agent as **waiting-for-you** with the
     wait's reason text (e.g. "missing credentials") on the row.
3. **Timing:** envelopes carry `occurredAt` (the emission clock), so a push's task and
   posture timestamps reflect when the run phase actually happened.
4. **If actors do not appear**, check in order: the tool-executor env has
   `HAUX_HOOK_URL` **including the `/v1/connections/<id>/hooks` path**; the connection
   is registered on the same haux stack the Watch reads; something signaled within
   haux's 3-hour listing window (silence honestly drops agents).

Common failure modes:

- `404 unknown_connection` on hook POST — the `HAUX_HOOK_SECRET` belongs to a different
  connection than the id in the URL; a connection key manages only its own connection.
- `422 invalid_hook_envelope` — malformed envelope (e.g. a bad `occurredAt`); nothing is
  created for that event.
- Two haux instances (compose + native) — the second web server takes :5174; make sure
  the URL and `HAUX_ORIGIN` point at the instance you registered against.
- An actor shows the raw assistant id instead of a name — that assistant has no
  `name` in its `assistant.json` manifest; fix the manifest, never invent a label.

## 6. Open Haux — the global entry point (no embed)

Haux is a separate surface, not an embedded panel: the stage7 sidebar has a global
**Open Haux** entry (app chrome, outside every assistant's page) that opens the Watch in
a new tab at:

```
<origin>/?place=watch
```

The origin resolves per tenant: the **tenant's saved Haux origin** (Settings → Haux
Connection, OD-54) first, the build-time `HAUX_ORIGIN` define second. Configure the
frontend variable (§4) for the env path, then restart the dev server / rebuild:

```bash
# frontend environment (e.g. frontend/.env.local)
HAUX_ORIGIN=http://localhost:5173
```

- **No origin configured** (neither the tenant's saved connection nor the env define):
  the entry renders muted with the fix named in its tooltip — never a dead link.
- Haux's EMBED protocol (`?embed=1`, `haux:ready`/`haux:resize` postMessage) remains
  Haux-side generic delivery capability and is unchanged there; stage7 no longer
  consumes it — there is no iframe, no watchdog, and no per-assistant `HauxPanel`.
  The former embed's phase-1 auth note (the frame rendering Haux's own sign-in state)
  is moot in a standalone tab: you sign in to Haux directly.
- The phase-2 RS256 handoff (a `config.embed` JWKS at connection registration plus a
  stage7 token-mint endpoint, so a stage7 user lands in Haux authenticated) remains
  planned future work and is **not** required by this runbook.

## 7. Deployed setups: the https-vs-localhost origin rule

Haux's origin validation accepts `http://localhost`, `127.0.0.1`, and `[::1]` freely,
but requires **https** for any other origin. Consequences:

- Local dev (http on localhost) works out of the box.
- A deployed **https** stage7 linking to an **http** (non-localhost) Haux will fail
  Haux's origin check — put Haux behind https, and register its exact https origin.
- When the phase-2 token handoff lands, the connection's `config.embed.origins`
  must list stage7's exact https origin.

## 8. Demo hygiene

**Never run `npm run demo`, `demo:gate`, or `demo:target` against a shared haux stack.**
Demo scripts register connections named `demo-weekly-<week>` and append events to the
running API's tenant; registered connections render on the Watch forever, and the fold
auto-creates artifacts/engagements for them — so fiction survives restarts and pollutes
the real board. The demo data lives only against a disposable stack.

**One-time flush (if a shared stack already has demo rows).** Delete, per demo week,
the connection and the artifacts/engagements its pushes auto-created. With the API
running against the shared `haux_dev` Postgres:

```bash
# 1. Find the demo connections
curl -s http://localhost:8787/v1/ops/connections -H "Authorization: Bearer $HAUX_OPERATOR_TOKEN" \
  | python3 -c "import json,sys; [print(c['connectionId'], c['displayName']) for c in json.load(sys.stdin)['connections'] if c['displayName'].startswith('demo-')]"

# 2. Revoke/delete each demo connection (its presence entries stop rendering once
#    outside the listing window; the row itself is the durable record)
curl -X DELETE http://localhost:8787/v1/connections/<connectionId> \
  -H "Authorization: Bearer $HAUX_OPERATOR_TOKEN"

# 3. Delete the auto-created artifacts/engagements (fold artifacts are titled from
#    artifact ids, e.g. artifact-weekly-*) — via /ops or the artifacts admin route.
```

Run this once per polluted environment; the rule above prevents a recurrence. Verify
afterwards: the Watch against the live dev stack shows no `demo-weekly-*` connections
or "Ingress — demo" engagements.

## 9. The stage7 files involved

- `services/tool-executor/src/haux/run-seam.ts` — the single emission path (one POST
  per run phase, per-event actor, occurredAt, wait reason text).
- `services/tool-executor/src/haux/tenant-config.ts` — per-tenant connection
  resolution (settings document + vault secret first, env fallback second; OD-54 D2).
- `services/tool-executor/src/routes/haux-connection.ts` — the tenant-scoped
  register/rotate/remove API the Settings card drives (OD-54 D2).
- `services/tool-executor/src/haux/hook-envelope.ts` — the envelope contract (pure).
- `services/tool-executor/src/haux/assistant-names.ts` — per-assistant display names
  from the on-disk registry manifests.
- `frontend/src/components/HauxConnectionCard.tsx` — the Settings card (register,
  rotate, remove; secret shown once; OD-54 D2).
- `frontend/src/components/OpenHauxNavItem.tsx` + `frontend/src/lib/hauxOrigin.ts` —
  the global entry point (tenant runtime origin first, env define second).
- `.env.example` — the variable template (§4).

The Haux repository itself is unchanged by this integration (its lifecycle routes are
consumed, not redefined; the `hauxr_` registration credential they accept is D1).
