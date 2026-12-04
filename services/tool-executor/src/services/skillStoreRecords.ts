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
import { httpRequest, userScopedRoot } from '@stage7/shared';
import logger from '../utils/logger';

const REMOTE_TIMEOUT_MS = Number(process.env.SKILL_STORE_TIMEOUT_MS) || 3000;

/** The artifacts service base URL, read lazily so tests and late wiring apply. */
function artifactsUrl(): string {
  return process.env.ARTIFACTS_URL || '';
}

/** The collection the sandbox runtime files every store key under. */
export const SKILL_STORE_COLLECTION = 'assistant';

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
 * for ownerless (service) callers touching pre-identity data.
 */
export function skillStoreDocumentId(collection: string, key: string, owner?: string): string {
  return owner ? `${collection}:${owner}:${key}` : `${collection}:${key}`;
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
export function artifactsDocumentsFetch(owner: string | undefined, route: string, init?: { method?: string; body?: string }): Promise<Record<string, unknown> | null> {
  const base = artifactsUrl();
  if (!base) return Promise.resolve(null);
  try {
    return httpRequest(`${base}/api/artifacts/documents${route}`, {
      headers: {
        'Content-Type': 'application/json',
        ...(owner ? { 'x-stage7-user-id': owner } : {}),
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
export async function loadSkillStoreRecord(collection: string, key: string, owner?: string): Promise<Record<string, unknown> | null> {
  const remote = await artifactsDocumentsFetch(owner, `/${encodeURIComponent(skillStoreDocumentId(collection, key, owner))}`);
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
export async function listSkillStoreKeys(collection: string, owner?: string, prefix?: string): Promise<string[]> {
  const keys = new Set<string>();
  const remote = await artifactsDocumentsFetch(owner, '/search', {
    method: 'POST',
    body: JSON.stringify({ collection, limit: 1000, ...(owner ? { userId: owner } : {}) }),
  });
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
