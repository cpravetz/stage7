/**
 * Skill store HTTP API.
 *
 * Skills run in spawned sandbox processes whose only durable write today is a
 * JSON file under `STORAGE_DIR`. This router gives those writes a Mongo-backed
 * home so a skill's state outlives the container: `POST/GET/DELETE
 * /api/skill-store/:collection/:key`, plus a key listing per collection.
 *
 * Persistence is layered rather than authoritative. Every write also lands in a
 * local JSON file under the caller's scoped mirror root, and a read prefers the
 * remote copy but falls back to the local one. That keeps the API usable when
 * the artifacts service is down, which is the common case in local development
 * — the whole point of the fallback is that the store never becomes a hard
 * dependency of skill execution.
 *
 * Every record is scoped to its owner (OD-25 D2): the owner arrives as the
 * gateway-stamped `x-stage7-user-id` header (the sandbox runtime forwards the
 * run's user the same way), document ids are user-qualified
 * (`assistant:<userId>:<key>`), and the local mirror lives under that user's
 * segment of the store root.
 */

import { NextFunction, Request, Response, Router } from 'express';
import rateLimit from 'express-rate-limit';
import fs from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';
import {
  requireTenantContext,
  requestUserId,
  verifyTokenWithAuthService,
} from '@stage7/shared';
import {
  artifactsDocumentsFetch,
  isValidCollectionName,
  isValidKeyName,
  SAFE_ITEM_ID,
  loadSkillStoreRecord,
  readSkillStoreRecordFile,
  resolveSkillStoreLocalPath,
  skillStoreDocumentId,
  skillStoreMirrorRoot,
} from '../services/skillStoreRecords';
import logger from '../utils/logger';

const router: Router = Router();
router.use(requireTenantContext());

// Rate limiting for skill-store API
const skillStoreLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 100, // limit each IP to 100 requests per windowMs
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests, please try again later' },
});

const skillStoreWriteLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30, // stricter limit for write operations
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many write requests, please try again later' },
});

/**
 * The name a request carries in the URL. Collections stay strictly path-safe;
 * keys may carry `/` segments (the canonical `characters/<scriptId>` shape,
 * OD-25 D6); item ids are never a store address and stay strict.
 */
function requireName(value: unknown, field: string, res: Response): string | null {
  const valid =
    field === 'collection'
      ? isValidCollectionName(value)
      : field === 'key'
        ? isValidKeyName(value)
        : typeof value === 'string' && SAFE_ITEM_ID.test(value) && !value.startsWith('.');
  if (!valid) {
    res.status(400).json({ success: false, error: `Invalid ${field}` });
    return null;
  }
  return value as string;
}

/**
 * The owner a request acts as (OD-25 D2).
 *
 * The gateway stamps `x-stage7-user-id` from the verified token sub, and the
 * sandbox runtime forwards the run's user the same way — either is a fact.
 * A request with neither must be a service-to-service call, which the existing
 * service-token semantics exempt: it presents a bearer token verified against
 * the auth service and acts on the deployment-scoped (ownerless) store. A
 * request with no identity at all is refused, so a user-facing caller can never
 * fall into the shared scope by omission.
 */
interface OwnerRequest extends Request {
  storeOwner?: string;
}

const requireStoreOwner = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const headerUser = requestUserId(req);
  if (headerUser) {
    (req as OwnerRequest).storeOwner = headerUser;
    next();
    return;
  }
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const payload = await verifyTokenWithAuthService(header.slice(7).trim());
    if (payload) {
      // Verified bearer: a service token stays ownerless (deployment scope); a
      // user token owns its own sub.
      if (payload.type === 'user' && payload.sub) {
        (req as OwnerRequest).storeOwner = payload.sub;
      }
      next();
      return;
    }
  }
  res.status(401).json({
    success: false,
    error: 'User identity required: send the x-stage7-user-id header or a service bearer token',
  });
};
router.use(requireStoreOwner);

/** The owner this request acts as, set by `requireStoreOwner`. */
function ownerOf(req: Request): string | undefined {
  return (req as OwnerRequest).storeOwner;
}

/** The read-side helpers (documentId, path resolution, mirror root, loadRecord)
 * live in `services/skillStoreRecords.ts` now, so the reference-data endpoint
 * reads the exact same canonical layer this API writes (OD-25 D6). Only the
 * write-side pieces remain here. */

function writeLocal(target: string, record: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(record, null, 2), 'utf8');
}

/**
 * Persist an updated record back to both layers. The remote write is a PUT
 * against the documents API (which merges under `data`); the local mirror is
 * rewritten unconditionally so a later read that loses the artifacts service
 * still sees the filtered array.
 */
async function saveRecord(collection: string, key: string, record: Record<string, unknown>, owner?: string): Promise<void> {
  const id = skillStoreDocumentId(collection, key, owner);
  await artifactsDocumentsFetch(owner, `/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ data: record }),
  });
  const target = resolveSkillStoreLocalPath(skillStoreMirrorRoot(owner), collection, key);
  if (target) {
    try {
      writeLocal(target, record);
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : String(err), collection, key }, 'Local skill-store item delete write failed');
    }
  }
}

/**
 * A stable identity for a record, matching the runtime's `recordId`. The
 * collection is reconciled by this value, so two runs that touch different
 * records both survive; the same record is the only thing that can conflict.
 */
function recordId(doc: unknown): string | null {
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

interface ReconcileResult {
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
function reconcileCollection(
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
    if (
      existing &&
      typeof expected === 'string' &&
      typeof existing._rev === 'string' &&
      existing._rev !== expected &&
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

router.post('/:collection/:key', skillStoreWriteLimiter, async (req, res) => {
  const owner = ownerOf(req);
  const collection = requireName(req.params.collection, 'collection', res);
  if (!collection) return;
  const key = requireName(req.params.key, 'key', res);
  if (!key) return;

  const body = req.body ?? {};
  const data = body.data !== undefined ? body.data : body;

  // Reconcile against whatever is stored now, not against what the caller last
  // saw. A client that sends a full array (the ~60 `ctx.store.save` call sites)
  // and a client that sends one record both land here and mean the same thing:
  // upsert these records.
  let stored: unknown;
  if (body.reconcile !== false) {
    const existing = await loadSkillStoreRecord(collection, key, owner);
    const result = reconcileCollection(collection, data, existing ? existing.data : null);
    if (result.conflict) {
      res.status(409).json({
        success: false,
        error: 'Store conflict: the record changed since it was read',
        conflict: result.conflict,
        collection,
        key,
      });
      return;
    }
    stored = result.records;
  } else {
    stored = data;
  }

  // The wrapper record carries its owner so a document query can filter on it
  // without parsing the id (OD-25 D2).
  const record = {
    key,
    collection,
    ...(owner ? { owner } : {}),
    data: stored,
    persistedAt: body.persistedAt || new Date().toISOString(),
    source: body.source || 'skill-store-api',
    updatedAt: new Date().toISOString(),
  };

  const remote = await artifactsDocumentsFetch(owner, '', {
    method: 'POST',
    body: JSON.stringify({
      id: skillStoreDocumentId(collection, key, owner),
      tenantId: 'stage7',
      collection,
      data: record,
    }),
  });

  // Always mirror locally, even when the remote write succeeded: a later read
  // that loses the artifacts service should still find the value. A mirror
  // failure rides in the response (OD-25 D4) instead of surfacing only in the
  // service log — the caller can then tell a fully persisted write from one
  // that lives only in this service's local mirror.
  let mirrorError: string | undefined;
  const target = resolveSkillStoreLocalPath(skillStoreMirrorRoot(owner), collection, key);
  if (target) {
    try {
      writeLocal(target, record);
    } catch (err) {
      mirrorError = err instanceof Error ? err.message : String(err);
      logger.error({ err: mirrorError, collection, key }, 'Local skill-store write failed');
    }
  }

  res.status(201).json({
    success: true,
    persisted: remote !== null,
    ...(mirrorError ? { mirrorError } : {}),
    ...record,
  });
});

router.get('/:collection/:key', skillStoreLimiter, async (req, res) => {
  const owner = ownerOf(req);
  const collection = requireName(req.params.collection, 'collection', res);
  if (!collection) return;
  const key = requireName(req.params.key, 'key', res);
  if (!key) return;

  const remote = await artifactsDocumentsFetch(owner, `/${encodeURIComponent(skillStoreDocumentId(collection, key, owner))}`);
  if (remote && remote.data !== undefined) {
    return res.json({ success: true, source: 'artifacts', ...remote });
  }

  const target = resolveSkillStoreLocalPath(skillStoreMirrorRoot(owner), collection, key);
  const local = target ? readSkillStoreRecordFile(target) : null;
  if (!local) {
    return res.status(404).json({ success: false, error: 'Key not found' });
  }
  res.json({ success: true, source: 'local', ...local });
});

// Registered before the key-level delete below so the three-segment path is always
// matched by this handler. Express' default `:key` pattern stops at a `/`, so the
// two-segment route would not match anyway, but the explicit order keeps intent
// unambiguous if a wildcard is ever added at mount time.
router.delete('/:collection/:key/:itemId', skillStoreWriteLimiter, async (req, res) => {
  const owner = ownerOf(req);
  const collection = requireName(req.params.collection, 'collection', res);
  if (!collection) return;
  const key = requireName(req.params.key, 'key', res);
  if (!key) return;
  const itemId = requireName(req.params.itemId, 'itemId', res);
  if (!itemId) return;

  const record = await loadSkillStoreRecord(collection, key, owner);
  if (!record || !Array.isArray(record.data)) {
    // Nothing to filter: the key either doesn't exist or doesn't hold an array.
    // Report success — delete is idempotent and the UX must not surface a 404.
    return res.json({ success: true, removed: false, collection, key, itemId });
  }

  const items = record.data as unknown[];
  const before = items.length;
  const remaining = items.filter(
    (item) => !(item && typeof item === 'object' && (
      (item as Record<string, unknown>).id === itemId ||
      (item as Record<string, unknown>).name === itemId
    )),
  );
  const removed = remaining.length < before;

  if (removed) {
    record.data = remaining;
    record.updatedAt = new Date().toISOString();
    await saveRecord(collection, key, record, owner);
  }

  res.json({ success: true, removed, collection, key, itemId, remaining: remaining.length });
});

router.delete('/:collection/:key', skillStoreWriteLimiter, async (req, res) => {
  const owner = ownerOf(req);
  const collection = requireName(req.params.collection, 'collection', res);
  if (!collection) return;
  const key = requireName(req.params.key, 'key', res);
  if (!key) return;

  await artifactsDocumentsFetch(owner, `/${encodeURIComponent(skillStoreDocumentId(collection, key, owner))}`, { method: 'DELETE' });

  const target = resolveSkillStoreLocalPath(skillStoreMirrorRoot(owner), collection, key);
  let removedLocal = false;
  if (target) {
    try {
      if (fs.existsSync(target)) {
        fs.unlinkSync(target);
        removedLocal = true;
      }
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err), collection, key }, 'Local skill-store delete failed');
    }
  }

  // Report success even when nothing existed: delete is idempotent, and the
  // delete-buttons UX should not surface a 404 for an already-gone key.
  res.json({ success: true, removedLocal });
});

router.get('/:collection', skillStoreLimiter, async (req, res) => {
  const owner = ownerOf(req);
  const collection = requireName(req.params.collection, 'collection', res);
  if (!collection) return;

  const keys = new Set<string>();
  // A user-scoped listing queries only that user's documents (OD-25 D2); an
  // ownerless service caller keeps the legacy whole-collection listing.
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
    try {
      if (fs.existsSync(dir)) {
        for (const file of fs.readdirSync(dir)) {
          if (file.endsWith('.json')) keys.add(file.slice(0, -'.json'.length));
        }
      }
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err), collection }, 'Local skill-store listing failed');
    }
  }

  res.json({ success: true, collection, keys: [...keys].sort() });
});

export default router;
