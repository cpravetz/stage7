/* global fs, currentRunUserId, path, userStorePath, existedBefore, recordId, recordHash, storeConflict, hydrateDocument, skillStoreRequest */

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
