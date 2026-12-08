import { Router } from 'express';
import type { Request } from 'express';
import { AssistantExecutor } from '../services/AssistantExecutor';
import {
  AssistantDefinition,
  asyncHandler,
  DEFAULT_TENANT_ID,
  requestTenantId,
  requestUserId,
  requireTenantContext,
  Stage7Error,
  StoredKnowledgeEntry,
  AssistantKnowledgeScope,
  AssistantKnowledgeOrigin,
  logger,
  httpRequest,
  interServiceTimeoutMs,
} from '@stage7/shared';
import { assistantLoader as loader, assistantExecutor as executor, knowledgeService } from '../utils/sharedInstance';
import { registerAssistantTools } from '../shared/mcp';
import type { AssistantScope } from '../services/AssistantLoader';

type ScopedRequest = Request;

/**
 * The tenant/owner scope of a worker-pool request (multi-tenancy). The tenant
 * and owner are taken from the gateway-verified headers; a request that carries
 * neither is the unscoped service caller (seeding, internal dispatch).
 *
 * Seeded/demo assistants are written tenantless by service callers and must
 * stay visible to every tenant, so an assistant with no tenant belongs to the
 * shared catalog. Anything written under a tenant belongs to it alone.
 */
function assistantScope(req: ScopedRequest): AssistantScope {
  const tenantId = requestTenantId(req);
  const owner = requestUserId(req);
  return {
    ...(tenantId ? { tenantId } : {}),
    ...(owner ? { owner } : {}),
  };
}

/** The tenant future writes are stamped with: the verified one, or the shared catalog. */
function writeTenant(req: ScopedRequest): string {
  return requestTenantId(req) ?? DEFAULT_TENANT_ID;
}

const toolExecutorUrl = process.env.TOOL_EXECUTOR_URL || 'http://tool-executor:3500';

async function validateAssistantTools(tools: any[] | undefined) {
  if (!tools || !Array.isArray(tools)) return;
  for (const t of tools) {
    const name = typeof t === 'string' ? t : t.name;
    if (!name) continue;
    try {
      const res = await httpRequest(`${toolExecutorUrl}/api/tool-executor/tools/${encodeURIComponent(name)}`, { timeoutMs: interServiceTimeoutMs() });
      if (res.status === 404) {
        // not a registered global tool/skill — check for orphaned stub entries
        if (typeof t === 'object' && t !== null) {
          const desc = t.description as string || '';
          const schema = t.inputSchema as Record<string, unknown> | undefined;
          const props = schema?.properties as Record<string, unknown> | undefined;
          if (desc.startsWith('Run ') && props && Object.keys(props).length === 0) {
            throw Stage7Error.badRequest(`Orphaned tool binding '${name}' resolves to no registered tool and has no real definition`);
          }
        }
        // inline/custom tool with real definition — allow
        continue;
      }
      if (!res.ok) {
        throw new Error(`Tool registry returned ${res.status}`);
      }
      const tool = await res.json();
      // If tool is registered but not a skill, disallow binding it as a skill/assistant-bound item
      if (!(tool as any).isSkill) {
        throw Stage7Error.badRequest(`Cannot bind general tool '${name}' as a skill to an assistant`);
      }
    } catch (err) {
      if (err instanceof Stage7Error) throw err;
      throw Stage7Error.badRequest(`Tool validation failed for '${name}': ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export function validateCatalogIntegrity(catalog: any[]): { valid: boolean; orphaned: string[] } {
  const orphaned: string[] = [];
  for (const assistant of catalog) {
    if (!assistant || !Array.isArray(assistant.tools)) continue;
    for (const t of assistant.tools) {
      const name = typeof t === 'string' ? t : t.name;
      if (!name) continue;
      const desc = t.description as string || '';
      const schema = t.inputSchema as Record<string, unknown> | undefined;
      const props = schema?.properties as Record<string, unknown> | undefined;
      if (desc.startsWith('Run ') && props && Object.keys(props).length === 0) {
        orphaned.push(`${assistant.id || 'unknown'}:${name}`);
      }
    }
  }
  return { valid: orphaned.length === 0, orphaned };
}

const router: Router = Router();
router.use(requireTenantContext());

router.post('/assistants', asyncHandler(async (req, res) => {
  const definition = req.body as AssistantDefinition;
  if (!definition || !definition.id) {
    throw Stage7Error.badRequest('Missing assistant definition');
  }
  // Tenancy and ownership are facts from the verified identity, never the body
  // (multi-tenancy + OD-5): a client cannot create an assistant inside another
  // tenant, nor claim another user's assistant as its own.
  const verifiedTenant = requestTenantId(req as ScopedRequest);
  if (verifiedTenant) {
    definition.tenantId = verifiedTenant;
  } else if (!definition.tenantId) {
    definition.tenantId = DEFAULT_TENANT_ID;
  }
  const tokenUser = requestUserId(req as ScopedRequest);
  const ownerId = tokenUser ?? (typeof definition.ownerId === 'string' ? definition.ownerId : undefined);
  definition.ownerId = typeof ownerId === 'string' && ownerId.trim() ? ownerId.trim() : undefined;
  // A scoped caller cannot overwrite an assistant it does not own.
  const existing = loader.getScoped(definition.id, assistantScope(req as ScopedRequest));
  const conflicting = loader.get(definition.id);
  if (conflicting && !existing) {
    throw Stage7Error.notFound('Assistant not found');
  }
  if (!definition.createdAt) {
    definition.createdAt = new Date();
  }
  if (!definition.updatedAt) {
    definition.updatedAt = new Date();
  }
  if (!definition.tools) {
    definition.tools = [];
  }
  if (!definition.metadata) {
    definition.metadata = {};
  }
  if (!definition.knowledge) {
    definition.knowledge = [];
  }
  if (!definition.transactionGuidance) {
    definition.transactionGuidance = [];
  }
  // Ensure assistants never carry a persisted `model` property
  if ((definition as any).model) delete (definition as any).model;
  // Validate provided tools/skills before saving
  await validateAssistantTools(definition.tools);

  const saved = await loader.register(definition);
  if (saved.tools && saved.tools.length > 0) {
    registerAssistantTools(saved.tools);
  }
  // Keep the knowledge store in step with the definition, so a newly created
  // assistant is not missing knowledge that is already recorded against it.
  if (saved.knowledge && saved.knowledge.length > 0) {
    await knowledgeService.replaceAssistantKnowledge(saved.id, saved.knowledge, saved.tenantId, definition.ownerId);
  }
  res.status(201).json(saved);
}));

router.get('/assistants', asyncHandler(async (req, res) => {
  res.json({ assistants: loader.listScoped(assistantScope(req as ScopedRequest)) });
}));

router.get('/assistants/:id', asyncHandler(async (req, res) => {
  const assistant = loader.getScoped(req.params.id as string, assistantScope(req as ScopedRequest));
  if (!assistant) {
    throw Stage7Error.notFound('Assistant not found');
  }
  const runtime = loader.getRuntime(req.params.id as string);
  res.json({ assistant, runtime });
}));

/**
 * Knowledge the assistant would actually be given at execution time: its own
 * authored entries plus everything shared with all assistants.
 */
router.get('/assistants/:id/knowledge', asyncHandler(async (req, res) => {
  const assistant = loader.getScoped(req.params.id as string, assistantScope(req as ScopedRequest));
  if (!assistant) {
    throw Stage7Error.notFound('Assistant not found');
  }
  const knowledge = await knowledgeService.listForAssistant(assistant.id, assistant.tenantId || DEFAULT_TENANT_ID);
  res.json({ assistantId: assistant.id, knowledge });
}));

/** Full contents of the knowledge store, for the Canvas and other services. */
router.get('/knowledge', asyncHandler(async (req, res) => {
  const knowledge = await knowledgeService.listAll(writeTenant(req as ScopedRequest));
  res.json({ knowledge });
}));

/**
 * Records a knowledge entry.
 *
 * Automated acquisition of knowledge from reflective LLM output is not
 * implemented yet. This endpoint is the operator-facing write path: shared
 * entries recorded here are offered to every assistant, and assistant-scoped
 * entries only to their owner.
 */
router.post('/knowledge', asyncHandler(async (req, res) => {
  const body = req.body as Partial<StoredKnowledgeEntry>;
  if (!body.id || !body.title || !body.content) {
    throw Stage7Error.badRequest('id, title and content are required');
  }
  const scope: AssistantKnowledgeScope = body.scope === 'assistant' ? 'assistant' : 'shared';
  if (scope === 'assistant' && !body.assistantId) {
    throw Stage7Error.badRequest("assistantId is required when scope is 'assistant'");
  }
  const origin: AssistantKnowledgeOrigin = body.origin === 'authored' ? 'authored' : 'acquired';

  const saved = await knowledgeService.publish({
    id: body.id,
    title: body.title,
    content: body.content,
    source: body.source,
    tags: body.tags,
    domain: body.domain,
    assistantId: scope === 'shared' ? null : body.assistantId!,
    scope,
    origin,
  }, writeTenant(req as ScopedRequest), requestUserId(req as ScopedRequest));
  res.status(201).json(saved);
}));

router.delete('/knowledge/:id', asyncHandler(async (req, res) => {
  const removed = await knowledgeService.remove(
    req.params.id as string,
    writeTenant(req as ScopedRequest),
    requestUserId(req as ScopedRequest),
  );
  if (!removed) {
    throw Stage7Error.notFound('Knowledge entry not found');
  }
  res.status(204).send();
}));

router.put('/assistants/:id', asyncHandler(async (req, res) => {
  const updates = req.body as Partial<AssistantDefinition>;
  // Strip any user-supplied model override — assistants must not carry `model`
  if ((updates as any).model) delete (updates as any).model;
  // Tenancy and ownership are immutable through an update: a client cannot move
  // an assistant to another tenant or reassign its owner.
  delete (updates as any).tenantId;
  delete (updates as any).ownerId;
  // A scoped caller can only update an assistant inside its own scope.
  const scoped = loader.getScoped(req.params.id as string, assistantScope(req as ScopedRequest));
  if (!scoped) {
    throw Stage7Error.notFound('Assistant not found');
  }
  // validate any updated tools
  await validateAssistantTools(updates.tools);

  const updated = await loader.update(req.params.id as string, updates);
  if (!updated) {
    throw Stage7Error.notFound('Assistant not found');
  }
  // Knowledge edited through the configuration UI must reach the store, which
  // is what the executor reads at execution time. Persisting it on the
  // definition alone would have no effect on the system prompt.
  if (Array.isArray(updates.knowledge)) {
    const count = await knowledgeService.replaceAssistantKnowledge(
      req.params.id as string,
      updates.knowledge,
      updated.tenantId || DEFAULT_TENANT_ID,
      requestUserId(req as ScopedRequest),
    );
    logger.info({ assistantId: req.params.id, count }, 'Assistant knowledge updated from configuration');
  }
  if (updated.tools && updated.tools.length > 0) {
    registerAssistantTools(updated.tools);
  }
  res.json(updated);
}));

router.delete('/assistants/:id', asyncHandler(async (req, res) => {
  if (!loader.getScoped(req.params.id as string, assistantScope(req as ScopedRequest))) {
    throw Stage7Error.notFound('Assistant not found');
  }
  const existed = await loader.unregister(req.params.id as string);
  if (!existed) {
    throw Stage7Error.notFound('Assistant not found');
  }
  res.status(204).send();
}));

router.post('/assistants/:id/runtime', asyncHandler(async (req, res) => {
  const assistant = loader.getScoped(req.params.id as string, assistantScope(req as ScopedRequest));
  if (!assistant) {
    throw Stage7Error.notFound('Assistant not found');
  }
  const runtime = await loader.configureRuntime(req.params.id as string, req.body);
  res.json(runtime);
}));

router.post('/assistants/:id/execute', asyncHandler(async (req, res) => {
  const definition = loader.getScoped(req.params.id as string, assistantScope(req as ScopedRequest));
  if (!definition) {
    throw Stage7Error.notFound('Assistant not found');
  }
  const { prompt, context } = req.body as { prompt?: string; context?: Record<string, unknown> };
  if (!prompt) {
    throw Stage7Error.badRequest('Missing prompt');
  }
  // The acting user is the gateway-verified identity (OD-25 D1, review F2);
  // the executor scopes chat-driven runs to it instead of the ownerless scope.
  const userId = requestUserId(req);
  const result = await executor.execute(definition, prompt, context, userId);
  if (!result.success && result.spendRefusal) {
    // The Brain refused the run at the user's spending cap; keeping the 429
    // contract body lets the frontend's existing handler surface the
    // limit-reached notice on assistant chat (OD-5 review finding B).
    res.status(429).json(result.spendRefusal);
    return;
  }
  res.json(result);
}));

router.post('/assistants/:id/tools/execute', asyncHandler(async (req, res) => {
  const { name, arguments: args, workspaceId } = req.body as { name?: string; arguments: Record<string, unknown>; workspaceId?: string };
  if (!name) {
    throw Stage7Error.badRequest('Missing tool name');
  }
  // The assistant must belong to the caller before its tool runs on their behalf.
  if (!loader.getScoped(req.params.id as string, assistantScope(req as ScopedRequest))) {
    throw Stage7Error.notFound('Assistant not found');
  }
  const result = await executor.executeToolCall({ name, arguments: args }, req.params.id as string, workspaceId, requestUserId(req));
  if (result.spendRefusal) {
    // The tool's LLM work was refused at the user's spending cap; keeping the
    // 429 contract body lets the frontend's existing handler surface the
    // limit-reached notice on refused tool runs (OD-5 review finding B).
    res.status(429).json(result.spendRefusal);
    return;
  }
  res.json(result);
}));

export default router;
