import { Router } from 'express';
import { artifactsService as service } from '../services/ArtifactsService';
import { asyncHandler, Stage7Error } from '@stage7/shared';
import { PersistenceQuery } from '../types';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';

const router: Router = Router();
router.use(asyncHandler(async (_req, _res, next) => {
  await service.ready();
  if (!service.isPersistenceAvailable()) {
    throw new Stage7Error('Artifacts persistence is unavailable; refusing volatile storage', 503);
  }
  next();
}));

router.use((req, res, next) => {
  const authenticatedTenant = typeof req.headers['x-stage7-tenant-id'] === 'string'
    ? req.headers['x-stage7-tenant-id'].trim()
    : '';
  const bodyTenant = req.body && typeof req.body === 'object' && typeof (req.body as any).tenantId === 'string'
    ? (req.body as any).tenantId.trim()
    : '';
  const queryTenant = typeof req.query.tenantId === 'string' ? req.query.tenantId.trim() : '';
  if (authenticatedTenant && ((bodyTenant && bodyTenant !== authenticatedTenant) || (queryTenant && queryTenant !== authenticatedTenant))) {
    res.status(403).json({ error: 'Tenant mismatch', code: 'TENANT_MISMATCH' });
    return;
  }
  // A user request with no token tenant is refused: an unauthenticated tenant
  // value in the body is a claim, and scoping it would let one user write into
  // any tenant they named. Service callers (no identity header) stay unscoped.
  if (typeof req.headers['x-stage7-user-id'] === 'string' && req.headers['x-stage7-user-id'].trim() && !authenticatedTenant) {
    res.status(403).json({ error: 'Tenant context is required', code: 'TENANT_CONTEXT_MISSING' });
    return;
  }
  next();
});

/**
 * The tenant a document operation is scoped to. The verified header wins; a
 * service caller with no identity header keeps the legacy unscoped behaviour
 * (undefined = no tenant filter), and its body/query tenant is honoured so
 * the scheduler/mission runner can target a tenant explicitly. GET and DELETE
 * carry no body, so the query string is the only explicit-tenant channel a
 * service caller has on those routes (OD-54 rework: without it, a headerless
 * by-id read/delete was unscoped and matched every tenant's document).
 */
const documentTenant = (req: { headers: Record<string, unknown>; body?: unknown; query?: unknown }): string | undefined => {
  const header = req.headers['x-stage7-tenant-id'];
  const verified = typeof header === 'string' ? header.trim() : '';
  if (verified) return verified;
  const body = req.body && typeof req.body === 'object' ? (req.body as { tenantId?: unknown }).tenantId : undefined;
  if (typeof body === 'string' && body.trim()) return body.trim();
  const query = (req as { query?: { tenantId?: unknown } }).query?.tenantId;
  return typeof query === 'string' && query.trim() ? query.trim() : undefined;
};

const CreateDocumentSchema = z.object({
  id: z.string().optional(),
  tenantId: z.string(),
  collection: z.string(),
  data: z.record(z.string(), z.unknown()),
});

const UpdateDocumentSchema = z.object({
  data: z.record(z.string(), z.unknown()).optional(),
});

/**
 * The document's owner (OD-25 D2) — read only from the `x-stage7-user-id`
 * header the gateway stamps from the verified token (and which the skill-store
 * API forwards for its own callers). A body value is a claim, never a fact, so
 * the schema above deliberately does not accept one. No header means an
 * ownerless service caller: the document is written/read without an owner,
 * which is exactly the legacy behavior.
 */
const documentOwner = (req: { headers: Record<string, unknown> }): string | undefined => {
  const header = req.headers['x-stage7-user-id'];
  const owner = typeof header === 'string' ? header.trim() : '';
  return owner || undefined;
};

router.post('/', asyncHandler(async (req, res) => {
  const parsed = CreateDocumentSchema.parse(req.body);
  const owner = documentOwner(req);
  // The tenant is always the verified one; a service caller's body tenant is
  // honoured only when it presents no identity (see documentTenant). A document
  // can never be written tenantless by a user.
  const tenantId = documentTenant({ headers: req.headers, body: parsed });
  const doc = await service.createDocument({
    ...parsed,
    ...(tenantId ? { tenantId } : {}),
    id: parsed.id || `doc-${randomUUID()}`,
    // Ownership is stamped from the verified header only (OD-25 D2).
    ...(owner ? { userId: owner } : {}),
  });
  res.status(201).json(doc);
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const doc = await service.getDocument(req.params.id as string, documentOwner(req), documentTenant(req));
  if (!doc) {
    throw Stage7Error.notFound('Document not found');
  }
  res.json(doc);
}));

router.put('/:id', asyncHandler(async (req, res) => {
  const parsed = UpdateDocumentSchema.parse(req.body);
  const doc = await service.updateDocument(
    req.params.id as string,
    parsed,
    documentOwner(req),
    documentTenant(req),
  );
  if (!doc) {
    throw Stage7Error.notFound('Document not found');
  }
  res.json(doc);
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const existed = await service.deleteDocument(
    req.params.id as string,
    documentOwner(req),
    documentTenant(req),
  );
  if (!existed) {
    throw Stage7Error.notFound('Document not found');
  }
  res.status(204).send();
}));

router.post('/search', asyncHandler(async (req, res) => {
  // Scope to the verified header owner and tenant (OD-25 D2, multi-tenancy) — a
  // body userId/tenantId is a claim, so it is overwritten, and an ownerless
  // service caller keeps the unfiltered legacy query.
  const result = await service.queryDocuments({
    ...req.body,
    userId: documentOwner(req),
    tenantId: documentTenant({ headers: req.headers, body: req.body }),
  } as PersistenceQuery);
  res.json(result);
}));

export default router;
