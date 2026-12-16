/**
 * GENERATED FILE - do not edit directly.
 *
 * Assembled from stage7-runtime-parts/ by this script. CodeExecutor copies
 * this single file verbatim into every JavaScript sandbox (skills load it
 * with require('./stage7-runtime')), so the parts must be concatenated into
 * one CommonJS module: they share this file's module scope and its mutable
 * run state. To change the runtime, edit a part file and re-run:
 *   node services/tool-executor/src/adk/shared/stage7-runtime-assemble.js
 *   node services/tool-executor/src/adk/shared/stage7-runtime-assemble.js --check
 */
/**
 * Stage7 Shared JS Runtime for Code Skills.
 *
 * Plain CommonJS twin of `stage7-runtime.ts`. CodeExecutor copies THIS file
 * verbatim into the sandbox as `${sandboxDir}/stage7-runtime.js`; the generated
 * skill script lives at `${sandboxDir}/main.js`, so it pulls the runtime in
 * with `require('./stage7-runtime')`.
 *
 * It must stay free of ES module syntax and type annotations: Node parses it
 * directly in CommonJS mode, with no build step in between.
 *
 * Globals injected by CodeExecutor into the sandbox:
 * - __tool_input: the tool's input object
 * - __execute_tool: callback for delegating to other tools
 * - process.env.ARTIFACTS_URL: artifacts service URL (optional)
 * - (process.env.ASSISTANT_HOME || process.env[persistenceEnvVar]) (e.g. ASSISTANT_HOME, STORAGE_DIR): local persistence dir
 *
 * `ctx` is built here, once, and that is the point. `src/adk/context.ts` is the
 * typed description of this object for readers; a second implementation there
 * was never reachable from a running sandbox, so anything added to it (hydration,
 * the llm/knowledge/chat/tools ports) had no effect on the code Skills actually
 * execute. If you change the surface, change it here.
 *
 * Context options the factory passes in (all optional; every port degrades to an
 * honest, user-safe failure rather than throwing a TypeError from inside a skill):
 *
 *   persistenceEnvVar  store directory selector
 *   config             merged configuration
 *   credentials        decrypted secrets
 *   schemaVersion      the Skill's declared record version (defaults to 1)
 *   hydration          { collectionName: adapter[] } adapter chains, gathered by bootstrap.ts
 *   executionId        this run's id
 *   loop               { origin, depth, maxDepth } cross-tick event-loop marker
 *   endpoints          { brainUrl, workerUrl, toolExecutorUrl } for llm/knowledge/chat
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

/**
 * Fallback directory for the inter-skill collection store when no env dir is
 * set. The shared store is a mirror of each user's domain-dir data (OD-25 D2),
 * so its layout is per user: `users/<userId>/<key>.json`, with ownerless
 * data at the top level. `userStoreDir()` scopes every read and write; the
 * raw path is only ever the root those segments live under.
 */
const GLOBAL_STORE_DIR =
  (typeof process !== "undefined" && process.env && process.env.STAGE7_GLOBAL_STORE_DIR) ||
  "/tmp/stage7-store";
/** The owner bucket for a run with no user (ownerless / identity-less runs). */
const SYSTEM_USER_ID = "_system";
/** Compose default: rides the volume mounted at /var/lib/stage7/tool-executor. */
const COMPOSE_ASSISTANT_HOME = "/var/lib/stage7/tool-executor/assistant-home";
/** Last-resort fallback for ephemeral runs; never the intended default. */
const TMP_ASSISTANT_HOME = "/tmp/stage7";

/**
 * The unset-env default, mirroring the host resolver
 * (tool-executor src/utils/persistenceRoot.ts): the compose volume path inside
 * a container, ~/.stage7/assistant-home natively (process.env.HOME first —
 * os.homedir() can ignore a pinned HOME), /tmp only as a last resort.
 */
function defaultAssistantHome() {
  try {
    if (fs.existsSync("/.dockerenv")) return COMPOSE_ASSISTANT_HOME;
    const home =
      (typeof process !== "undefined" && process.env && process.env.HOME) ||
      (typeof os !== "undefined" && os.homedir && os.homedir());
    return home ? path.join(home, ".stage7", "assistant-home") : TMP_ASSISTANT_HOME;
  } catch {
    return TMP_ASSISTANT_HOME;
  }
}

/** Sentinel for "the legacy key has no store", so a default of [] stays distinguishable. */
const MIGRATION_ABSENT = {};
/** Remote skill-store calls are best-effort; never let them stall a skill past this. */
const REMOTE_TIMEOUT_MS = 2000;
/** Minimum spacing of mirror-repair attempts per key, so repeated loads cost one remote read. */
const REPAIR_MIN_INTERVAL_MS = 30000;
/**
 * The active context's mirror-repair, set at context creation and called by
 * {@link mirrorRemoteOutcome} when the store reports a 409 — the one signal
 * that the two copies of a key have diverged and the local file is the stale
 * one. Module-scoped because mirrorRemoteOutcome is.
 */
let mirrorRepair = null;
/** LLM completions are long; the port waits as long as the skill budget allows. */
const LLM_TIMEOUT_MS = Number(process.env.STAGE7_LLM_TIMEOUT_MS) || 120000;

/**
 * `ASSISTANT_HOME` maps to the shared assistant collection. Used as the Mongo-backed
 * collection name on the artifacts service so each domain gets its own bucket.
 */
function deriveCollection(persistenceEnvVar) {
  return "assistant";
}

/**
 * Sidecar name the Skill process writes its store-write log to, read back by the
 * executor once the process closes. Duplicated from src/adk/events.ts rather than
 * imported: this file is hand-written CommonJS, loaded by spawned Node processes
 * that cannot resolve a TypeScript module, so it shares no imports with the ADK.
 */
const STORE_WRITE_LOG = ".stage7-store-writes.json";
/**
 * Sidecar name for this run's dispatch-chain marker (§8.5). Written once at
 * context creation, read back by the executor, and attached to every event the
 * run announces so a cross-tick re-fire can be attributed to its chain.
 */
const LOOP_MARKER = ".stage7-loop.json";

/**
 * Every store write this process made, for the executor to turn into events once
 * the run is known to have succeeded.
 *
 * Module-scoped on purpose: a code Skill runs in its own spawned process, so this
 * array's lifetime is exactly one run's and it cannot leak between runs. The
 * executor still discards it on failure.
 */
const writeLog = [];

/** Whether the key already exists, so a save can be told apart from a create. */
function existedBefore(filePaths) {
  return filePaths.some(function (filePath) {
    try {
      return fs.existsSync(filePath);
    } catch (e) {
      return false;
    }
  });
}

/**
 * Write the log to the sidecar the executor reads after the process closes.
 *
 * Synchronous on purpose: it runs on `exit`, which permits only sync work, and on
 * the write path, which cannot await without making `save` async for ~60 call sites.
 */
function flushWriteLog() {
  const dir = process.env.STAGE7_SANDBOX_DIR || "";
  if (!dir) return;
  try {
    fs.writeFileSync(
      path.join(dir, STORE_WRITE_LOG),
      JSON.stringify(writeLog),
      "utf8",
    );
  } catch (e) {
    // Best effort: a missing log costs the run its derived events, never its result.
  }
}

function recordWrite(key, existed, outcome) {
  // After the attempt, not before (OD-25 D4): the entry carries what actually
  // happened — `ok: false` with the reason when the write was swallowed — so a
  // log entry is evidence, not intent.
  const entry = {
    key: key,
    operation: existed ? "updated" : "created",
    ok: !outcome || outcome.ok !== false,
  };
  if (outcome && outcome.error) entry.error = outcome.error;
  writeLog.push(entry);
  // Also flushed per write rather than only on exit: a Skill that calls
  // `process.exit()` from inside a handler skips the `exit` handler, and a run that
  // wrote real data would then be announced as having written none.
  flushWriteLog();
}

/**
 * Fold a remote-mirror outcome into the write-log entry it belongs to (OD-25 D4).
 *
 * Only a failure is folded in — a mirror success changes nothing the entry does
 * not already say, and a mirror success must never upgrade a local failure to
 * `ok: true`. The last matching entry wins because a run may write the same
 * key twice; a retried write's earlier entry describes the earlier attempt.
 */
function markWriteOutcome(key, operation, ok, error) {
  for (let i = writeLog.length - 1; i >= 0; i--) {
    const entry = writeLog[i];
    if (entry.key !== key || entry.operation !== operation) continue;
    if (!ok && entry.ok !== false) {
      entry.ok = false;
      entry.error = error;
    }
    break;
  }
  // Flushed here so the sidecar carries the mirror outcome even when the run
  // exits right after the in-flight request settles.
  flushWriteLog();
}

/**
 * Mirror one save/put/update/delete to the remote skill-store and record how it
 * went (OD-25 D4).
 *
 * The mirror is still not awaited by the write itself — `save` is sync by
 * contract — but the result is no longer dropped: the fire-and-forget fetch
 * keeps the event loop alive, so the `.then` below always runs before exit, and
 * it marks the key's write-log entry `ok: false` with the status when the remote
 * copy did not land. An unreachable or rejecting artifacts service records the
 * same way, with a status-less reason.
 */
function mirrorRemoteOutcome(key, operation, pending) {
  void pending.then(function (res) {
    if (!res) return; // No artifacts service configured: the local file is the whole store.
    if (!res.ok) {
      // A 409 means the remote rejected this mirror because its copy had moved
      // on — the local file was already written, so the two copies of the key
      // have diverged and the local one is the stale one. Kick the repair so
      // the divergence is healed at the point it happens instead of waiting
      // for the next load to discover it (audit 2 F1).
      if (res.status === 409 && mirrorRepair) {
        void mirrorRepair(key, true);
      }
      markWriteOutcome(
        key,
        operation,
        false,
        res.status
          ? `remote mirror failed with status ${res.status}`
          : "remote mirror unreachable",
      );
      return;
    }
    if (res.body && res.body.persisted === false) {
      // The skill-store API mirrored locally but could not persist to Mongo —
      // its `persisted` flag is the only honest account of that (OD-25 D4).
      markWriteOutcome(
        key,
        operation,
        false,
        `remote mirror not persisted to Mongo (status ${res.status})`,
      );
    }
  });
}
/**
 * Record the dispatch chain this run belongs to, for the executor to read back
 * after the process closes (§8.5).
 *
 * Best effort like the write log: losing the marker makes a re-fire look like a
 * fresh run, which the scheduler then treats conservatively, so a failure here
 * degrades rather than breaks.
 */
function writeLoopMarker(marker) {
  const dir = process.env.STAGE7_SANDBOX_DIR || "";
  if (!dir) return;
  try {
    fs.writeFileSync(
      path.join(dir, LOOP_MARKER),
      JSON.stringify(marker),
      "utf8",
    );
  } catch (e) {
    // Best effort
  }
}

if (typeof process !== "undefined" && typeof process.on === "function") {
  process.on("exit", flushWriteLog);
}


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


/* ------------------------------------------------------------------------- */
/* Store concurrency (ADK_DEVELOPER_GUIDE.md §4.3)                           */
/* ------------------------------------------------------------------------- */

/** A stable identity for a record: the id a handler would key it by. */
function recordId(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  for (const field of ["id", "_id", "key"]) {
    if (typeof doc[field] === "string" && doc[field]) return doc[field];
    if (typeof doc[field] === "number") return String(doc[field]);
  }
  return null;
}

/** Content hash of a record's data, so an unchanged record is not rewritten. */
function recordHash(doc) {
  const copy = {};
  for (const k of Object.keys(doc || {})) {
    if (k === "_rev" || k === "_updatedAt") continue;
    copy[k] = doc[k];
  }
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(copy))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Raised when a per-record write loses an optimistic-concurrency check.
 *
 * Deliberately a distinct error shape rather than a silent last-write-wins: the
 * handler can `load` the collection again and decide, and §9 routes the failure
 * to the escalation card where the user sees a conflict instead of silent data
 * loss. `store.save` does NOT throw this — it reconciles server-side (§4.3).
 */
function storeConflict(collection, id, expectedRev, actualRev) {
  const err = new Error(
    `Store conflict on "${collection}" record "${id}": expected _rev ${expectedRev}, found ${actualRev === undefined ? "none" : actualRev}. ` +
      "Reload the collection with ctx.store.load() and re-apply the change.",
  );
  err.name = "StoreConflictError";
  err.code = "STORE_CONFLICT";
  err.collection = collection;
  err.recordId = id;
  err.expectedRev = expectedRev;
  err.actualRev = actualRev;
  return err;
}

/* ------------------------------------------------------------------------- */
/* Hydration (§5)                                                            */
/* ------------------------------------------------------------------------- */

/** Reads the stored version of a document; an unstamped document is v1. */
function readSchemaVersion(doc) {
  const raw = doc && doc._schemaVersion;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 1;
}

/**
 * Brings one stored document up to `currentVersion` in memory.
 *
 * Never writes back: the transform is lazy, so an older record is upgraded each
 * time it is read and storage only changes when a Skill saves it. A document at
 * or above `currentVersion` is returned untouched, so a rolled-back blueprint
 * cannot corrupt records written by a newer one.
 */
function hydrateDocument(doc, adapters, currentVersion) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return doc;
  const from = readSchemaVersion(doc);
  if (
    !Array.isArray(adapters) ||
    adapters.length === 0 ||
    from >= currentVersion
  )
    return doc;

  let current = Object.assign({}, doc);
  let version = from;
  for (const adapter of adapters) {
    if (!adapter || typeof adapter.upgrade !== "function") continue;
    if (adapter.toVersion <= version) continue;
    if (adapter.toVersion > currentVersion) break;
    current = adapter.upgrade(current) || current;
    version = adapter.toVersion;
  }
  current._schemaVersion = version;
  return current;
}

function stampForWrite(doc, schemaVersion) {
  const source =
    doc && typeof doc === "object" && !Array.isArray(doc)
      ? doc
      : { value: doc };
  // A revision must depend on when the write happened, not only on what it
  // writes. Hashing content alone is not enough: a write that happens to carry
  // the same content as the one it replaces would produce the same `_rev`, and a
  // caller holding either copy would then believe it still held the current
  // record. Time plus a random segment makes every write a distinct revision, so
  // a stale `_rev` is always detectably stale.
  const stamped = Object.assign({}, source, {
    _schemaVersion: schemaVersion,
    _updatedAt: new Date().toISOString(),
    _rev:
      schemaVersion +
      "-" +
      recordHash(source) +
      "-" +
      Date.now().toString(36) +
      "-" +
      crypto.randomUUID().slice(0, 8),
  });
  return stamped;
}

/**
 * Merge a whole collection into the current one by record id (§4.3).
 *
 * `save(key, array)` is the API ~60 handlers were written against, and
 * "replace the collection" is what it looked like it meant. Under concurrent
 * user / scheduled / event runs that lost every record another run had added.
 * The array is therefore a projection of the records the caller owns: records
 * it names are upserted, records it does not name are left alone, and nothing
 * is pruned. Deletion is `remove` or `delete`, which is what "these are gone"
 * looks like when it is said on purpose.
 */
function reconcile(collection, incoming, current) {
  const merged = new Map();
  const currentDocs = Array.isArray(current) ? current : [];
  for (const doc of currentDocs) {
    const id = recordId(doc);
    if (id) merged.set(id, doc);
  }
  const owned = new Set();
  const incomingDocs = Array.isArray(incoming) ? incoming : [];
  for (const doc of incomingDocs) {
    const id = recordId(doc);
    if (!id) {
      // A record with no identity cannot be reconciled; keep it addressable by a
      // generated id rather than dropping data the caller asked to persist.
      const generated = "anon-" + crypto.randomUUID();
      merged.set(generated, Object.assign({ id: generated }, doc));
      continue;
    }
    const existing = merged.get(id);
    // A conflict is only possible when the caller saw a `_rev`. Without one it
    // never read the record, so there is nothing to have been inconsistent with.
    const expected = doc._rev;
    if (
      existing &&
      expected &&
      existing._rev &&
      existing._rev !== expected &&
      recordHash(existing) !== recordHash(doc)
    ) {
      throw storeConflict(collection, id, expected, existing._rev);
    }
    merged.set(id, existing ? Object.assign({}, existing, doc) : doc);
    owned.add(id);
  }
  return { records: Array.from(merged.values()), owned: owned };
}

/**
 * When was this record's `_rev` written?
 *
 * `stampForWrite` embeds the write time (base-36 ms) as the second-to-last
 * `_rev` segment, precisely so a stale `_rev` is detectably stale — including
 * ordering two copies of one record by which was written later. Returns null
 * for a `_rev` that does not follow that shape (a hand-written record, a
 * record written before stamping), which callers must treat as "cannot be
 * ordered" rather than guessing an age.
 */
function revWrittenAt(doc) {
  const rev = doc && typeof doc === "object" ? doc._rev : undefined;
  if (typeof rev !== "string" || !rev) return null;
  const segments = rev.split("-");
  if (segments.length < 3) return null;
  const timeSegment = segments[segments.length - 2];
  if (!/^[0-9a-z]+$/i.test(timeSegment)) return null;
  const at = parseInt(timeSegment, 36);
  return Number.isFinite(at) && at > 0 ? at : null;
}

/** The array an envelope-style store value wraps, or null. */
function unwrappedRecords(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  for (const field of ["listings", "items", "ranked", "results", "data"]) {
    if (Array.isArray(value[field])) return value[field];
  }
  return null;
}

/**
 * Merge the remote and local copies of one store key into the union both
 * should agree on (audit 2 F1's repair read path).
 *
 * Two array copies union by record id: a record only one side has joins, and
 * a record both have but with different content is settled by which `_rev`
 * was written later — "remote wins unless local is ahead by `_rev`". An
 * unorderable `_rev` defers to the remote copy, the canonical one. When only
 * one side holds an array wrapped in the store's envelope convention
 * (`listings`/`items`/`ranked`/`results`/`data`), the wrapped array is what
 * merges, so an envelope left by an older write migrates instead of being
 * dropped. Two document (non-array) copies have no record identity to merge
 * by, so the remote copy wins outright.
 *
 * Returns the merged value. Null means "neither side holds records".
 */
function mergeStoreCopies(remote, local) {
  const remoteRecords = Array.isArray(remote)
    ? remote
    : unwrappedRecords(remote) || [];
  const localRecords =
    Array.isArray(local) ? local : unwrappedRecords(local) || [];
  if (!Array.isArray(remote) && !Array.isArray(local)) return remote;

  const byId = new Map();
  const unordered = [];
  for (const doc of remoteRecords) {
    const id = recordId(doc);
    if (id) byId.set(id, doc);
    else unordered.push(doc);
  }
  for (const doc of localRecords) {
    const id = recordId(doc);
    if (!id) {
      // No identity: keep it (dropping data the caller asked to persist is
      // never a repair), but it cannot be reconciled remotely.
      unordered.push(doc);
      continue;
    }
    const theirs = byId.get(id);
    if (!theirs) {
      byId.set(id, doc);
      continue;
    }
    if (recordHash(theirs) === recordHash(doc)) continue;
    const remoteAt = revWrittenAt(theirs);
    const localAt = revWrittenAt(doc);
    if (localAt !== null && (remoteAt === null || localAt > remoteAt))
      byId.set(id, doc);
  }
  return Array.from(byId.values()).concat(unordered);
}

/* ------------------------------------------------------------------------- */
/* Ports that need the host (§4.2)                                           */
/* ------------------------------------------------------------------------- */

function unavailable(capability) {
  return new Error(capability + " is not available in this runtime");
}

function endpointFrom(config, key, envVar, fallback) {
  const configured =
    config && typeof config[key] === "string" && config[key].trim()
      ? config[key].trim()
      : "";
  if (configured) return configured;
  const fromEnv =
    process.env && process.env[envVar]
      ? String(process.env[envVar]).trim()
      : "";
  return fromEnv || fallback;
}

async function postJson(url, body, timeoutMs) {
  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller ? controller.signal : undefined,
    });
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      const detail = text ? text.slice(0, 300) : "";
      throw new Error(
        `Request to ${url} failed (HTTP ${res.status})${detail ? ": " + detail : ""}`,
      );
    }
    return text ? JSON.parse(text) : null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Pulls the first JSON object out of an LLM reply that may be fenced or chatty. */
function extractJson(text) {
  if (typeof text !== "string") return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  try {
    return JSON.parse(candidate);
  } catch (e) {
    // fall through to brace scanning
  }
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch (e) {
    return null;
  }
}

/** A minimal JSON-Schema check so `generateStructured` can refuse a bad reply. */
function schemaViolations(value, schema, at) {
  const where = at || "$";
  if (!schema || typeof schema !== "object") return [];
  const issues = [];
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return [`${where}: expected object`];
    for (const key of schema.required || []) {
      if (!(key in value)) issues.push(`${where}.${key}: required`);
    }
    const props = schema.properties || {};
    for (const key of Object.keys(props)) {
      if (value[key] === undefined) continue;
      issues.push.apply(
        issues,
        schemaViolations(value[key], props[key], `${where}.${key}`),
      );
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value)) return [`${where}: expected array`];
    if (schema.items) {
      value.forEach(function (item, index) {
        issues.push.apply(
          issues,
          schemaViolations(item, schema.items, `${where}[${index}]`),
        );
      });
    }
  } else if (schema.type === "string") {
    if (typeof value !== "string") issues.push(`${where}: expected string`);
    else if (Array.isArray(schema.enum) && schema.enum.indexOf(value) < 0)
      issues.push(`${where}: expected one of ${schema.enum.join(", ")}`);
  } else if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value))
      issues.push(`${where}: expected number`);
    else if (schema.type === "integer" && !Number.isInteger(value))
      issues.push(`${where}: expected integer`);
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") issues.push(`${where}: expected boolean`);
  }
  return issues;
}

function systemPromptFor(schema) {
  return (
    "Reply with a single JSON object and nothing else. It must conform to this JSON Schema:\n" +
    JSON.stringify(schema) +
    "\nDo not wrap the JSON in prose or markdown fences."
  );
}

function createCredentialGetter(credentials) {
  /**
   * Resolve one declared credential, or undefined when it is not configured.
   * Handlers should treat undefined as "not connected" and say so, not guess.
   */
  return function getCredential(logicalKey) {
    const value = credentials[logicalKey];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
}


  function readLocal(env, key, defaultValue) {
    const fallback = defaultValue === undefined ? [] : defaultValue;
    // Check the domain dir first, then the run's own segment of the shared
    // collection store (OD-25 D5 fix 1 — never another user's), so a value
    // another skill wrote globally is still visible when this domain dir is cold.
    for (const filePath of [
      path.join(env.baseDir, `${key}.json`),
      userStorePath(key, currentRunUserId),
    ]) {
      try {
        if (fs.existsSync(filePath)) {
          return JSON.parse(fs.readFileSync(filePath, "utf8"));
        }
      } catch (e) {
        // Fall through to the next candidate / the default
      }
    }
    return fallback;
  }

  /**
   * Legacy store keys each canonical key migrates from, read-through (OD-24 D2).
   *
   * Career listings and profiles used to be scattered across per-skill keys
   * (`listPath`, bare `profilePath`, `profilePath/<id>`); every writer and reader
   * now converges on the canonical keys. The bare `profilePath` key held the one
   * default profile, so it migrates only for `profiles/default` — for any other
   * profile id there is no legacy data to mean.
   */
  function legacyKeysFor(key) {
    if (key === "listings/default") return ["listPath"];
    const match = /^profiles\/(.+)$/.exec(key);
    if (match) {
      const legacy = ["profilePath/" + match[1]];
      if (match[1] === "default") legacy.push("profilePath");
      return legacy;
    }
    return null;
  }

  /** Whether a store value holds nothing worth migrating. */
  function isEmptyStore(data) {
    if (data === null || data === undefined) return true;
    if (Array.isArray(data)) return data.length === 0;
    if (typeof data === "object") return Object.keys(data).length === 0;
    return false;
  }

  function localHasKey(env, key) {
    return existedBefore([
      path.join(env.baseDir, key + ".json"),
      userStorePath(key, currentRunUserId),
    ]);
  }

  /**
   * Write the local halves of one store key and report what actually happened
   * (OD-25 D4): `{ ok: true }` when the primary (domain-dir) write landed,
   * `{ ok: false, error }` when it did not — never a silent swallow. A failure
   * of the best-effort global-collection sync is reported in `error` without
   * failing the write: the domain dir is the store, the global copy a mirror
   * for inter-skill access.
   */
  function writeLocal(env, key, data) {
    let primaryOk = true;
    let error;
    try {
      // mkdir on the FILE's dirname, not on baseDir: a key carrying a path
      // segment ('listings/default') resolves to a subdirectory that a bare
      // mkdirSync(baseDir) does not create, so the write threw ENOENT and the
      // save was swallowed by the catch below.
      const filePath = path.join(env.baseDir, `${key}.json`);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
    } catch (e) {
      primaryOk = false;
      error = `local write failed: ${e && e.message ? e.message : String(e)}`;
    }
    // Also sync to this run's own segment of the global persistent collection
    // store for inter-skill access (OD-25 D5 fix 1 — the segment is per user,
    // so a cold read in another user's run can never merge these records).
    try {
      const globalPath = userStorePath(key, currentRunUserId);
      fs.mkdirSync(path.dirname(globalPath), { recursive: true });
      fs.writeFileSync(
        globalPath,
        JSON.stringify(data, null, 2),
        "utf8",
      );
    } catch (e) {
      // Best effort sync, but not silent: the run's write log says the mirror
      // half failed even when the primary write landed.
      const message = `global store sync failed: ${
        e && e.message ? e.message : String(e)
      }`;
      error = error ? `${error}; ${message}` : message;
    }
    return { ok: primaryOk, ...(error ? { error } : {}) };
  }

  /**
   * Remove the local files for a store key: the domain-dir copy and the shared
   * global collection store. Best effort — the remote Mongo copy, when there is
   * one, is deleted separately by the store's `delete`.
   */
  function removeLocalStore(env, key) {
    let ok = true;
    for (const filePath of [
      path.join(env.baseDir, `${key}.json`),
      userStorePath(key, currentRunUserId),
    ]) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (e) {
        // Best effort delete, but reported: the key's `deleted` log entry
        // carries ok:false when a file would not go.
        ok = false;
      }
    }
    return ok;
  }

  /** Run a collection through its registered adapter chain (§5). */
  function hydrateCollection(env, collectionName, docs) {
    // Only an array is a collection. `ctx.store.load(key, null)` returns the
    // caller's own default (an object, or null meaning "absent") and must come
    // back exactly as passed: hydrating it would hand a handler a document where
    // it asked for "nothing there", and `load(k, null)` is a documented idiom.
    if (!Array.isArray(docs)) return docs;
    const adapters = Array.isArray(env.hydration[collectionName])
      ? env.hydration[collectionName]
      : [];
    if (adapters.length === 0) return docs;
    return docs.map(function (doc) {
      return hydrateDocument(doc, adapters, env.schemaVersion);
    });
  }

  /**
   * Read the current remote array for a key, or null when artifacts is absent or
   * unreachable. `loadAsync` uses this too, so a per-document write and a full
   * read always reconcile against the same copy.
   */
  async function readRemote(key) {
    const res = await skillStoreRequest("GET", key);
    if (!res || !res.ok || !res.body) return null;
    const body = res.body;
    let data = body.data !== undefined ? body.data : body;
    // The skill-store wraps the payload: { key, collection, data: <payload> }.
    if (
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      data.data !== undefined &&
      data.collection
    ) {
      data = data.data;
    }
    return data === undefined ? null : data;
  }

  function readCurrent(env, key, defaultValue) {
    return readLocal(env, key, defaultValue);
  }

  /** Records that differ from the current copy, for a per-document `_rev` check. */
  function conflictCheck(collectionName, incoming, current) {
    const byId = new Map();
    for (const doc of current || []) {
      const id = recordId(doc);
      if (id) byId.set(id, doc);
    }
    for (const doc of incoming || []) {
      const id = recordId(doc);
      if (!id) continue;
      const expected = doc._rev;
      const existing = byId.get(id);
      if (
        expected &&
        existing &&
        existing._rev &&
        existing._rev !== expected &&
        recordHash(existing) !== recordHash(doc)
      ) {
        throw storeConflict(collectionName, id, expected, existing._rev);
      }
    }
  }


  /**
   * Retire one legacy source after a successful migration copy, so a later
   * canonical delete cannot be resurrected by the next read-through migration.
   *
   * The remote legacy document is only deleted once the canonical copy is
   * confirmed written (`res.ok`) — a failed mirror must never destroy the only
   * remote copy of the data. A failed retirement is benign: the legacy copy
   * lingers, but the migration guards keep it from shadowing a live canonical
   * store, and the retirement is retried on the next migration read.
   */
  async function retireLegacyRemote(legacyKey, res) {
    if (!legacyKey || !res || !res.ok) return;
    await remoteCall("DELETE", legacyKey);
  }

  function mirrorMigrationRemote(env, key, data, legacyKey) {
    void (async function () {
      try {
        // Never overwrite a canonical copy another run already wrote remotely:
        // read it first, and only seed the canonical key when it is empty. The
        // skill-store reconciles arrays by record id, so `_rev` travels with
        // each record instead of being reset.
        const existing = await readRemote(key);
        if (!isEmptyStore(existing)) return;
        const res = await remoteCall("POST", key, {
          data: data,
          persistedAt: new Date().toISOString(),
          source: "skill:migration",
          reconcile: Array.isArray(data),
        });
        await retireLegacyRemote(legacyKey, res);
      } catch (e) {
        // Best effort: the local copy stands, and the next remote-first read
        // retries the mirror.
      }
    })();
  }

  /**
   * Heal a diverged local mirror (audit 2 F1).
   *
   * The sync read path is deliberately local-only — `load` cannot await — so a
   * mirror left diverged by a failed remote write (a 409 the store logged but
   * the local file had already been written for) used to stay diverged
   * forever: every later read took the stale local copy and never looked at
   * the remote copy that held the newer records. The repair is fire-and-forget
   * maintenance, kicked off by `load` and by a mirror outcome of 409: it reads
   * the remote copy, merges both sides by record id (`mergeStoreCopies` — the
   * newer `_rev` wins), rewrites the local file when the union differs from
   * it, and pushes the union back when it holds records the remote lacked.
   *
   * It is throttled to one attempt per key per REPAIR_MIN_INTERVAL_MS and
   * never re-entrantly overlaps itself, so a run that loads a key repeatedly
   * pays at most one remote read per interval. Like the legacy migration, a
   * repair does not record a write-log entry — it is the runtime converging a
   * store's two copies, not a change the run made.
   */
  async function repairMirror(env, key, force) {
    if (!skillStoreMirrorBase()) return;
    if (env.repairInFlight.has(key)) return;
    const last = env.lastRepairAt.get(key) || 0;
    if (!force && Date.now() - last < REPAIR_MIN_INTERVAL_MS) return;
    env.repairInFlight.add(key);
    env.lastRepairAt.set(key, Date.now());
    try {
      const remote = await readRemote(key);
      if (remote === null || remote === undefined) return;
      const local = readLocal(env, key, MIGRATION_ABSENT);
      if (local === MIGRATION_ABSENT) {
        // No local copy: the mirror is the whole store.
        writeLocal(env, key, remote);
        return;
      }
      const merged = mergeStoreCopies(remote, local);
      if (merged === null || merged === undefined) return;
      if (JSON.stringify(merged) !== JSON.stringify(local)) writeLocal(env, key, merged);
      // Push the union back whenever it differs from the remote copy —
      // including when it equals the local file because the LOCAL side was
      // ahead (a record whose earlier mirror failed): without this the
      // remote keeps the stale copy until some unrelated write happens to
      // overwrite the key.
      if (JSON.stringify(merged) !== JSON.stringify(remote)) {
        await remoteCall("POST", key, {
          data: merged,
          persistedAt: new Date().toISOString(),
          source: "skill:mirror-repair",
          reconcile: Array.isArray(merged),
        });
      }
    } catch (e) {
      // Best effort, like the migration paths: the local copy stands, and the
      // next load retries the repair.
    } finally {
      env.repairInFlight.delete(key);
    }
  }

  /**
   * Read-through migration, local half (OD-24 D2): on a read of a canonical key
   * whose store is empty, copy the first legacy key that has data into the
   * canonical key before returning it. Deliberately not recorded in the write
   * log — a migration is the runtime moving a store to its canonical address,
   * not a change the run made, so it announces no derived event. That stays
   * true now that ordinary writes report outcomes (`ok`/`error` on StoreWrite,
   * OD-25 D4): migration writes are absent from the log entirely, by decision,
   * not because their outcome was dropped.
   *
   * The legacy source is retired once the canonical copy exists, so a later
   * canonical delete stays deleted instead of being resurrected by the next
   * read-through migration.
   */
  function migrateLegacyLocal(env, key) {
    const legacyKeys = legacyKeysFor(key);
    if (!legacyKeys || localHasKey(env, key)) return;
    for (const legacyKey of legacyKeys) {
      const data = readLocal(env, legacyKey, MIGRATION_ABSENT);
      if (data === MIGRATION_ABSENT || isEmptyStore(data)) continue;
      writeLocal(env, key, data);
      mirrorMigrationRemote(env, key, data, legacyKey);
      // The local canonical copy is written; the local legacy files can go now.
      removeLocalStore(env, legacyKey);
      return;
    }
  }

  /**
   * Read-through migration, remote half: when the Mongo-backed canonical store
   * has no data for the key, copy the first legacy key that does. The local
   * guard mirrors {@link migrateLegacyLocal} so an older legacy copy is never
   * allowed to shadow a newer local canonical file.
   */
  async function migrateLegacyRemote(env, key) {
    const legacyKeys = legacyKeysFor(key);
    if (!legacyKeys || localHasKey(env, key)) return null;
    for (const legacyKey of legacyKeys) {
      const data = await readRemote(legacyKey);
      if (isEmptyStore(data)) continue;
      const res = await remoteCall("POST", key, {
        data: data,
        persistedAt: new Date().toISOString(),
        source: "skill:migration",
        reconcile: Array.isArray(data),
      });
      await retireLegacyRemote(legacyKey, res);
      return data;
    }
    return null;
  }


/**
 * Synchronous read from the local file, falling back to the global
 * collection store, hydrated through the collection's adapters. Stays
 * synchronous on purpose: ~40 skill handlers call `ctx.store.load(...)` and
 * use the return value directly, so returning a Promise here would hand
 * every one of them a Promise to iterate. Use `loadAsync` when the caller
 * can await and wants the Mongo copy first.
 */
function storeLoad(env, key, defaultValue) {
  migrateLegacyLocal(env, key);
  const data = readLocal(env, key, defaultValue);
  // Fire-and-forget mirror repair (audit 2 F1): the read above stays
  // synchronous and local-only — the fast path ~60 handlers depend on —
  // so this run's first read of a diverged key can still see the stale
  // local copy. The background remote read merges the diverged copies
  // (newer `_rev` wins), so the repair lands for any later load of the
  // same key in this run and, at the latest, for the next run. Documented
  // tradeoff: the repair is maintenance, not part of the read, so a cold
  // stale read is corrected asynchronously rather than blocking the run
  // behind a remote fetch.
  void repairMirror(env, key, false);
  return hydrateCollection(env, key, data);
}

/**
 * Remote-first read: prefers the Mongo-backed artifacts copy and falls back
 * to the local file when artifacts is unset, unreachable, or missing the key.
 */
async function storeLoadAsync(env, key, defaultValue) {
  const remote = await readRemote(key);
  if (remote !== null) {
    // Refresh the local mirror so later synchronous loads stay consistent.
    writeLocal(env, key, remote);
    return hydrateCollection(env, key, remote);
  }
  const migrated = await migrateLegacyRemote(env, key);
  if (migrated !== null) {
    writeLocal(env, key, migrated);
    return hydrateCollection(env, key, migrated);
  }
  return hydrateCollection(env, key, readLocal(env, key, defaultValue));
}

/**
 * Persists records.
 *
 * An **array** is a collection: it is reconciled against the stored copy by
 * record id (§4.3) so a concurrent run's records survive, and the records it
 * names are stamped.
 *
 * A **single object** is a document, and is written verbatim. Handlers use
 * both shapes (`ctx.store.save('last-sent', sent)` is documented), and
 * stamping a document whose shape the handler owns would change what it reads
 * back — the opposite of what a schema stamp is for.
 */
function storeSave(env, key, data) {
  const existed = existedBefore([
    path.join(env.baseDir, key + ".json"),
    userStorePath(key, currentRunUserId),
  ]);
  // Saves always write canonical (OD-24 D2), but a save without a prior load
  // would otherwise shadow legacy data under the new key: migrate first so
  // the reconcile below merges the legacy records in rather than hiding them.
  migrateLegacyLocal(env, key);

  if (!Array.isArray(data)) {
    saveDocumentRecord(env, key, data, existed);
    return undefined;
  }

  const current = readCurrent(env, key, []);
  const merged = reconcile(key, data, current);
  const stamped = stampChangedRecords(env, current, merged.records);
  persistAndMirrorCollection(env, key, stamped, existed);
  return undefined;
}

/** Writes a single document verbatim (no reconciliation, no stamping). */
function saveDocumentRecord(env, key, data, existed) {
  // After the attempt (OD-25 D4): the log entry says whether the write landed.
  const outcome = writeLocal(env, key, data);
  recordWrite(key, existed, outcome);
  mirrorRemoteOutcome(
    key,
    existed ? "updated" : "created",
    remoteCall("POST", key, {
      data: data,
      persistedAt: new Date().toISOString(),
      source: `skill:${key}`,
      reconcile: false,
    }),
  );
}

/**
 * Stamp only records this run actually changed or created; a record it
 * merely carried along keeps the `_rev` it read. The mirror reconcile on
 * the skill-store side uses that read `_rev` to tell "the caller read
 * this record before it changed" (a real conflict) apart from "the
 * caller just wrote this content" (a fresh stamp): stamping carried
 * records replaced every read `_rev` with a fresh one, so the remote
 * could not tell the two apart and 409'd every modifying save — which
 * permanently diverged the mirror the repair path then had to heal.
 */
function stampChangedRecords(env, current, records) {
  const currentDocs = Array.isArray(current) ? current : [];
  const currentById = new Map();
  for (const doc of currentDocs) {
    const id = recordId(doc);
    if (id) currentById.set(id, doc);
  }
  return records.map(function (doc) {
    const id = recordId(doc);
    if (!id) return stampForWrite(doc, env.schemaVersion);
    const stored = currentById.get(id);
    if (!stored) return stampForWrite(doc, env.schemaVersion);
    if (recordHash(stored) !== recordHash(doc))
      return stampForWrite(doc, env.schemaVersion);
    return doc;
  });
}

/** Writes a reconciled collection locally and mirrors it to Mongo. */
function persistAndMirrorCollection(env, key, stamped, existed) {
  // After the attempt (OD-25 D4): the log entry says whether the write landed.
  const outcome = writeLocal(env, key, stamped);
  recordWrite(key, existed, outcome);
  // Mirror to Mongo. Intentionally not awaited: `save` is sync by contract —
  // but the mirror outcome is recorded on the log entry once the request
  // settles, so a failed mirror is not silently lost.
  mirrorRemoteOutcome(
    key,
    existed ? "updated" : "created",
    remoteCall("POST", key, {
      data: stamped,
      persistedAt: new Date().toISOString(),
      source: `skill:${key}`,
      reconcile: true,
    }),
  );
}

/**
 * Create one record. Fails when the id is already present.
 * Synchronous like `load`; the remote mirror is best-effort.
 */
function storePut(env, key, doc) {
  const id = recordId(doc);
  if (!id)
    throw new Error(
      `ctx.store.put("${key}", doc) requires a record with an "id", "_id" or "key" field`,
    );
  migrateLegacyLocal(env, key);
  const current = readCurrent(env, key, []);
  const currentDocs = Array.isArray(current) ? current : [];
  if (
    currentDocs.some(function (c) {
      return recordId(c) === id;
    })
  ) {
    throw storeConflict(
      key,
      id,
      undefined,
      (
        currentDocs.find(function (c) {
          return recordId(c) === id;
        }) || {}
      )._rev,
    );
  }
  const stamped = stampForWrite(doc, env.schemaVersion);
  const next = currentDocs.concat([stamped]);
  // After the attempt (OD-25 D4).
  const outcome = writeLocal(env, key, next);
  recordWrite(key, false, outcome);
  mirrorRemoteOutcome(
    key,
    "created",
    remoteCall("POST", key, {
      data: next,
      persistedAt: new Date().toISOString(),
      source: `skill:${key}`,
      reconcile: true,
    }),
  );
  return stamped;
}

/**
 * Update one record in place by id. When the caller passes a doc carrying
 * the `_rev` it read, the update fails rather than overwriting a concurrent
 * change.
 */
function storeUpdate(env, key, doc) {
  const id = recordId(doc);
  if (!id)
    throw new Error(
      `ctx.store.update("${key}", doc) requires a record with an "id", "_id" or "key" field`,
    );
  const current = readCurrent(env, key, []);
  const currentDocs = Array.isArray(current) ? current : [];
  const index = currentDocs.findIndex(function (c) {
    return recordId(c) === id;
  });
  if (index < 0) throw storeConflict(key, id, doc._rev, undefined);
  conflictCheck(key, [doc], [currentDocs[index]]);
  const stamped = stampForWrite(
    Object.assign({}, currentDocs[index], doc),
    env.schemaVersion,
  );
  const next = currentDocs.slice();
  next[index] = stamped;
  // After the attempt (OD-25 D4).
  const outcome = writeLocal(env, key, next);
  recordWrite(key, true, outcome);
  mirrorRemoteOutcome(
    key,
    "updated",
    remoteCall("POST", key, {
      data: next,
      persistedAt: new Date().toISOString(),
      source: `skill:${key}`,
      reconcile: true,
    }),
  );
  return stamped;
}

/** Remove one record by id. Returns whether it was there. */
function storeRemove(env, key, id) {
  const current = readCurrent(env, key, []);
  const currentDocs = Array.isArray(current) ? current : [];
  const next = currentDocs.filter(function (c) {
    return recordId(c) !== id;
  });
  const removed = next.length !== currentDocs.length;
  if (removed) {
    // After the attempt (OD-25 D4): the delete's log entry carries the
    // local rewrite's outcome, and the mirror outcome is folded in later.
    const outcome = writeLocal(env, key, next);
    const entry = {
      key: key,
      operation: "deleted",
      ok: outcome.ok !== false,
    };
    if (outcome.error) entry.error = outcome.error;
    writeLog.push(entry);
    flushWriteLog();
    mirrorRemoteOutcome(
      key,
      "deleted",
      remoteCall("POST", key, {
        data: next,
        persistedAt: new Date().toISOString(),
        source: `skill:${key}`,
        reconcile: true,
      }),
    );
  }
  return removed;
}

/** Remove both the local files and the remote Mongo copy. Best effort. */
function storeDelete(env, key) {
  const removed = removeLocalStore(env, key);
  // After the attempt (OD-25 D4): a failed local removal is reported, not
  // swallowed, and the remote delete's outcome is folded in when it settles.
  const entry = { key: key, operation: "deleted", ok: removed !== false };
  if (removed === false) {
    entry.error = "local removal failed";
  }
  writeLog.push(entry);
  flushWriteLog();
  mirrorRemoteOutcome(key, "deleted", remoteCall("DELETE", key));
}

/** Remote copy only - does not touch local files. */
async function storeList(env) {
  // Same mount the mirror writes to (skill-store fix): the previous target
  // (`${ARTIFACTS_URL}/api/tool-executor/skill-store/...`) was a route no
  // service mounts, so every listing came back empty.
  const base = skillStoreMirrorBase();
  if (!base) return [];
  try {
    const controller =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS)
      : null;
    const res = await fetch(
      `${base}/${encodeURIComponent(collectionFromKey(env.collection))}`,
      {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          ...(currentRunUserId
            ? { "x-stage7-user-id": currentRunUserId }
            : {}),
        },
        signal: controller ? controller.signal : undefined,
      },
    );
    if (timer) clearTimeout(timer);
    if (!res.ok) return [];
    const body = await res.json();
    return body && Array.isArray(body.keys) ? body.keys : [];
  } catch (e) {
    return [];
  }
}

function buildStore(env) {
  return {
    collection: env.collection,
    getFilePath(key) {
      return path.join(env.baseDir, `${key}.json`);
    },
    load(key, defaultValue) {
      return storeLoad(env, key, defaultValue);
    },
    loadAsync(key, defaultValue) {
      return storeLoadAsync(env, key, defaultValue);
    },
    save(key, data) {
      return storeSave(env, key, data);
    },
    put(key, doc) {
      return storePut(env, key, doc);
    },
    update(key, doc) {
      return storeUpdate(env, key, doc);
    },
    remove(key, id) {
      return storeRemove(env, key, id);
    },
    delete(key) {
      return storeDelete(env, key);
    },
    list() {
      return storeList(env);
    },
  };
}

function emitSuccess(result) {
  const res = result || {};
  const output = {
    success: true,
    ...(res.data !== undefined ? { data: res.data } : {}),
    status: res.status || "ok",
    present: res.present || [],
    ...res,
  };
  if (
    output.error === null ||
    output.error === undefined ||
    output.error === ""
  ) {
    delete output.error;
  }
  console.log(JSON.stringify(output));
  return output;
}

function emitFailure(error, result) {
  const res = result || {};
  const message =
    typeof error === "string"
      ? error
      : (error && error.message) || String(error);
  const output = {
    success: false,
    data: res.data || null,
    status: res.status || "failed",
    error: message,
    present: res.present || [
      {
        id: "error-summary",
        title: "Error",
        kind: "text",
        body: message,
      },
    ],
    ...res,
  };
  console.log(JSON.stringify(output));
  return output;
}

function emitNotConnected(reason, details) {
  const why =
    reason === undefined
      ? "Required endpoint or configuration is missing"
      : reason;
  const extra = details === undefined ? "" : details;
  const output = {
    success: false,
    status: "not-connected",
    data: null,
    error: `Not connected: ${why}`,
    present: [
      {
        id: "not-connected",
        title: "Connection required",
        kind: "text",
        body: extra ? `${why}\n${extra}` : why,
      },
    ],
  };
  console.log(JSON.stringify(output));
  return output;
}

function emitAwaitInput(question, options) {
  // Checkpointed clarification (OD-35 D6): the additive result kind. The run
  // ends here — the executor persists a resumable checkpoint from this
  // envelope and pauses — rather than the sandbox blocking mid-execution,
  // which no one could answer. `inputField` names where the user's answer
  // lands when the run resumes.
  const opts = options || {};
  const inputField =
    typeof opts.inputField === "string" && opts.inputField.trim()
      ? opts.inputField.trim()
      : "userAnswer";
  const output = {
    success: false,
    status: "awaiting-input",
    data: null,
    error: "Run paused: awaiting user input before it can continue.",
    awaitingInput: {
      question: String(question === undefined ? "" : question),
      inputField,
    },
    present: [
      {
        id: "awaiting-input",
        title: "Your input is needed",
        kind: "text",
        body: String(question === undefined ? "" : question),
      },
    ],
  };
  console.log(JSON.stringify(output));
  return output;
}

function buildEmit() {
  return {
    success: emitSuccess,
    failure: emitFailure,
    notConnected: emitNotConnected,
    awaitInput: emitAwaitInput,
  };
}


  /**
   * The one delegation path: invokes another registered Skill or Tool THROUGH the
   * harness, so retry, self-correction, schema stamping and the nesting-depth
   * guard all apply. `ctx.delegate` and `ctx.tools.call` are the same function;
   * the two names exist because §4.1 shipped `delegate` and §4.2 proposed
   * `tools.call`, and having them behave differently would be the bug.
   */
  function buildDelegate(transports) {
  return async function delegate(toolId, toolInput) {
    // Harness transport first (OD-35 D3): the recording delegate stands in for
    // the executor bridge, so dry runs capture who was called with what.
    if (transports && typeof transports.delegate === "function") {
      return await transports.delegate(toolId, toolInput);
    }
    if (typeof __execute_tool === "function") {
      return await __execute_tool(toolId, toolInput);
    }
    // Module scope: the runtime cannot see the wrapper script's __execute_tool.
    // CodeExecutor publishes the execution-scoped bridge URL globally, so a
    // plain code tool (no compiler to rebind ctx.delegate) still delegates.
    const bridgeUrl = globalThis.__STAGE7_BRIDGE_URL;
    if (bridgeUrl) {
      const res = await fetch(bridgeUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolId: toolId, input: toolInput }),
      });
      if (!res.ok)
        throw new Error("Tool execution failed: " + (await res.text()));
      return await res.json();
    }
    throw new Error(
      `Tool execution environment does not support delegation to ${toolId}`,
    );
  };
}

  function buildRender() {
  return {
    text(id, title, bodyOrLines) {
      const body = Array.isArray(bodyOrLines)
        ? bodyOrLines.join("\n")
        : String(bodyOrLines);
      return { id, title, kind: "text", body };
    },
    markdown(id, title, bodyOrLines) {
      const body = Array.isArray(bodyOrLines)
        ? bodyOrLines.join("\n")
        : String(bodyOrLines);
      return { id, title, kind: "markdown", body };
    },
    list(id, title, items) {
      const body = (items || []).map((i) => `- ${i}`).join("\n");
      return { id, title, kind: "text", body };
    },
  };
}

function resolveEndpoints(options, config) {
  // Endpoints come from run options first, then the merged config, then the
  // container network defaults. An operator points them at a different host in
  // Skill configuration; the defaults are what docker-compose already provides.
  const endpoints = options.endpoints || {};
  const brainUrl = (
    endpoints.brainUrl ||
    endpointFrom(config, "brainEndpoint", "BRAIN_URL", "http://brain:3100")
  ).replace(/\/+$/, "");
  const workerUrl = (
    endpoints.workerUrl ||
    endpointFrom(
      config,
      "workerEndpoint",
      "WORKER_POOL_URL",
      "http://worker-pool:3200",
    )
  ).replace(/\/+$/, "");
  const toolExecutorUrl = (
    endpoints.toolExecutorUrl ||
    endpointFrom(
      config,
      "toolExecutorEndpoint",
      "TOOL_EXECUTOR_URL",
      "http://tool-executor:3500",
    )
  ).replace(/\/+$/, "");
  const assistantId =
    typeof options.assistantId === "string" ? options.assistantId : "";
  const tenantId = typeof options.tenantId === "string" ? options.tenantId : "";
  return {
    brainUrl: brainUrl,
    workerUrl: workerUrl,
    toolExecutorUrl: toolExecutorUrl,
    assistantId: assistantId,
    tenantId: tenantId,
  };
}

function resolveLoopMarker(options) {
  /* --- Event-loop marker (§8.5) ------------------------------------------- */
  //
  // A Skill subscribed to an event its own run announces re-fires itself. The
  // in-process guard catches that within one dispatch chain; it cannot see a
  // re-fire that arrives on a later tick, from the scheduler or a durable event
  // stream. Every event therefore carries the dispatch chain it belongs to, and
  // the value the sandbox hands back on a write is what lets the executor
  // continue that chain across processes.
  //
  // Declared before `chat` because `chat.notify` names the origin, and written
  // to the sidecar now so the executor still has the marker when a handler exits
  // the process early.
  const loop =
    options.loop && typeof options.loop === "object"
      ? {
          origin:
            typeof options.loop.origin === "string" && options.loop.origin
              ? options.loop.origin
              : options.executionId || "",
          depth: Number.isFinite(options.loop.depth) ? options.loop.depth : 0,
          maxDepth: Number.isFinite(options.loop.maxDepth)
            ? options.loop.maxDepth
            : 3,
        }
      : { origin: options.executionId || "", depth: 0, maxDepth: 3 };
  writeLoopMarker(loop);
  return loop;
}

/* --- ctx.llm (§4.2) ------------------------------------------------------ */
function buildLlm(env) {
  return {
    /**
     * Routes a completion through the stage7 LLM interface (Brain) and holds the
     * reply to `outputSchema`. A reply that does not conform is thrown, not
     * returned, so the harness self-correction protocol (§9) sees a real
     * validation failure instead of a half-typed object the handler has to
     * guess about.
     */
    async generateStructured(prompt, outputSchema) {
      if (typeof prompt !== "string" || !prompt.trim())
        throw new Error("ctx.llm.generateStructured requires a prompt");
      // Harness transport first (OD-35 D3): the scripted reply stands in for
      // the Brain call, same shape, same validation downstream.
      if (env.transports && typeof env.transports.llm === "function") {
        return await env.transports.llm(prompt, outputSchema);
      }
      const payload = await postJson(
        `${env.brainUrl}/api/brain/complete`,
        {
          prompt,
          systemPrompt: systemPromptFor(outputSchema),
          options: { temperature: 0.2, outputFormat: "json" },
          assistantId: env.assistantId || undefined,
          tenantId: env.tenantId || undefined,
          // Join the LLM call to the run it belongs to (OD-35 D8): one id
          // across the executor, the dispatcher, and every ctx port.
          executionId: env.executionId || undefined,
        },
        LLM_TIMEOUT_MS,
      );
      const raw =
        payload && (payload.content || payload.summary || payload.text);
      const parsed =
        typeof raw === "object" && raw !== null
          ? raw
          : extractJson(String(raw || ""));
      if (parsed === null) {
        throw new Error(
          "ctx.llm.generateStructured: the model reply contained no JSON object",
        );
      }
      const issues = schemaViolations(parsed, outputSchema);
      if (issues.length > 0) {
        throw new Error(
          `ctx.llm.generateStructured: reply did not match the requested schema — ${issues.slice(0, 5).join("; ")}`,
        );
      }
      return parsed;
    },
  };
}

  /* --- ctx.knowledge (§4.2) ------------------------------------------------ */
function buildKnowledge(env) {
  return {
    async query(text, queryOpts) {
      if (typeof text !== "string" || !text.trim()) return [];
      // Harness transport first (OD-35 D3): scripted retrieval stands in for
      // the worker call; the returned shape is the port's own.
      if (env.transports && typeof env.transports.knowledge === "function") {
        return await env.transports.knowledge(text, queryOpts || {});
      }
      const topK =
        queryOpts && Number.isFinite(queryOpts.topK) && queryOpts.topK > 0
          ? Math.floor(queryOpts.topK)
          : 5;
      const url =
        `${env.workerUrl}/api/workers/knowledge/search?q=${encodeURIComponent(text)}&topK=${topK}` +
        (env.assistantId ? `&assistantId=${encodeURIComponent(env.assistantId)}` : "") +
        // Correlated to the run (OD-35 D8) so a slow query is traceable to the
        // Skill execution that issued it.
        (env.executionId ? `&executionId=${encodeURIComponent(env.executionId)}` : "");
      try {
        const controller =
          typeof AbortController !== "undefined" ? new AbortController() : null;
        const timer = controller
          ? setTimeout(() => controller.abort(), REMOTE_TIMEOUT_MS * 3)
          : null;
        const res = await fetch(url, {
          headers: env.tenantId ? { "x-stage7-tenant-id": env.tenantId } : {},
          signal: controller ? controller.signal : undefined,
        });
        if (timer) clearTimeout(timer);
        if (!res.ok) return [];
        const body = await res.json();
        const results = body && Array.isArray(body.results) ? body.results : [];
        return results
          .filter(function (r) {
            return r && typeof r.text === "string";
          })
          .map(function (r) {
            return {
              text: r.text,
              source: typeof r.source === "string" ? r.source : "",
            };
          });
      } catch (e) {
        // Retrieval is enrichment, not a precondition: an unreachable store gives
        // the handler no guidance, which is a truthful empty answer.
        return [];
      }
    },
  };
}

  /* --- ctx.chat (§4.2) ----------------------------------------------------- */
  //
  // `notify` reaches the Assistant Chat Window; `ask` does not, and cannot.
  // A clarifying question needs a human answer, and a sandboxed run has no turn
  // to hand one back through — the executor answers synchronously. So `ask`
  // fails loudly with the user-safe reason §4.2 requires rather than hanging the
  // run on a reply that never arrives. Skills that need input validation return
  // `{ success: false, error }` and let §9 escalate.
function buildChat(env) {
  return {
    async ask(question) {
      const err = unavailable("ctx.chat.ask");
      err.message =
        "ctx.chat.ask cannot pause a run for a reply: the Assistant Chat Window cannot answer mid-execution. " +
        `Return { success: false, error } naming the missing input instead. (question was: ${String(question).slice(0, 120)})`;
      throw err;
    },
    async notify(message) {
      const body = typeof message === "string" ? message.trim() : "";
      if (!body) return;
      // Harness transport first (OD-35 D3): notifications are recorded, not sent.
      if (env.transports && typeof env.transports.notify === "function") {
        await env.transports.notify(message);
        return;
      }
      try {
        await postJson(
          `${env.toolExecutorUrl}/api/tool-executor/chat/notifications`,
          {
            message: body,
            assistantId: env.assistantId || undefined,
            executionId: env.executionId,
            tenantId: env.tenantId || undefined,
            origin: env.loop.origin,
          },
          5000,
        );
      } catch (e) {
        // A notification is advisory. Losing one must never fail the work it
        // was reporting on, so the run continues and the run result stands.
      }
    },
  };
}


function resolveRunOptions(options) {
  const input = typeof __tool_input !== "undefined" ? __tool_input : {};
  // Prefer the values the caller passes in. The globals are only a fallback for
  // direct in-module use: this file is pulled in with require(), so it has a
  // scope of its own and cannot see the calling script's variables. Reading them
  // here always yielded an empty config, so every Skill silently ran with no
  // settings and no credentials.
  const config =
    options.config ||
    (typeof __skill_config !== "undefined" && __skill_config
      ? __skill_config
      : {});
  const credentials =
    options.credentials ||
    (typeof __skill_credentials !== "undefined" && __skill_credentials
      ? __skill_credentials
      : {});
  // Dry-run harness seam (OD-35 D3): in-process tests inject transports here
  // instead of letting the ports call live services. Every entry is optional —
  // an absent transport keeps that port's production HTTP behavior untouched,
  // so the harness runs the same context() code the sandbox runs.
  const transports =
    options.transports && typeof options.transports === "object"
      ? options.transports
      : null;
  const schemaVersion =
    typeof options.schemaVersion === "number" && options.schemaVersion >= 1
      ? options.schemaVersion
      : 1;
  const hydration =
    options.hydration && typeof options.hydration === "object"
      ? options.hydration
      : {};
  return {
    options: options,
    input: input,
    config: config,
    credentials: credentials,
    transports: transports,
    schemaVersion: schemaVersion,
    hydration: hydration,
  };
}

function resolvePersistence(options) {
  const persistenceEnvVar = options.persistenceEnvVar || "ASSISTANT_HOME";
  // Same resolution rule as the host (tool-executor src/utils/persistenceRoot.ts):
  // explicit env, then the compose volume path, then ~/.stage7, then /tmp as a
  // last resort. In practice CodeExecutor always injects a resolved value, so
  // this fallback only fires for a runtime run outside the executor.
  const baseDir =
    (typeof process !== "undefined" &&
      process.env &&
      (process.env.ASSISTANT_HOME || process.env[persistenceEnvVar])) ||
    defaultAssistantHome();
  const collection = deriveCollection(
    process.env.ASSISTANT_HOME ? "ASSISTANT_HOME" : persistenceEnvVar,
  );
  return {
    persistenceEnvVar: persistenceEnvVar,
    baseDir: baseDir,
    collection: collection,
  };
}

/**
 * Records this context's run identity on the module-scope globals: the run's
 * user/tenant (OD-25 D1/D2) and the mirror base (OD-25 D5 fix 2).
 */
function applyRunIdentity(options, configuredExecutorUrl) {
  currentRunUserId =
    typeof options.userId === "string" && options.userId.trim()
      ? options.userId.trim()
      : null;
  // The run's tenant rides along the same way so a mirrored record never lands
  // in another tenant's scope.
  currentRunTenantId =
    typeof options.tenantId === "string" && options.tenantId.trim()
      ? options.tenantId.trim()
      : null;
  currentStoreBase = configuredExecutorUrl
    ? `${configuredExecutorUrl}/api/skill-store`
    : null;
}

/**
 * Builds the runtime store and attaches the mirror repair hook. A dry-run
 * transport store (OD-35 D3) overrides load/save on the built store.
 */
function createRuntimeStore(resolved, persistence) {
  const env = {
    transports: resolved.transports,
    schemaVersion: resolved.schemaVersion,
    hydration: resolved.hydration,
    baseDir: persistence.baseDir,
    collection: persistence.collection,
    repairInFlight: new Set(),
    lastRepairAt: new Map(),
  };
  // The repair hook mirrorRemoteOutcome calls on a 409 (audit 2 F1). One
  // context is active per process; the assignment makes this context's repair
  // reachable from module scope.
  mirrorRepair = function (key, force) {
    return repairMirror(env, key, force);
  };
  const store = buildStore(env);
  // Harness override (OD-35 D3): when the dry run supplies an in-memory store,
  // its load/save stand in for the file mirror entirely — same call shapes, no
  // I/O. Production runs never set transports.store, so the real implementation
  // above stays the only one they see. Bound through arrows so the mock's own
  // `this` (its record map) survives being called off the store object.
  if (resolved.transports && resolved.transports.store) {
    store.load = (key, defaultValue) =>
      resolved.transports.store.load(key, defaultValue);
    store.save = (key, value) => resolved.transports.store.save(key, value);
  }
  return store;
}

/** Builds the runtime ports (llm, knowledge, chat) from resolved endpoints. */
function buildRuntimePorts(options, resolved, endpoints, loop) {
  const portsEnv = {
    transports: resolved.transports,
    brainUrl: endpoints.brainUrl,
    workerUrl: endpoints.workerUrl,
    toolExecutorUrl: endpoints.toolExecutorUrl,
    assistantId: endpoints.assistantId,
    tenantId: endpoints.tenantId,
    executionId: options.executionId,
    loop: loop,
  };
  return {
    llm: buildLlm(portsEnv),
    knowledge: buildKnowledge(portsEnv),
    chat: buildChat(portsEnv),
  };
}

function createRuntimeContext(opts) {
  const options = opts || {};
  // The mirror target (OD-25 D5 fix 2): a run-configured executor endpoint
  // wins, then the environment's — resolved once so every mirror call in this
  // run addresses the same mount.
  const configuredExecutorUrl =
    typeof options.endpoints?.toolExecutorUrl === "string" &&
    options.endpoints.toolExecutorUrl.trim()
      ? options.endpoints.toolExecutorUrl.trim().replace(/\/+$/, "")
      : null;
  applyRunIdentity(options, configuredExecutorUrl);
  const resolved = resolveRunOptions(options);
  const persistence = resolvePersistence(options);
  const store = createRuntimeStore(resolved, persistence);
  const emit = buildEmit();
  const delegate = buildDelegate(resolved.transports);
  const render = buildRender();
  const endpoints = resolveEndpoints(options, resolved.config);
  const loop = resolveLoopMarker(options);
  const ports = buildRuntimePorts(options, resolved, endpoints, loop);
  return {
    input: resolved.input,
    config: resolved.config,
    credentials: resolved.credentials,
    getCredential: createCredentialGetter(resolved.credentials),
    assistantId: endpoints.assistantId,
    executionId: options.executionId,
    // Verified tenancy (OD-35 D9): the identity the executor threaded in, never
    // a wire value. Skills read this instead of hardcoding a tenant.
    tenant: {
      tenantId: endpoints.tenantId || null,
      userId: currentRunUserId || null,
    },
    store: store,
    emit: emit,
    delegate: delegate,
    tools: { call: delegate },
    llm: ports.llm,
    knowledge: ports.knowledge,
    chat: ports.chat,
    render: render,
    loop: { origin: loop.origin, depth: loop.depth, maxDepth: loop.maxDepth },
  };
}

module.exports = {
  context: createRuntimeContext,
  createRuntimeContext,
  // Exposed for the harness tests and for the executor's hydration parity check;
  // the sandbox itself only ever calls `context`.
  hydrateDocument,
  stampForWrite,
  recordId,
  reconcile,
};
