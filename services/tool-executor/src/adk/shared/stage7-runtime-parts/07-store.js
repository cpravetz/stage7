/* global path, currentRunUserId, conflictCheck, existedBefore, userStorePath, recordWrite, mirrorRemoteOutcome, flushWriteLog, writeLog, remoteCall, skillStoreMirrorBase, collectionFromKey, recordId, recordHash, storeConflict, stampForWrite, reconcile, REMOTE_TIMEOUT_MS, readLocal, writeLocal, removeLocalStore, readCurrent, hydrateCollection, readRemote, migrateLegacyLocal, migrateLegacyRemote, repairMirror */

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
