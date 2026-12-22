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
import {
  requestTenantId,
  requestUserId,
  requireTenantContext,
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
  writeSkillStoreMirrorFile,
  writeSkillStoreRecord,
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
  storeTenant?: string;
}

const requireStoreOwner = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const headerUser = requestUserId(req);
  const headerTenant = requestTenantId(req);
  if (headerUser) {
    (req as OwnerRequest).storeOwner = headerUser;
    if (headerTenant) (req as OwnerRequest).storeTenant = headerTenant;
    next();
    return;
  }
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const payload = await verifyTokenWithAuthService(header.slice(7).trim());
    if (payload) {
      // Verified bearer: a service token stays ownerless (deployment scope); a
      // user token owns its own sub and is scoped to its own tenant.
      if (payload.type === 'user' && payload.sub) {
        (req as OwnerRequest).storeOwner = payload.sub;
        if (typeof payload.tenantId === 'string' && payload.tenantId.trim()) {
          (req as OwnerRequest).storeTenant = payload.tenantId.trim();
        }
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

/** The tenant this request acts under; undefined = ownerless deployment scope. */
function tenantOf(req: Request): string | undefined {
  return (req as OwnerRequest).storeTenant;
}

/** The read-side helpers (documentId, path resolution, mirror root, loadRecord)
 * live in `services/skillStoreRecords.ts` now, so the reference-data endpoint
 * reads the exact same canonical layer this API writes (OD-25 D6). The write
 * side (reconcile, wrapper record, remote + local mirror) is shared there too:
 * `writeSkillStoreRecord` keeps host-side callers — event-run staging — landing
 * records identical to this API's. */

/**
 * Persist an updated record back to both layers. The remote write is a PUT
 * against the documents API (which merges under `data`); the local mirror is
 * rewritten unconditionally so a later read that loses the artifacts service
 * still sees the filtered array.
 */
async function saveRecord(collection: string, key: string, record: Record<string, unknown>, owner?: string, tenantId?: string): Promise<void> {
  const id = skillStoreDocumentId(collection, key, owner, tenantId);
  await artifactsDocumentsFetch(owner, `/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ data: record }),
  }, tenantId);
  const target = resolveSkillStoreLocalPath(skillStoreMirrorRoot(owner), collection, key);
  if (target) {
    try {
      if (!writeSkillStoreMirrorFile(skillStoreMirrorRoot(owner), target, record)) {
        logger.error({ collection, key }, 'Local skill-store item delete write refused: address resolved outside the store root');
      }
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : String(err), collection, key }, 'Local skill-store item delete write failed');
    }
  }
}

router.post('/:collection/:key', skillStoreWriteLimiter, async (req, res) => {
  const owner = ownerOf(req);
  const tenantId = tenantOf(req);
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
  const result = await writeSkillStoreRecord({
    collection,
    key,
    data,
    owner,
    ...(tenantId ? { tenantId } : {}),
    ...(body.source ? { source: body.source } : {}),
    ...(body.persistedAt ? { persistedAt: body.persistedAt } : {}),
    ...(body.reconcile === false ? { reconcile: false } : {}),
  });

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

  res.status(201).json({
    success: true,
    persisted: result.persisted,
    ...(result.mirrorError ? { mirrorError: result.mirrorError } : {}),
    ...result.record,
  });
});

router.get('/:collection/:key', skillStoreLimiter, async (req, res) => {
  const owner = ownerOf(req);
  const tenantId = tenantOf(req);
  const collection = requireName(req.params.collection, 'collection', res);
  if (!collection) return;
  const key = requireName(req.params.key, 'key', res);
  if (!key) return;

  const remote = await artifactsDocumentsFetch(
    owner,
    `/${encodeURIComponent(skillStoreDocumentId(collection, key, owner, tenantId))}`,
    undefined,
    tenantId,
  );
  if (remote && remote.data !== undefined) {
    return res.json({ success: true, source: 'artifacts', ...remote });
  }

  const target = resolveSkillStoreLocalPath(skillStoreMirrorRoot(owner), collection, key);
  const local = target ? readSkillStoreRecordFile(target) : null;
  if (!local) {
    // 200 with a null record so "key does not exist yet" is a state the caller
    // can read, not an error (a 404 conflates "never written" with "wrong
    // owner/tenant" and pollutes the frontend console). Consumers that need
    // true 404 semantics must check explicitly.
    return res.json({ success: true, record: null });
  }
  res.json({ success: true, source: 'local', ...local });
});

// Registered before the key-level delete below so the three-segment path is always
// matched by this handler. Express' default `:key` pattern stops at a `/`, so the
// two-segment route would not match anyway, but the explicit order keeps intent
// unambiguous if a wildcard is ever added at mount time.
router.delete('/:collection/:key/:itemId', skillStoreWriteLimiter, async (req, res) => {
  const owner = ownerOf(req);
  const tenantId = tenantOf(req);
  const collection = requireName(req.params.collection, 'collection', res);
  if (!collection) return;
  const key = requireName(req.params.key, 'key', res);
  if (!key) return;
  const itemId = requireName(req.params.itemId, 'itemId', res);
  if (!itemId) return;

  const record = await loadSkillStoreRecord(collection, key, owner, tenantId);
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
    await saveRecord(collection, key, record, owner, tenantId);
  }

  res.json({ success: true, removed, collection, key, itemId, remaining: remaining.length });
});

router.delete('/:collection/:key', skillStoreWriteLimiter, async (req, res) => {
  const owner = ownerOf(req);
  const tenantId = tenantOf(req);
  const collection = requireName(req.params.collection, 'collection', res);
  if (!collection) return;
  const key = requireName(req.params.key, 'key', res);
  if (!key) return;

  await artifactsDocumentsFetch(
    owner,
    `/${encodeURIComponent(skillStoreDocumentId(collection, key, owner, tenantId))}`,
    { method: 'DELETE' },
    tenantId,
  );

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
  const tenantId = tenantOf(req);
  const collection = requireName(req.params.collection, 'collection', res);
  if (!collection) return;

  const keys = new Set<string>();
  // A user-scoped listing queries only that user's documents (OD-25 D2); an
  // ownerless service caller keeps the legacy whole-collection listing. The
  // tenant filter rides along so a listing never crosses a tenant boundary.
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
