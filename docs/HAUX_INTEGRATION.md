# Haux Integration — Operator Runbook

Stage7 assistants can report their run lifecycle to [Haux](https://github.com/cpravetz/haux)
(v0.13), a human-in-the-loop platform where agent work is visible, attributable, and
gated by human approval. This runbook takes an operator from zero to a visible agent
actor on Haux's `/watch` page, and covers embedding that Watch view into each
assistant's EntityWorkspace page in stage7.

What you get at the end:

- One agent actor per assistant on Haux `/watch`, with task entries (run started)
  and disclosure entries (run completed/failed), and a waiting-for-you signal when a
  gated run is aborted pending approval.
- A **Haux** tab on each assistant's EntityWorkspace page embedding the Haux Watch
  client, with explicit unconfigured/unavailable states when Haux is down or unset.

No prompt text, skill input/output, or credentials ever leave stage7: hook payloads
carry ids, skill/target names, status, and timestamps only.

---

## 1. Prerequisites

- **Haux v0.13** running one of two ways:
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

Haux stamps every ingested lifecycle event with the **connection's** identity, not
anything in the payload: a connection registered with `displayName: "Career Coach"`
becomes the actor `agent:Career Coach` on `/watch`. Therefore:

- **One connection per assistant** → each assistant is its own actor row. This is the
  goal; stage7's observer routes per assistant (§4).
- **One shared connection** → all assistants collapse into a single actor. This is the
  zero-config fallback; skill names still show, but the actor row is singular.

## 3. Register one connection per assistant

Registration is operator-token gated. In dev, haux's operator token defaults to
`dev-operator-token` — **fine for local development only, never production**.

For each assistant (example: Career Coach):

```bash
curl -X POST http://localhost:5173/v1/connections \
  -H "Authorization: Bearer $HAUX_OPERATOR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"displayName": "Career Coach", "ingressPreset": "agent-hooks"}'
# → 201 {"connectionId": "conn_...", "secret": "..."}

# Native dev server instead of compose: use http://localhost:8787/v1/connections
```

- `displayName` becomes the actor name on `/watch` — use the assistant's display name.
- **The `secret` is shown exactly once.** Copy it into stage7's environment (§4)
  before moving on. If lost, rotate the connection (`POST /v1/connections/:id/rotate`)
  rather than re-registering.
- Re-registering the same `(tenant, displayName)` **upserts** — it overwrites the
  existing connection.

## 4. Configure the stage7 observer

Set these in the **tool-executor's** environment (`.env` when running natively; the
template lives in [`.env.example`](../.env.example)). The sink is built at **module
load**, so any env change requires a **tool-executor restart** to take effect.

| Variable | Meaning |
|---|---|
| `HAUX_OBSERVER_URL` | **Full hook-ingest URL including the path**: `http://localhost:5173/v1/connections/<connectionId>/hooks`. The wire adapter appends nothing — a bare origin will not work. |
| `HAUX_OBSERVER_CREDENTIAL` | The connection `secret` from §3. Sent Bearer-prefixed on the auth header. Never logged, never in payloads. |
| `HAUX_OBSERVER_AUTH_HEADER` | Header name for the credential. Default: `authorization`. Process-wide (shared by all sinks). |
| `HAUX_OBSERVER_TIMEOUT_MS` | Per-request timeout. Default: `3000`. Process-wide. |

**Per-assistant routing.** To give each assistant its own connection (§2), add one
entry pair per assistant, keyed by the assistant id in **upper-snake case**
(`career` → `CAREER`, `career-coach` → `CAREER_COACH`):

```bash
HAUX_OBSERVER_URL__CAREER=http://localhost:5173/v1/connections/<career-connectionId>/hooks
HAUX_OBSERVER_CREDENTIAL__CAREER=<career connection secret>
HAUX_OBSERVER_URL__SONGWRITING=http://localhost:5173/v1/connections/<songwriting-connectionId>/hooks
HAUX_OBSERVER_CREDENTIAL__SONGWRITING=<songwriting connection secret>
```

Routing rules:

- An assistant with its own `HAUX_OBSERVER_URL__<KEY>` sends events there; its
  credential falls back to the default `HAUX_OBSERVER_CREDENTIAL` when no
  per-assistant credential is set.
- An assistant **without** its own entry falls back to the default
  `HAUX_OBSERVER_URL` / `HAUX_OBSERVER_CREDENTIAL` — so a single-URL setup behaves
  exactly as before per-assistant routing existed.
- Events without an assistant id always take the default sink.
- A routed event whose sink has no URL is dropped with one warn line (ids only) —
  observation is best-effort and **never fails a run**.
- With no observer URL configured anywhere, the observer is fully disabled.

> **`HAUX_CONNECTION_SECRET` is not a stage7 variable.** It does not exist anywhere in
> the stage7 tree. The connection secret is configured via `HAUX_OBSERVER_CREDENTIAL`
> (or its per-assistant variant) only.

## 5. Verify

1. **Connections:** open Haux `/ops` (where connection administration lives) or
   `GET /v1/ops/connections` with the operator token — each registered connection
   should be listed.
2. **Live actors:** run a skill from an assistant, then open Haux `/watch` filtered
   to **agent**. Expected:
   - one agent actor **per assistant** (with per-assistant routing), e.g.
     `agent:Career Coach` and `agent:Songwriter` as distinct rows;
   - a **task** entry when the run starts and a **disclosure** entry when it
     completes or fails — skill and target names only, no prompt text;
   - aborting a gated run (one requiring confirmation before send) shows the actor
     as **waiting-for-you**.
3. **Restart coupling:** if actors do not appear, confirm the tool-executor was
   **restarted** after the env change (§4) and that `HAUX_OBSERVER_URL` includes the
   full `/v1/connections/<id>/hooks` path.

Common failure modes:

- `404 unknown_connection` on hook POST — the credential belongs to a different
  connection than the id in the URL; a connection key manages only its own connection.
- `422 invalid_ingress_event` — malformed envelope; nothing is created for that event.
- Two haux instances (compose + native) — the second web server takes :5174; make sure
  the URL and the embed origin (§6) point at the instance you registered against.

## 6. Embed the Watch in stage7 (the Haux tab)

Each assistant's EntityWorkspace page has a **Haux** tab that embeds the Haux Watch
client via Haux's EMBED protocol v1 in an iframe. Configure it with one frontend
variable:

```bash
# frontend environment (e.g. frontend/.env.local)
VITE_HAUX_ORIGIN=http://localhost:5173
```

Then restart the Vite dev server. The tab mounts an iframe at:

```
<VITE_HAUX_ORIGIN>/?embed=1&place=watch&hostOrigin=<stage7 origin>
```

The embed URL contract is fixed: `embed=1` selects the chrome-less embed entry,
`place=watch` opts into the aggregate Watch view, and `hostOrigin` tells Haux where
to address its postMessage replies (stage7's own origin, added automatically).

Panel states — all explicit, never a blank frame:

- **Unconfigured** — no `VITE_HAUX_ORIGIN` set: the tab explains what to set, with a
  pointer to this document.
- **Unavailable** — Haux did not signal ready within a 15 s watchdog (or the load
  failed): the tab says Haux isn't reachable at the configured origin, with a
  link-out to open Haux directly and a Retry button. Recovery is automatic once
  Haux is back and the tab is retried or remounted.
- **Connected** — the Watch renders in-frame (it may show Haux's own sign-in state
  first; see §7).

## 7. Embed authentication (phase 1)

Without an embed session the frame honestly renders **Haux's own sign-in state** —
the protocol-correct fallback. The RS256 token exchange (a `config.embed` JWKS at
connection registration plus a stage7 token-mint endpoint, so a logged-in stage7
user lands in Haux authenticated) is planned future work and is **not** required by
this runbook.

## 8. Deployed setups: the https-vs-localhost origin rule

Haux's origin validation accepts `http://localhost`, `127.0.0.1`, and `[::1]` freely,
but requires **https** for any other origin. Consequences:

- Local dev (http on localhost) works out of the box.
- A deployed **https** stage7 embedding an **http** (non-localhost) Haux will fail
  Haux's origin check — put Haux behind https, and register its exact https origin.
- When using the embed token exchange later, the connection's `config.embed.origins`
  must list stage7's exact https origin.

## 9. Hygiene notes

- Connection secrets live only in stage7's environment. This document and
  `.env.example` use placeholders only; never commit real tokens or connection keys.
- Observer logs carry ids and status codes only — never payloads or credentials.
- The stage7 files involved are `services/tool-executor/src/services/LifecycleObserver.ts`
  (sink routing), `frontend/src/panels/HauxPanel.tsx` + `frontend/src/panels/useHauxEmbed.ts`
  (the embed), and the env template. The Haux repository itself is unchanged by this
  integration.
