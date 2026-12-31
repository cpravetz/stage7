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
- Haux's agent screen and Setup list the assistant's canonical skills as
  **capabilities**. The Start screen offers human-readable actions with each
  skill's own input schema; it no longer asks people to choose a tool ID or
  complete an opaque input box.

No prompt text, skill input/output, or credentials ever leave stage7: hook payloads
carry ids, tool names, status, wait reason text, and timestamps only.

---

## 0. Ordering: Haux is optional until you want pushes

Stage7 builds and runs fine with **no Haux anywhere**: emission is best-effort and a
tenant with no configured Haux connection is simply disabled (no pushes, no errors).
Haux is only needed when you want live pushes to the Watch. So the practical order is:
bring stage7 up first, stand up Haux when you're ready to observe, mint an app token
from a Haux session (§3, a one-time step in Haux's UI), and paste it into the tenant's
**Settings → Haux Connection** card (§4).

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
  `STAGE7_URL`. The integration is runtime: the tenant enters the Haux origin in
  Settings and stage7 calls it directly. There is no origin allowlist, hosts-file
  entry, or environment-defined host list, and no rebuild when a new Haux server is
  used — stage7 may connect to any Haux server it can reach. For SaaS, use the
  provider's public HTTPS URL. If both run in Docker and Haux is not published, give
  stage7 a route to Haux (for example, attach it to the same network); that is a
  deployment topology decision, not per-connection configuration.

## 2. How identity works (read this first)

Haux administration is human-first: you sign in to Haux with a passkey and **mint an
app token from your logged-in session** — there is no operator environment variable
and no shared shell secret. Tokens carry the human who minted them (`createdBy:
human:<userId>`).

Haux stamps every ingested lifecycle event with identity from two places:

- The **connection** — one connection is one backend column. stage7 uses exactly one,
  named for the app.
- The envelope's **`actor {id, name}`** field (Haux wire v0.11) — one connection may
  carry many assistants; each event names the assistant that emitted it. The actor is
  stamped `agent:<id>` with `name` as the display name. An envelope without `actor`
  falls back to the connection-derived identity.

Per-assistant connections — one Haux connection per assistant, the pre-v0.11 topology —
are retired. Do not register them; the emission path reads only the tenant's stored
connection.

### 2.1 Backend-owned sign-in and sign-out (stage7)

Haux may frame each backend's own sign-in/sign-out pages instead of making the
person leave Haux. stage7 declares its pages in the Haux backend declaration
(`userAuth`): `<STAGE7_PUBLIC_ORIGIN>/login` and `<STAGE7_PUBLIC_ORIGIN>/logout`.
Both must share one absolute origin (https outside loopback). The default
`STAGE7_PUBLIC_ORIGIN` is `http://localhost:8080` (the dev origin); a deployment
sets it to its public https origin. The same value is used at registration and on
every declaration update, so an update cannot silently drop it.

The Haux connection itself (origin + hook URL + secret) is a tenant setting entered
in Settings → Haux Connection and stored in the tenant's settings document — it is
not an environment variable. `http` works for the connection origin in local dev
(`http://localhost:5173`); the https-outside-loopback rule is Haux's validation of
the auth page URLs (`userAuth`), not of the connection origin.

What this means in practice:

- The pages are dedicated and standalone. `/login` posts to stage7's auth service
  and keeps the stage7 session in this browser; when framed it does not navigate
  the frame into the app shell — it shows "Signed in" and offers **Open stage7**
  in a new tab. `/logout` shows an explicit **Sign out** action and clears the
  stage7 session only. Neither page redirects to Haux's origin, and Haux never
  collects, reads, or forwards a stage7 password or token.
- A Haux sign-out is not a stage7 sign-out: Haux does not imply that any backend
  session ended. Using the backend's `/logout` page is an explicit stage7
  sign-out and clears the stage7 token in that browser.
- Browser third-party storage/cookie rules still apply. A frame may not be able
  to share the stage7 token with a top-level tab; if so, sign in again there.
  Haux does not promise SSO or bypass these restrictions.
- Framing: the deployment must not send `X-Frame-Options: DENY` or a CSP
  `frame-ancestors 'none'` for these pages. Haux's frame allows forms, scripts
  and same-origin but no referrer. A frame load or `postMessage` is never proof
  of sign-in or sign-out.
- An invalid `STAGE7_PUBLIC_ORIGIN` is logged and falls back to the dev origin
  for the declared URLs; fix it rather than relying on the fallback in production.

#### Trusted backend user authentication

Backend sign-in is separate from the connection key and agent activity. The
tenant-specific declaration adds `?hauxTenant=<tenant>` to the login/logout URLs;
this is not a credential. A public, non-secret origin lookup lets the framed
page discover the configured Haux origin before the user signs in to stage7.
An old declaration without that parameter should be republished from Settings
if anonymous frames must work. Existing authenticated frames can use their
stage7 token's tenant.

The page sends `haux:backend-auth-ready` to that exact origin and accepts
`haux:backend-auth-binding` only from the parent window at that origin. The
binding is held in browser memory only while needed; it is never put in a
URL, logged, forwarded to an identity provider, or stored in browser storage.
The browser passes it only to stage7's authenticated server-side
`/api/tool-executor/haux/user-auth/session` or `/user-auth/logout` endpoint.
Those endpoints independently verify the stage7 bearer token with the auth
service and require that its tenant/user match the frame and the connection.
The browser never sends a trusted state to Haux or to these stage7 endpoints.

Only a verified stage7 login produces `signed-in`. The explicit logout action
produces `signed-out` for the frame's binding, and a top-level logout reports
all known bindings for that stage7 user; an expired stage7 session is also reported as
`signed-out` by the service while its binding is still valid. An opening frame
alone never reports sign-in. The tool-executor sends Haux
`POST /v1/connections/:id/user-auth/state` using the tenant's connection key
and the binding, never a stage7 password/token. Reports include `observedAt`;
`signed-in` expires after at most one hour, or sooner if the stage7 token
expires. The service refreshes signed-in reports while a frame is closed.
It renews still-valid bindings via `/v1/connections/:id/user-auth/binding/renew`
and retains the old binding until its own expiry. Bindings are stored privately
on the backend (directory mode `0700`, files `0600`) under
`HAUX_USER_AUTH_DIR` if set, otherwise under the assistant data root at
`haux-user-auth`; the Compose volume already persists that root. If all
bindings expire, the user must reopen the frame to obtain a new one.

The frame optionally notifies Haux with `haux:backend-auth-changed` after a
successful server-side report. Haux must read trusted HTTP state, never the
message's state field. The Haux-owned binding issuance, state read, presence
list's `userAuthState`, and manual browser-local “I'm already signed in”
indicator belong to Haux and are not implemented in stage7.

## 3. Mint the tenant's registration token, then register in Settings

The tenant's Haux credential is a **`hauxr_…` registration token** a logged-in Haux
user mints from Haux's **Operations** surface (`/ops` → tenant panel): sign in with a
passkey, pick the tenant, mint, and copy the token — it is **shown exactly once**.

There is no registration curl to run and no `HAUX_OPERATOR_TOKEN` to export: the
registration itself happens in stage7's **Settings → Haux Connection** card (§4),
which calls Haux's lifecycle routes with the pasted token. The minted hook secret is
stored vault-encrypted and never touches a shell or `.env`.

- **The `hauxr_…` token is shown exactly once.** If lost, mint a new one (old tokens
  revoke cleanly from the same panel).
- Re-registering the same `(tenant, displayName)` **upserts** — it overwrites the
  existing connection.
- Assistant display names on the Watch come from each assistant's registry manifest
  (`assistant.json`'s `name`), carried per-event by the emission path — no per-assistant
  registration step exists or is needed.

### 3.1 Skills and skill configuration

The registration and full declaration publish canonical skills as `capabilities`,
with stable IDs, names, descriptions, `enabled`, and a `settingsSchema` when safe
configuration fields exist. The same skills are published as `actions`, with their
human-readable names and action-specific `inputSchema`; `tools` remains a legacy
fallback list of those same canonical skills only. Lower-order tools stay internal.
Haux's Tools panel calls `tool.set` to toggle the selected skills; the equivalent
`capability.set` command accepts `{ capabilityId, enabled?,
settings? }`: stage7 validates the fields, persists the change per tenant and
assistant, and confirms the effective state. Disabled skills refuse Haux-started
runs; other runs are unaffected. Settings are merged as defaults on Haux-started
runs, and explicit action input wins. Existing `agent.update` settings remain
supported; capability-specific changes take precedence for the same setting.
The internal dispatch selector is labeled “Skill”; it is not a field people
should type. Domain identifiers (for example a profile or script) remain in
skill inputs when the skill genuinely requires them; stage7 labels them by their
human meaning rather than exposing raw keys like `profileId`.

Haux's configuration UI supports leaf settings (strings, numbers and booleans).
stage7 flattens safe nested configuration fields to dotted names and exposes
primitive arrays as comma-separated text; it reconstructs their original types
on execution. Secret-backed fields are not exposed as capability settings.
Job Search publishes `boardTokens.greenhouse`, `boardTokens.ashby` and
`boardTokens.lever`: these are **public board slugs**, not API credentials
(for example `stripe`, `ashby`, `leverdemo`). They are also available in the
career assistant's settings. The public APIs are probed automatically when no
slugs are pinned. Other configuration fields are published per capability, and
unsupported schema constructs are reported rather than silently stripped.

Foreign references are advertised on action fields through `x-haux-options`,
with `source`, stage7-relative `path`, `authentication: 'haux-binding'`,
and optional `filter`, `filterField` and `valueField`. `x-haux-user-input: true`
keeps the field available for manual entry when Haux cannot fetch options.
stage7 supplies `data.options` (`{ value, label, detail?, url? }`) from
`/api/tool-executor/haux/reference-data/:sourceId`. Haux must proxy that path
to the stage7 public origin (the origin of `userAuth.loginUrl`), authenticating
with the connection key and forwarding the signed-in backend binding as
`x-haux-binding`; send `?hauxTenant=<tenant>` from the declaration's auth URL,
and forward `filter`/`valueField` from the field. Never expose the connection
key to the browser or send stage7 bearer tokens to Haux. The endpoint only
returns the signed-in stage7 user's own data, including saved jobs and templates.
The current Haux StartForm recognizes only static option arrays, not this
dynamic descriptor, and does not render array fields as multiselects. Its
capability settings UI also renders only text/checkbox/number inputs. Haux needs
to implement descriptor fetching, dependent filters and array selects for these
fields; it must not fetch `/tools/reference-data` on its own origin. The older
stage7 `/api/tool-executor/tools/reference-data/:sourceId` route remains
available to the stage7 UI and returns the same `options` shape.

The full declaration is published at registration, restart and secret rotation;
to refresh an already-running installation, use **Settings → Haux Connection →
Republish skills**. It calls `POST /api/tool-executor/haux/connection/declaration`
without rotating the secret (`PUT /connection/agents` remains an alias).
Capability state is stored under
`HAUX_SETTINGS_DIR` (default `/tmp/stage7-haux-settings`); mount a durable path
if it must survive tool-executor restarts.
Haux accepts optional schedule instructions, but stage7 does not currently declare
or handle `schedule.set`; it does not advertise schedule configuration it cannot apply.

## 4. Configure stage7

There is one configuration path:

- **Tenant self-service:** a signed-in tenant registers, rotates, and removes their
  connection in stage7's **Settings → Haux Connection** card — no shell, no env vars.
  The card calls Haux's lifecycle routes with the tenant's **registration credential**
  (the `hauxr_…` token minted in Haux's UI, §3). The hook secret and the registration
  token are stored vault-encrypted (AES-256-GCM, tenant-scoped); the connection id,
  full hook URL, and the Haux origin live in the tenant's settings document. The
  **Open Haux** sidebar entry reads the origin from that document at runtime.

**Precedence: there is none to weigh.** The tenant's stored config is the only source.
No tenant connection configured → emission is disabled (a silent no-op — runs are
never affected); there is no environment-variable fallback to catch it. Two
deliberate degradation rules inside the tenant path:

- A configured tenant connection whose **vault secret cannot be read** (vault
  unreachable, secret missing) skips the push entirely — it never attempts an
  unauthenticated POST (tenant data must not leak to the hook host, and the
  deployment-wide default no longer exists). Still warn-and-skip: the run is never
  failed or delayed.
- The **register call can fail with `402 HAUX_PLAN_LIMIT`** — Haux's plan-cap refusal
  (D1), passed through with the plan state so the tenant sees "you hit your connection
  limit" instead of a generic upstream error.

Emission is best-effort by contract: a dropped push costs a warn line (ids only) and
**never fails a run** — and a failed tenant-config lookup (vault or artifacts
unreachable) degrades to disabled, never to an error.

### Where each value comes from

| Value | Who mints it | Where it lives | Who reads it |
|---|---|---|---|
| `hauxr_…` registration credential | Minted by a **logged-in Haux user** for the tenant (Haux's Operations panel, §3) | stage7 vault, tenant-scoped (`haux-registration-token`) | The Settings card's register/rotate/remove calls (server-side) |
| connection `secret` | Minted by the registration call itself — returns it in the `201`, **shown exactly once** | stage7 vault, tenant-scoped (`haux-hook-secret`) | tool-executor, per run (tenant config path) |
| connection id + full hook URL | Returned by the same registration call; the card assembles the URL | Tenant settings document (`haux/connection`) | tool-executor, per run; the Settings card's status view |
| Haux origin (tenant) | Entered by the tenant in the Settings card (validated: bare http/https origin, no path/query/fragment or credentials; no allowlist or host list) | Tenant settings document (`haux/connection`) | The Open-Haux sidebar link (runtime); lifecycle calls' origin |

Two distinctions worth being explicit about:

- **The hook URL is not the origin.** The hook URL is the server-side push target
**including the path** (`http://localhost:5173/v1/connections/<connectionId>/hooks`),
resolved per run from the tenant's settings document. The origin is the tenant-saved
deployment base used for the Open Haux sidebar link and the lifecycle calls. They
happen to share a host in dev; they are different surfaces.
- **The connection secret is a per-connection key, not a global Haux key.** It works
only for the `connectionId` in its URL — a mismatched pair gets `404 unknown_connection`
(§5). There is no global stage7↔Haux credential.

> **Tenant self-service flow.** A signed-in tenant opens **Settings → Haux
> Connection**, pastes the `hauxr_…` registration credential minted from a Haux
> session (§3), enters the Haux origin, and registers. The card shows the minted
> hook secret exactly once; afterwards the card shows the connection id, hook URL, and
> origin, with **Rotate secret** (Haux honors the previous secret for a short grace
> window) and **Remove connection** (revokes the key — pushes stop and the backend
> leaves the Watch immediately; the connection's record stays on Haux so its past
> events stay attributable). Re-registering after removal restores the connection.
> **Rotate secret** restarts the Haux channel with the new secret and republishes the
> full declaration (including the sign-in/logout pages) before the channel reconnects,
> so a rotated key takes effect without a restart.

> **Retired variables.** The environment-variable configuration (the hook pair
> the tool-executor once read, the frontend build-time origin define, and the
> operator-shell token the registration curl used) is gone — no stage7 service or
> frontend code reads any of them; the tenant's Settings connection is the only
> configuration surface. The former observer variables and their per-assistant
> variants were retired earlier. Remove all of them from deployment env when you
> upgrade; setting them has no effect. The one Haux-related deployment variable
> is `STAGE7_PUBLIC_ORIGIN` (§2.1): it only names the public origin for the auth
> pages Haux may frame, not a connection credential.

## 5. Verify

1. **Connection:** open stage7's **Settings → Haux Connection** card — it should show
   the configured connection id, hook URL, and origin (secret never re-shown); Haux's
   `/ops` connection list (signed in) shows the matching `stage7` connection.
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
4. **If actors do not appear**, check in order: the tenant's connection is configured
   in **Settings → Haux Connection** (the settings document's hook URL must include
   the `/v1/connections/<id>/hooks` path); the connection is registered on the same
   haux stack the Watch reads; something signaled within haux's 3-hour listing window
   (silence honestly drops agents).

Common failure modes:

- `404 unknown_connection` on hook POST — the stored hook secret belongs to a different
  connection than the id in the stored URL (re-register in Settings to realign the
  pair); a connection key manages only its own connection.
- `422 invalid_hook_envelope` — malformed envelope (e.g. a bad `occurredAt`); nothing is
  created for that event.
- Two haux instances (compose + native) — the second web server takes :5174; make sure
  the configured origin and hook URL point at the instance you registered against.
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
Connection) — and that is the only source; there is no build-time fallback.

- **No connection configured** (the tenant has not saved one in Settings):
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
the connection and the artifacts/engagements its pushes auto-created. Sign in to Haux
with a passkey and work from `/ops` (the demo scripts no longer accept an exported
token; if a script must run against a disposable stack, mint its registration token
from a session in that stack's UI):

```bash
# 1. Find the demo connections — from Haux /ops (signed in), or with a session cookie:
curl -s http://localhost:8787/v1/ops/connections \
  | python3 -c "import json,sys; [print(c['connectionId'], c['displayName']) for c in json.load(sys.stdin)['connections'] if c['displayName'].startswith('demo-')]"

# 2. Revoke/delete each demo connection from /ops (its presence entries stop
#    rendering once outside the listing window; the row itself is the durable record)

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
  resolution (settings document + vault secret — the only source; OD-54 D2,
  env fallback removed OD-55 D6).
- `services/tool-executor/src/haux/hook-envelope.ts` — the envelope contract (pure).
- `services/tool-executor/src/haux/assistant-names.ts` — per-assistant display names
  from the on-disk registry manifests.
- `services/tool-executor/src/haux/adapter.ts` — builds the published
  declaration, including the `userAuth` login/logout URLs from
  `STAGE7_PUBLIC_ORIGIN`, and handles skill configuration commands.
- `services/tool-executor/src/haux/agent-declarations.ts` and
  `services/tool-executor/src/haux/skill-contract.ts` — discover canonical skills
  and translate their authored inputs and safe configuration for Haux.
- `services/tool-executor/src/haux/assistant-settings-store.ts` — persists
  tenant/assistant/capability configuration independently of legacy agent settings.
- `services/tool-executor/src/routes/haux-connection.ts` — the tenant-scoped
  register/rotate/remove API and the declaration publish (OD-54 D2). Registration
  carries the agent list and `userAuth`; the full declaration (coverage,
  connectionCommands, `userAuth`) is then published to Haux's
  `POST /v1/connections/:id/declaration`, and updates use that same endpoint.
- `frontend/src/pages/Login.tsx` — the standalone sign-in page; framed it stays
  on the sign-in page and offers the app in a new tab instead of navigating the
  frame into the app shell.
- `frontend/src/pages/Logout.tsx` — the backend-owned sign-out surface Haux may
  frame; an explicit action clears the stage7 session only, with no redirect to
  Haux's origin.
- `frontend/src/components/HauxConnectionCard.tsx` — the Settings card (register,
  rotate, remove; secret shown once; OD-54 D2).
- `frontend/src/components/OpenHauxNavItem.tsx` + `frontend/src/lib/hauxOrigin.ts` —
  the global entry point (tenant runtime origin — the only source).

The Haux repository itself is unchanged by this integration (its lifecycle routes are
consumed, not redefined; the `hauxr_` registration credential they accept is D1).
