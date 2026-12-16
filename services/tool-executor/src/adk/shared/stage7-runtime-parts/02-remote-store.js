/* global path, crypto, GLOBAL_STORE_DIR, SYSTEM_USER_ID, REMOTE_TIMEOUT_MS */

/**
 * The base URL of the skill-store API this run mirrors saves to (OD-25 D5
 * fix 2), resolved once per context creation like `currentRunUserId`.
 *
 * The API is mounted at `/api/skill-store` on the tool-executor service
 * (src/index.ts) — the address skill processes have always been told to use —
 * so the mirror targets that mount: `STAGE7_SKILL_STORE_URL` as the explicit
 * override, `TOOL_EXECUTOR_URL` when set (compose sets it to the executor
 * service itself), and — for an executor child whose environment omitted
 * `TOOL_EXECUTOR_URL` — the executor's own listener, which the child shares a
 * container with and whose `PORT` it inherited. That last resort replaced the
 * historical `${ARTIFACTS_URL}/api/skill-store` target: the artifacts service
 * mounts only `/api/artifacts/*`, so that fallback was a route that could not
 * exist, and a deployment missing `TOOL_EXECUTOR_URL` saw every mirror land
 * 404 ("remote mirror failed with status 404") while the local file looked
 * saved. A runtime with no executor endpoint at all (no `TOOL_EXECUTOR_URL`,
 * no `PORT` — a standalone run) mirrors nowhere: the local file is the whole
 * store, as documented at `remoteCall`.
 */
let currentStoreBase = null;

function skillStoreMirrorBase() {
  if (currentStoreBase) return currentStoreBase;
  const env = (typeof process !== "undefined" && process.env) || {};
  const explicit = env.STAGE7_SKILL_STORE_URL;
  if (explicit) return explicit.replace(/\/+$/, "");
  const executorBase = env.TOOL_EXECUTOR_URL;
  if (executorBase) return executorBase.replace(/\/+$/, "") + "/api/skill-store";
  if (!env.PORT) return "";
  return `http://127.0.0.1:${env.PORT}/api/skill-store`;
}

/** Tokens mint for 1h; re-mint at 50 minutes to stay clear of the expiry. */
var SERVICE_TOKEN_TTL_MS = 50 * 60 * 1000;
var cachedServiceToken = null;
var cachedServiceTokenAt = 0;

/** Host parity with utils/serviceToken.ts: the deterministic derived key. */
function derivedServiceApiKey(jwtSecret, serviceId) {
  return crypto
    .createHmac("sha256", jwtSecret)
    .update("stage7-service:" + serviceId)
    .digest("hex")
    .slice(0, 32);
}

/**
 * A bearer credential for ownerless mirror calls (mirror-401 fix).
 *
 * A run with a user identifies its mirror calls with the `x-stage7-user-id`
 * header, and the skill-store API scopes them to that user. An ownerless run —
 * a scheduled tick or an event dispatch that carried no user — used to send
 * nothing at all, and the API refuses anonymous requests, so every ownerless
 * store write was marked `ok:false` with "remote mirror failed with status
 * 401" even though the local file landed. Ownerless runs now mint a service
 * token the same way the host does (derived key, no new configuration) and
 * present it: the API verifies it against the auth service and acts on the
 * deployment-scoped store, which is exactly the scope an ownerless run's
 * local files live in.
 *
 * A run with a user never mints — its header is the fact the API prefers.
 * When no token can be minted (no JWT_SECRET, auth service unreachable) the
 * mirror proceeds unauthenticated and the write-log records the honest 401:
 * degraded, never lied about.
 */
function serviceAuthToken() {
  const env =
    (typeof process !== "undefined" && process.env) || {};
  if (currentRunUserId) return Promise.resolve(null);
  if (
    cachedServiceToken &&
    Date.now() - cachedServiceTokenAt < SERVICE_TOKEN_TTL_MS
  ) {
    return Promise.resolve(cachedServiceToken);
  }
  const serviceId = env.TOOL_EXECUTOR_SERVICE_ID || "tool-executor";
  const apiKey =
    env.TOOL_EXECUTOR_SERVICE_API_KEY ||
    (env.JWT_SECRET
      ? derivedServiceApiKey(env.JWT_SECRET, serviceId)
      : null);
  if (!apiKey) return Promise.resolve(null);
  const base = (env.AUTH_URL || "http://auth:4300").replace(/\/+$/, "");
  return fetch(base + "/api/auth/service/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ serviceId: serviceId, apiKey: apiKey }),
  })
    .then(function (res) {
      return res && res.ok ? res.json() : null;
    })
    .then(function (parsed) {
      const token = parsed && typeof parsed.token === "string" ? parsed.token : null;
      if (token) {
        cachedServiceToken = token;
        cachedServiceTokenAt = Date.now();
      }
      return token;
    })
    .catch(function () {
      return null;
    });
}

function collectionFromKey(key) {
  // The remote skill-store already distinguishes keys from keys; the collection
  // segment only matters for the event log, which is derived host-side.
  return "assistant";
}

/**
 * The run's user (OD-25 D1/D2), set by `createRuntimeContext` and forwarded on
 * every skill-store request so the API scopes Mongo documents and its local
 * mirror to the same user whose home root the host injected. A skill process
 * has exactly one run context, so a module-level value cannot leak across
 * identities.
 */
/**
 * The shared-store directory this run may touch (OD-25 D5 fix 1).
 *
 * Every global-store read and write goes through this: a run with a user
 * stays inside `users/<userId>`, an ownerless run inside `users/_system`.
 * Before the fix the whole root was shared, so one user's cold read (the
 * domain-dir miss falling back to the global copy) surfaced another user's
 * flat-key records (`templates`) and their save reconciled them in.
 *
 * Legacy layout: files a pre-fix runtime synced to the root top level are
 * outside every run's scope, so no run reads them back — old cross-user
 * copies stop leaking the first time each user's own segment is written.
 * The `_legacy` bucket only receives writes from a run whose user id is
 * unusable as a path segment (it collapses there rather than escaping).
 */
function userStoreDir(userId) {
  const safe = String(userId).replace(/[^A-Za-z0-9._-]/g, "_");
  if (!safe || /^\.+$/.test(safe)) return path.join(GLOBAL_STORE_DIR, "users", "_legacy");
  return path.join(GLOBAL_STORE_DIR, "users", safe);
}

/** Global-store path for one key, inside this run's own scope. */
function userStorePath(key, userId) {
  return path.join(userStoreDir(userId || SYSTEM_USER_ID), `${key}.json`);
}

let currentRunUserId = null;

/**
 * The tenant the current run belongs to. Forwarded on remote skill-store calls
 * so the API scopes the mirrored record to the same tenant as the run
 * (multi-tenancy). Null for an ownerless run with no tenant — those keep the
 * deployment-scoped store their local files live in.
 */
let currentRunTenantId = null;

/**
 * Fire-and-forget remote call against the artifacts skill-store API.
 *
 * Never rejects: persistence is an optimization layered on top of the local
 * file write, so an unreachable artifacts service must not fail the skill. The
 * request is left in flight on purpose - an un-awaited fetch keeps the Node
 * event loop alive, so the spawned skill process waits for it to settle instead
 * of exiting mid-write.
 */
function remoteCall(method, key, body) {
  if (!skillStoreMirrorBase()) return Promise.resolve(null);
  return skillStoreRequest(method, key, body);
}

/**
 * Awaitable remote call, used by the per-document write path where the result
 * decides whether the write was accepted or reconciled.
 */
async function skillStoreRequest(method, key, body) {
  const base = skillStoreMirrorBase();
  if (!base) return null;
  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS * 3)
    : null;
  try {
    // A run with a user identifies by header; an ownerless run presents the
    // service token it minted (see serviceAuthToken) so the API does not
    // refuse the mirror as anonymous.
    const authToken = currentRunUserId ? null : await serviceAuthToken();
    const res = await fetch(
      `${base}/${encodeURIComponent(collectionFromKey(key))}/${encodeURIComponent(key)}`,
      {
        method,
        headers: {
          "Content-Type": "application/json",
          // Scope the remote mirror to the run's user (OD-25 D2) and tenant.
          ...(currentRunUserId ? { "x-stage7-user-id": currentRunUserId } : {}),
          ...(currentRunTenantId ? { "x-stage7-tenant-id": currentRunTenantId } : {}),
          ...(authToken ? { Authorization: "Bearer " + authToken } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller ? controller.signal : undefined,
      },
    );
    if (!res || !res.ok) {
      return { ok: false, status: res ? res.status : 0, body: null };
    }
    const parsed = await res.json().catch(() => null);
    return { ok: true, status: res.status, body: parsed };
  } catch (e) {
    return { ok: false, status: 0, body: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
