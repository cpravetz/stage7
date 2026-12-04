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
  next();
});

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
  const doc = await service.createDocument({
    ...parsed,
    id: parsed.id || `doc-${randomUUID()}`,
    // Ownership is stamped from the verified header only (OD-25 D2).
    ...(owner ? { userId: owner } : {}),
  });
  res.status(201).json(doc);
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const doc = await service.getDocument(req.params.id as string, documentOwner(req));
  if (!doc) {
    throw Stage7Error.notFound('Document not found');
  }
  res.json(doc);
}));

router.put('/:id', asyncHandler(async (req, res) => {
  const parsed = UpdateDocumentSchema.parse(req.body);
  const doc = await service.updateDocument(req.params.id as string, parsed, documentOwner(req));
  if (!doc) {
    throw Stage7Error.notFound('Document not found');
  }
  res.json(doc);
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const existed = await service.deleteDocument(req.params.id as string, documentOwner(req));
  if (!existed) {
    throw Stage7Error.notFound('Document not found');
  }
  res.status(204).send();
}));

router.post('/search', asyncHandler(async (req, res) => {
  // Scope to the verified header owner (OD-25 D2) — a body userId is a claim,
  // so it is overwritten, and an ownerless service caller keeps the unfiltered
  // legacy query.
  const result = await service.queryDocuments({ ...req.body, userId: documentOwner(req) } as PersistenceQuery);
  res.json(result);
}));

export default router;
