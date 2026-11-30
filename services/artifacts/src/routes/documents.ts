import { Router } from 'express';
import { artifactsService as service } from '../services/ArtifactsService';
import { asyncHandler, Stage7Error } from '@stage7/shared';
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

router.post('/', asyncHandler(async (req, res) => {
  const parsed = CreateDocumentSchema.parse(req.body);
  const doc = await service.createDocument({
    ...parsed,
    id: parsed.id || `doc-${randomUUID()}`,
  });
  res.status(201).json(doc);
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const doc = await service.getDocument(req.params.id as string);
  if (!doc) {
    throw Stage7Error.notFound('Document not found');
  }
  res.json(doc);
}));

router.put('/:id', asyncHandler(async (req, res) => {
  const parsed = UpdateDocumentSchema.parse(req.body);
  const doc = await service.updateDocument(req.params.id as string, parsed);
  if (!doc) {
    throw Stage7Error.notFound('Document not found');
  }
  res.json(doc);
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const existed = await service.deleteDocument(req.params.id as string);
  if (!existed) {
    throw Stage7Error.notFound('Document not found');
  }
  res.status(204).send();
}));

router.post('/search', asyncHandler(async (req, res) => {
  const result = await service.queryDocuments(req.body);
  res.json(result);
}));

export default router;
