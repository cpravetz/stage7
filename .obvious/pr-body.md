## Why

OD-39 D1. stage7's career and songwriter assistants halt on consequential sends (`confirmBeforeSend`) and wait in the tool-executor approval queue — a gate that today has no review surface in stage7's UX. AUX exists to be that surface: this PR adds the AUX review tab so those gates become visible, decidable, and (with the upcoming poller/executor, D2–D3) executable from the AUX canvas.

## What changed

- **AUX tab in EntityWorkspace**, gated to assistant ids `career` | `songwriter` only (`frontend/src/pages/EntityWorkspace/index.tsx`, `TabKey` in `assistantViewStore.ts`). Assistants pruned by the `STAGE7_ASSISTANTS` build arg or any other id render no tab and no crash.
- **Embedded AUX canvas** at `{AUX_BASE_URL}/?artifact=artifact-career|artifact-songwriter` (the AUX deep-link convention), plus a **pop-out link** opening the same URL in a new tab.
- **Graceful degradation (R7):** the tab probes AUX availability through the gateway and renders "AUX is unavailable — review queue offline." with a Retry button on probe failure — probe failure is never a blank iframe.
- **Gateway probe route** `GET /api/gateway/aux/health` (`services/gateway/src/routes/aux.ts`): backend reachability check to AUX on `mcs_network` via `AUX_PROBE_URL` (default `http://aux-web:5173`), because cross-origin iframe load failures are opaque to the browser.
- **Runtime config (R8):** `AUX_BASE_URL` is resolved at runtime, not baked into the bundle — the frontend container's entrypoint (`frontend/docker-entrypoint.sh`) writes the nginx-served `/config.json` from the `AUX_BASE_URL` env var at container start; the SPA fetches it (falling back to `http://localhost:5173` when absent).
- **Env discipline:** `AUX_BASE_URL`, `AUX_PROBE_URL`, `AUX_PROBE_TIMEOUT_MS` added to `.env.example` and documented in `env.summary` (frontend and gateway sections).

Out of scope (later deliverables): the data path that pushes stage7 gates into AUX (D2), broker execution (D3), and the compose wiring that deploys AUX on `mcs_network` (D4). Until D4, the probe reports AUX unreachable and the tab shows the degraded state — which is the intended honest behavior.

## Tradeoffs

- **Iframe embed with pop-out** (spec Decision 1) over a full reverse-proxy of AUX through stage7's nginx: the AUX origin stays self-contained (zero CORS changes, zero AUX-server changes); the pop-out covers evaluator preference for the standalone canvas. Reverses if deployment topology ever demands AUX under the stage7 origin.
- **Backend probe over client-side reachability tricks:** an opaque cross-origin fetch cannot distinguish "down" from "hung"; the gateway, sitting on `mcs_network`, can. Cost: one more gateway route and two env vars.
- **Entrypoint-generated `/config.json`** over an nginx template with `envsubst`: plain shell, no extra package, and the file regenerates on every container start so env changes need only a restart, not a rebuild.
- **Known gap (documented in the spec):** no per-user attribution and network-locality access control on the AUX side — unchanged by this PR; the tab adds no credentials across the boundary.

## Verification

Local ladder on this head (`2e76adc`), run in the repo sandbox:

- `npm run build` — green (all workspaces, dependency-ordered).
- `npm run lint` — 165 pre-existing errors on `main`, unchanged by this diff (gateway is outside lint scope; no new lint findings in touched files).
- `jest` full suite (with bubblewrap installed) — **202 suites passed, 3698 tests passed**, 7 skipped, 0 failed (one transient unrelated flake on the first run; clean on re-run).
- New gateway jest suite `aux-probe.test.ts`: reachable / unreachable / non-ok response / timeout / env-default fallbacks — 6 tests, green.
- New frontend vitest suites: AUX tab gating (renders for exactly career/songwriter; absent for others), iframe src from runtime `/config.json` (not build time), degraded state on probe failure, recovery via Retry — 15 tests, green. Full frontend suite: **32 files, 266 tests, all passing**.
- All 10 service health endpoints `{"status":"ok"}` with the restarted gateway serving the new probe route; login + artifacts CRUD exercised via the gateway.
- Live probe check: `GET /api/gateway/aux/health` returns `{"aux":{"status":"unreachable",...}}` with AUX not yet deployed (D4) — the route works end to end.

Visual evidence (dogfooded with agent-browser against this head, submitted via `obvious autobuild upload` before merge):

- tc-1: AUX tab visible for career (before) and the embedded AUX canvas deep-linked to `artifact-career` with pop-out (after).
- tc-2: no AUX tab for a non-gated assistant (analytics).
- tc-3: AUX tab renders for songwriter, deep-linked to `artifact-songwriter`.
- tc-4: degraded state with AUX down (before), recovery to the embedded canvas after Retry (after), plus a WebM of the full degradation/recovery interaction.

Human author: Chris Pravetz (chris@krezzo.com)

🔗 [Obvious Project](https://app.obvious.ai/p/aux-agent-human-interface-EWifJ8C5) · 🧵 [Obvious Thread](https://app.obvious.ai/p/aux-agent-human-interface-EWifJ8C5?thread=th_tfn4rSch) · 🔀 [Obvious PR Artifact](https://app.obvious.ai/prs?prRef=design-aux-v06-architecture-from-charter-stage7-ev-task:todo_5PVwCZvF)
