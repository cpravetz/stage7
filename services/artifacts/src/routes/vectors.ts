import { Router } from 'express';
import type { Request } from 'express';
import { artifactsService as service } from '../services/ArtifactsService';
import { MAX_VECTOR_DIM } from '../services/MongoStore';
import { asyncHandler, requestTenantId, requestUserId, requireTenantContext, Stage7Error } from '@stage7/shared';
import { z } from 'zod';

const router: Router = Router();
router.use(requireTenantContext());
router.use(asyncHandler(async (_req, _res, next) => {
  await service.ready();
  if (!service.isPersistenceAvailable()) {
    throw new Stage7Error('Artifacts persistence is unavailable; refusing volatile storage', 503);
  }
  next();
}));

// Filter values are restricted to primitives: they are compared against
// document fields, and arbitrary nested objects have no meaning here while
// giving clients a free place to stash operator-shaped payloads.
const filterSchema = z.record(z.string().max(64), z.union([z.string().max(512), z.number(), z.boolean()])).optional();

const UpsertVectorSchema = z.object({
  vector: z.array(z.number().finite()).min(1).max(MAX_VECTOR_DIM),
  model: z.string().max(128).optional(),
  dim: z.number().int().optional(),
  contentHash: z.string().max(256).optional(),
  collection: z.string().max(128).optional(),
  filter: filterSchema,
});

const SearchVectorsSchema = z.object({
  collection: z.string().max(128),
  query: z.array(z.number().finite()).min(1).max(MAX_VECTOR_DIM),
  model: z.string().max(128).optional(),
  limit: z.number().int().positive().max(100).optional(),
  filter: filterSchema,
  minScore: z.number().min(-1).max(1).optional(),
});

/**
 * Whether a stored vector's own scope admits the caller. A scoped caller only
 * sees vectors tagged with its tenant/owner; an unscoped service caller sees
 * everything (legacy behaviour). A legacy vector with no scope tag is only
 * visible to an unscoped caller.
 */
function vectorInScope(
  vector: { tenantId?: string; userId?: string },
  req: Request,
): boolean {
  const tenantId = requestTenantId(req);
  const userId = requestUserId(req);
  if (tenantId && vector.tenantId !== tenantId) return false;
  if (userId && vector.userId !== userId) return false;
  return true;
}

/** Stores or replaces a vector and its model/dim/contentHash metadata. */
router.put('/:id', asyncHandler(async (req, res) => {
  const { vector, ...meta } = UpsertVectorSchema.parse(req.body);
  // Tenancy/ownership are facts from the verified request, never from the body:
  // a caller cannot write a vector into a scope it does not belong to.
  const tenantId = requestTenantId(req);
  const userId = requestUserId(req);
  await service.upsertVector(req.params.id as string, vector, {
    ...meta,
    ...(tenantId ? { tenantId } : {}),
    ...(userId ? { userId } : {}),
  });
  res.status(204).send();
}));

/** Cosine search over stored vectors; `model` mismatching vectors are excluded. */
router.post('/search', asyncHandler(async (req, res) => {
  const parsed = SearchVectorsSchema.parse(req.body);
  const results = await service.searchVectors({
    ...parsed,
    ...(requestTenantId(req) ? { tenantId: requestTenantId(req) } : {}),
    ...(requestUserId(req) ? { userId: requestUserId(req) } : {}),
  });
  res.json({ results });
}));

/** A stored vector and its metadata, for content-hash skip decisions. */
router.get('/:id', asyncHandler(async (req, res) => {
  const vector = await service.getVector(req.params.id as string);
  if (!vector || !vectorInScope(vector, req)) {
    throw Stage7Error.notFound('Vector not found');
  }
  res.json(vector);
}));

/** Removes a stored vector (e.g. cap eviction or knowledge deletion). */
router.delete('/:id', asyncHandler(async (req, res) => {
  const vector = await service.getVector(req.params.id as string);
  // A scoped caller may only remove a vector it owns; an out-of-scope id reads
  // as absent rather than revealing that another tenant's vector exists.
  if (!vector || !vectorInScope(vector, req)) {
    throw Stage7Error.notFound('Vector not found');
  }
  const existed = await service.deleteVector(req.params.id as string);
  if (!existed) {
    throw Stage7Error.notFound('Vector not found');
  }
  res.status(204).send();
}));

export default router;
