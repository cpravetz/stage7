/**
 * Canonical read-side helpers for the skill store (OD-25 D6).
 *
 * The skill-store route (`routes/skill-store.ts`) is the write surface; this
 * module is the read surface other host-side consumers share. The
 * reference-data endpoint (`routes/tools.ts`) reads through here instead of
 * probing raw store files, so the save-then-select round-trip works off the
 * same canonical layer the runtime writes to: a record saved via the
 * skill-store API is visible to pickers immediately, whether it landed in the
 * Mongo-backed artifacts copy or only in the local mirror.
 *
 * Read order everywhere: prefer the Mongo-backed artifacts copy, fall back to
 * the user-scoped local mirror. Raw file probes are a last resort owned by the
 * callers that still need them, never by this module.
 */

import fs from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';
import { httpRequest, userScopedRoot } from '@stage7/shared';
import logger from '../utils/logger';

const REMOTE_TIMEOUT_MS = Number(process.env.SKILL_STORE_TIMEOUT_MS) || 3000;

/** The artifacts service base URL, read lazily so tests and late wiring apply. */
function artifactsUrl(): string {
  const url = process.env.ARTIFACTS_URL || '';
  // An unset URL silently degrades every read AND write to the local mirror —
  // the store keeps "working" while nothing outlives the container. Say so once,
  // loudly, instead of letting deployments discover it from empty pickers.
  if (!url && !artifactsUrlMissingLogged) {
    artifactsUrlMissingLogged = true;
    logger.warn(
      'ARTIFACTS_URL is unset: skill-store persistence falls back to the local mirror only — records will not survive a restart and other services will not see them',
    );
  }
  return url;
}
let artifactsUrlMissingLogged = false;

/** Test hook: the once-per-process degradation warning resets between suites. */
export function resetArtifactsUrlWarningForTests(): void {
  artifactsUrlMissingLogged = false;
}

/** The collection the sandbox runtime files every store key under. */
export const SKILL_STORE_COLLECTION = 'assistant';

/**
 * The tenant a skill-store document is written under. A user request carries
 * the gateway-verified tenant; an ownerless service run (scheduled/event) has
 * no tenant and keeps the deployment scope ('stage7') its files live in.
 */
export const SKILL_STORE_DEPLOYMENT_TENANT = 'stage7';

/** The local mirror root the skill-store API writes under. */
function localStoreDir(): string {
  return process.env.SKILL_STORE_DIR || '/tmp/stage7-store';
}

/** Collection names come straight off the URL — strictly path-safe. */
export const SAFE_COLLECTION = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Keys may carry `/` segments (OD-25 D6): the canonical stores
 * `characters/<scriptId>`, `profiles/<profileId>`, `listings/default` and
 * `applications/tracking` are path-shaped, and a key with a slash used to be
 * rejected here, so those writes never reached the canonical Mongo layer at
 * all. Each segment is as strict as the old whole-key rule, traversal stays
 * guarded by `resolveSkillStoreLocalPath`, and the wire form is unchanged
 * (`encodeURIComponent` already encodes the slash).
 */
export const SAFE_KEY = /^[A-Za-z0-9._-]{1,128}(?:\/[A-Za-z0-9._-]{1,128})*$/;

/** Item ids stay strictly path-safe: they are never a store address. */
export const SAFE_ITEM_ID = /^[A-Za-z0-9._-]{1,128}$/;

export function isValidCollectionName(value: unknown): value is string {
  return typeof value === 'string' && SAFE_COLLECTION.test(value) && !value.startsWith('.');
}

export function isValidKeyName(value: unknown): value is string {
  return typeof value === 'string' && SAFE_KEY.test(value) && !value.startsWith('.');
}

/**
 * The Mongo document id for a store key. User-scoped ids keep different users'
 * copies of the same key in different documents; the bare legacy shape remains
 * for ownerless (service) callers touching pre-identity data. The tenant is
 * folded in through the same id so two tenants' copies of a key never collide.
 */
export function skillStoreDocumentId(collection: string, key: string, owner?: string, tenantId?: string): string {
  const tenantSegment = tenantId && tenantId !== SKILL_STORE_DEPLOYMENT_TENANT ? `${tenantId}:` : '';
  return owner ? `${tenantSegment}${collection}:${owner}:${key}` : `${tenantSegment}${collection}:${key}`;
}

/** The caller's scoped mirror root: shared base for ownerless, users/<id> otherwise. */
export function skillStoreMirrorRoot(owner?: string): string {
  // Same shared resolver the runtime env injection and the reference-data
  // endpoint use — the user segment logic must not drift between readers.
  return userScopedRoot(localStoreDir(), owner);
}

/**
 * Resolve a path and confirm it stays inside the given store root. Guards
 * against traversal via a crafted `collection`/`key` even if the regexes ever
 * loosen.
 */
export function resolveSkillStoreLocalPath(root: string, collection: string, key?: string): string | null {
  if (!isValidCollectionName(collection)) return null;
  if (key && !isValidKeyName(key)) return null;
  const target = path.join(root, collection, key ? `${key}.json` : '');
  const resolved = path.resolve(target);
  const scopeRoot = path.resolve(root);
  return resolved === scopeRoot || resolved.startsWith(scopeRoot + path.sep) ? resolved : null;
}

/** Read one mirrored record file, or null when absent/corrupt. */
export function readSkillStoreRecordFile(target: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(target)) return null;
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, 'Corrupt local skill-store record');
    return null;
  }
}

/**
 * Forward to the artifacts service's document API, which is the Mongo-backed
 * store. Returns null on any failure so callers fall back to local files rather
 * than surfacing an outage to a skill. The owner rides along as a header so the
 * documents API scopes every read and write to the same user (OD-25 D2).
 */
export function artifactsDocumentsFetch(
  owner: string | undefined,
  route: string,
  init?: { method?: string; body?: string },
  tenantId?: string,
): Promise<Record<string, unknown> | null> {
  const base = artifactsUrl();
  if (!base) return Promise.resolve(null);
  try {
    return httpRequest(`${base}/api/artifacts/documents${route}`, {
      headers: {
        'Content-Type': 'application/json',
        ...(owner ? { 'x-stage7-user-id': owner } : {}),
        ...(tenantId ? { 'x-stage7-tenant-id': tenantId } : {}),
      },
      timeoutMs: REMOTE_TIMEOUT_MS,
      ...init,
    }).then(async (res: Response) => {
      if (!res || !res.ok) return null;
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    }).catch((err: unknown) => {
      logger.warn({ err: err instanceof Error ? err.message : String(err), route }, 'Artifacts persistence unavailable');
      return null;
    });
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), route }, 'Artifacts persistence unavailable');
    return Promise.resolve(null);
  }
}

/**
 * Load the stored wrapper record for `${collection}:${key}` from whichever
 * layer has it — the artifacts (Mongo) copy first, then the user-scoped local
 * mirror. The record is the wrapper the skill-store API wrote:
 * `{ key, collection, owner?, data, persistedAt, source, updatedAt }`; the
 * skill's payload lives under `record.data`.
 */
export async function loadSkillStoreRecord(
  collection: string,
  key: string,
  owner?: string,
  tenantId?: string,
): Promise<Record<string, unknown> | null> {
  const remote = await artifactsDocumentsFetch(
    owner,
    `/${encodeURIComponent(skillStoreDocumentId(collection, key, owner, tenantId))}`,
    undefined,
    tenantId,
  );
  if (remote && remote.data !== undefined && typeof remote.data === 'object') {
    return remote.data as Record<string, unknown>;
  }
  const target = resolveSkillStoreLocalPath(skillStoreMirrorRoot(owner), collection, key);
  return target ? readSkillStoreRecordFile(target) : null;
}

/**
 * List the store keys of a collection, optionally narrowed to a `/`-prefix
 * (e.g. `characters/`). The remote listing queries the Mongo-backed documents
 * API; the local mirror is walked recursively so nested keys
 * (`characters/<scriptId>`) are found, then both sets are merged and sorted.
 */
export async function listSkillStoreKeys(collection: string, owner?: string, prefix?: string, tenantId?: string): Promise<string[]> {
  const keys = new Set<string>();
  const remote = await artifactsDocumentsFetch(owner, '/search', {
    method: 'POST',
    body: JSON.stringify({
      collection,
      limit: 1000,
      ...(owner ? { userId: owner } : {}),
      ...(tenantId ? { tenantId } : {}),
    }),
  }, tenantId);
  const docs = (remote && remote.documents) || remote || [];
  if (Array.isArray(docs)) {
    for (const doc of docs) {
      const raw = doc && doc.data && doc.data.key;
      if (typeof raw === 'string') keys.add(raw);
    }
  }

  const dir = resolveSkillStoreLocalPath(skillStoreMirrorRoot(owner), collection);
  if (dir) {
    const walk = (current: string, rel: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          logger.warn({ err: err instanceof Error ? err.message : String(err), collection }, 'Local skill-store listing failed');
        }
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          walk(path.join(current, entry.name), rel ? `${rel}/${entry.name}` : entry.name);
        } else if (entry.name.endsWith('.json')) {
          keys.add(rel ? `${rel}/${entry.name.slice(0, -'.json'.length)}` : entry.name.slice(0, -'.json'.length));
        }
      }
    };
    walk(dir, '');
  }

  return [...keys]
    .filter((key) => (prefix ? key.startsWith(prefix) : true))
    .sort();
}

/**
 * The caller-scoped local mirror write every store write shares.
 *
 * The address is re-verified HERE, at the file-write sink: only a resolved
 * path that stays inside `root` is written. `resolveSkillStoreLocalPath`
 * checks the same containment for its callers, but a guard only protects a
 * sink when it sits between the untrusted expression and the write itself —
 * and this is the containment shape the CodeQL path-injection barrier model
 * recognizes (`path.resolve(target).startsWith(scopeRoot)`), which a
 * `path.join(root, collection, …)` argument insulates from.
 */
export function writeSkillStoreMirrorFile(root: string, target: string, record: Record<string, unknown>): boolean {
  const resolved = path.resolve(target);
  const scopeRoot = path.resolve(root);
  if (!resolved.startsWith(scopeRoot + path.sep)) return false;
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, JSON.stringify(record, null, 2), 'utf8');
  return true;
}

/** The record id an array element carries, by the fields the store merges on. */
export function recordId(doc: unknown): string | null {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const record = doc as Record<string, unknown>;
  for (const field of ['id', '_id', 'key']) {
    const value = record[field];
    if (typeof value === 'string' && value) return value;
    if (typeof value === 'number') return String(value);
  }
  return null;
}

/** Content hash that ignores the bookkeeping fields a write stamps. */
function recordHash(doc: Record<string, unknown>): string {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(doc)) {
    if (key === '_rev' || key === '_updatedAt') continue;
    copy[key] = doc[key];
  }
  return createHash('sha256').update(JSON.stringify(copy)).digest('hex').slice(0, 16);
}

/**
 * When was this record's `_rev` written?
 *
 * The sandbox runtime's `stampForWrite` embeds the write time (base-36 ms) as
 * the second-to-last `_rev` segment, so two copies of a record can be ordered
 * by which was written later. Duplicated from `adk/shared/stage7-runtime.js`
 * rather than imported: the runtime is hand-written CommonJS loaded by spawned
 * sandbox processes that cannot resolve a TypeScript module. Returns null for
 * a `_rev` not in that shape (an API client's hand-rolled revision), which the
 * conflict rule must treat as "cannot be ordered" — falling back to the
 * mismatch check — rather than guessing an age.
 */
function revWrittenAt(doc: Record<string, unknown>): number | null {
  const rev = doc._rev;
  if (typeof rev !== 'string' || !rev) return null;
  const segments = rev.split('-');
  if (segments.length < 3) return null;
  const timeSegment = segments[segments.length - 2];
  if (!/^[0-9a-z]+$/i.test(timeSegment)) return null;
  const at = parseInt(timeSegment, 36);
  return Number.isFinite(at) && at > 0 ? at : null;
}

export interface ReconcileResult {
  records: Record<string, unknown>[];
  conflict?: { recordId: string; expectedRev: unknown; actualRev: unknown };
}

/**
 * Merge an incoming collection into the stored one by record id.
 *
 * `POST /:collection/:key` used to overwrite the stored array wholesale, which
 * meant a scheduled run and a user run each starting from the same snapshot
 * ended with one of them silently erased. Merging by id makes the payload a set
 * of records the caller owns: records it names are upserted, records it does not
 * name are left alone. Deletion stays explicit (`DELETE .../:itemId` or the
 * key-level delete), because "these records are gone" has to be said on purpose.
 *
 * A record carrying `_rev` is a record the caller read, so a changed stored
 * `_rev` is a real conflict and is reported rather than overwritten.
 */
export function reconcileCollection(
  collection: string,
  incoming: unknown,
  current: unknown,
): ReconcileResult {
  const merged = new Map<string, Record<string, unknown>>();
  for (const doc of Array.isArray(current) ? current : []) {
    const id = recordId(doc);
    if (id && doc && typeof doc === 'object') merged.set(id, doc as Record<string, unknown>);
  }

  const incomingDocs = Array.isArray(incoming) ? incoming : [];
  for (const raw of incomingDocs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const doc = raw as Record<string, unknown>;
    const id = recordId(doc);
    if (!id) continue;
    const existing = merged.get(id);
    const expected = doc._rev;
    // A stamped `_rev` embeds its write time, so two copies of a record can be
    // ordered by which was written later: the caller's copy wins only when it
    // was written after the stored one. A `_rev` that predates the stored
    // write is a record the caller read before someone else changed it — a
    // real conflict. An unorderable `_rev` (an API client's hand-rolled
    // revision) falls back to the original mismatch rule. Before the
    // write-time ordering, a save the runtime mirrored always disagreed with
    // the stored `_rev` when it changed content — the runtime re-stamps what
    // it writes — so the mirror 409'd on every modification and the two
    // copies of the key diverged permanently (audit 2 F1).
    let callerStale: boolean;
    if (existing && typeof expected === 'string' && typeof existing._rev === 'string') {
      const incomingAt = revWrittenAt(doc);
      const existingAt = revWrittenAt(existing);
      if (incomingAt !== null && existingAt !== null) {
        callerStale = incomingAt < existingAt;
      } else {
        callerStale = existing._rev !== expected;
      }
    } else {
      callerStale = false;
    }
    if (
      existing &&
      typeof expected === 'string' &&
      typeof existing._rev === 'string' &&
      callerStale &&
      recordHash(existing) !== recordHash(doc)
    ) {
      return {
        records: [...merged.values()],
        conflict: { recordId: id, expectedRev: expected, actualRev: existing._rev },
      };
    }
    merged.set(id, existing ? { ...existing, ...doc } : doc);
  }

  void collection;
  return { records: [...merged.values()] };
}

/** What one store write did: the record, whether Mongo kept it, whether the mirror kept it. */
export interface SkillStoreWriteResult {
  record: Record<string, unknown>;
  /** The artifacts (Mongo) copy accepted the write. False when unreachable. */
  persisted: boolean;
  /** Set when the local mirror write failed. */
  mirrorError?: string;
  conflict?: { recordId: string; expectedRev: unknown; actualRev: unknown };
}

/**
 * The canonical write both the skill-store API and host-side callers (event-run
 * staging) share: reconcile by record id, stamp the wrapper record, mirror to
 * the artifacts document API, and always write the local copy — the same
 * layered persistence the API's POST handler documents. Never throws; callers
 * that treat a write as best-effort read `persisted` / `mirrorError` instead.
 */
export async function writeSkillStoreRecord(opts: {
  collection: string;
  key: string;
  data: unknown;
  owner?: string;
  /** The verified tenant; absent = ownerless service run (deployment scope). */
  tenantId?: string;
  source?: string;
  persistedAt?: string;
  /** Merge `data` into the stored collection by record id (the API default). */
  reconcile?: boolean;
}): Promise<SkillStoreWriteResult> {
  const { collection, key, owner, tenantId } = opts;
  let stored: unknown;
  // Reconcile only array payloads (the ctx.store.save call sites send full
  // arrays and merge by record id). A single record — a profile, a document —
  // is not an array, and reconcileCollection would filter it down to [], which
  // silently wipes whatever was stored under the key. Whole-record replacement
  // is the correct semantics for a non-array payload, matching reconcile: false.
  if (opts.reconcile !== false && Array.isArray(opts.data)) {
    const existing = await loadSkillStoreRecord(collection, key, owner, tenantId);
    const result = reconcileCollection(collection, opts.data, existing ? existing.data : null);
    if (result.conflict) {
      return { record: {}, persisted: false, conflict: result.conflict };
    }
    stored = result.records;
  } else {
    stored = opts.data;
  }

  const record = {
    key,
    collection,
    ...(owner ? { owner } : {}),
    ...(tenantId ? { tenantId } : {}),
    data: stored,
    persistedAt: opts.persistedAt || new Date().toISOString(),
    source: opts.source || 'skill-store-api',
    updatedAt: new Date().toISOString(),
  };

  const remote = await artifactsDocumentsFetch(owner, '', {
    method: 'POST',
    body: JSON.stringify({
      id: skillStoreDocumentId(collection, key, owner, tenantId),
      tenantId: tenantId || SKILL_STORE_DEPLOYMENT_TENANT,
      collection,
      data: record,
    }),
  }, tenantId);

  // Always mirror locally, even when the remote write succeeded: a later read
  // that loses the artifacts service should still find the value.
  let mirrorError: string | undefined;
  const storeRoot = skillStoreMirrorRoot(owner);
  const target = resolveSkillStoreLocalPath(storeRoot, collection, key);
  if (target) {
    try {
      if (!writeSkillStoreMirrorFile(storeRoot, target, record)) {
        mirrorError = 'Mirror address resolved outside the store root';
        logger.error({ collection, key }, 'Local skill-store write refused');
      }
    } catch (err) {
      mirrorError = err instanceof Error ? err.message : String(err);
      logger.error({ err: mirrorError, collection, key }, 'Local skill-store write failed');
    }
  }

  return { record, persisted: remote !== null, ...(mirrorError ? { mirrorError } : {}) };
}
