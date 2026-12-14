/* global skillStoreMirrorBase, mergeStoreCopies, remoteCall, readRemote, readLocal, writeLocal, legacyKeysFor, isEmptyStore, localHasKey, removeLocalStore, MIGRATION_ABSENT, REPAIR_MIN_INTERVAL_MS */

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
