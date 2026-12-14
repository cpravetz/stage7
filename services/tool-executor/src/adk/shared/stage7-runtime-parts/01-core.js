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
