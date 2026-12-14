/* global crypto */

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
