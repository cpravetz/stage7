import { Router, Request, Response, NextFunction } from 'express'
import rateLimit from 'express-rate-limit'
import { z } from 'zod'
import { Tool, PluginGenerationRequest, PluginGenerationResult, CredentialRequiredError, ConfirmationRequiredError, ApprovalSummary } from '../types'
import { createToolSchema } from '../types/manifest'
import { ToolNotFoundError, ValidationError } from '../utils/errors'
import { asyncHandler, requestTenantId, requestUserId, requireTenantContext, userScopedRoot } from '@stage7/shared'
import logger from '../utils/logger'
import { toolRegistry as registry, executor, pluginGenerator as generator } from '../utils/sharedInstance'
import { readFile, readdir } from 'fs/promises'
import { join, basename } from 'path'
import { mcpToolExecutive } from '../services/MCPToolExecutive'
import { renderPermissionPrompt } from '../services/ToolPermissionService'
import { listVaultSecretNames } from '../services/PluginGenerator'
import { resolvePersistenceRoot } from '../utils/persistenceRoot'
import {
  loadSkillStoreRecord,
  listSkillStoreKeys,
  SKILL_STORE_COLLECTION,
} from '../services/skillStoreRecords'

const router: Router = Router()
router.use(requireTenantContext());

const toolSchema = createToolSchema

const pluginGenerationSchema = z.object({
  capability: z.string().optional(),
  description: z.string(),
  requirements: z.array(z.string()).optional(),
  excludeToolIds: z.array(z.string().min(1)).max(20).optional(),
  context: z.record(z.string(), z.any()).optional(),
})

function getRequestedExecutionId(req: Request, body: Record<string, unknown>): string | undefined {
  const header = (req.header('x-execution-id') || req.header('x-idempotency-key') || req.header('idempotency-key'))?.trim();
  const bodyId = (body.executionId as string | undefined) || (body.idempotencyKey as string | undefined) || (body.requestId as string | undefined);
  return (header || bodyId || undefined) as string | undefined;
}

router.post(
  '/tools',
  asyncHandler(async (req: Request, res: Response) => {
    const data = toolSchema.parse(req.body)
    const tool: Tool = {
      ...data,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    registry.registerOrReplace(tool)
    res.status(201).json(tool)
  })
)

router.put(
  '/tools/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const data = toolSchema.parse({ ...req.body, id: req.params.id })
    const existing = registry.get(req.params.id)
    const tool: Tool = {
      ...data,
      createdAt: existing?.createdAt || new Date(),
      updatedAt: new Date(),
    }
    registry.registerOrReplace(tool)
    res.json(tool)
  })
)

router.get(
  '/tools',
  asyncHandler(async (_req: Request, res: Response) => {
    const tools = registry.list().filter((t) => t.isSkill !== true);
    res.json({ tools });
  })
)

router.get(
  '/tools/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const tool = registry.get(req.params.id)
    if (!tool) {
      throw new ToolNotFoundError(req.params.id)
    }
    res.json(tool)
  })
)

router.delete(
  '/tools/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const deleted = registry.unregister(req.params.id)
    if (!deleted) {
      throw new ToolNotFoundError(req.params.id)
    }
    res.status(204).send()
  })
)

router.post(
  '/tools/:id/execute',
  asyncHandler(async (req: Request, res: Response) => {
    const tool = registry.get(req.params.id)
    if (!tool) {
      throw new ToolNotFoundError(req.params.id)
    }

    // Skills require an assistant context — reject direct execution without assistant id
    if (tool.isSkill && !req.header('x-assistant-id')) {
      throw new ValidationError('Skill execution requires assistant context (X-Assistant-Id header)');
    }

    try {
      const executionId = getRequestedExecutionId(req, req.body || {});
      // The run's user comes from the gateway-verified header, never from the
      // body: a client cannot choose whose storage it writes to (OD-25 D2).
      const bodyContext = { ...((req.body?.context ?? {}) as Record<string, unknown>) };
      delete bodyContext.userId;
      delete bodyContext.tenantId;
      const verifiedUserId = requestUserId(req);
      const verifiedTenantId = requestTenantId(req);
      const execution = await executor.executeOrRequestCredentials(
        tool,
        req.body.input || {},
        req.body.credentials,
        {
          workspaceId: req.body.workspaceId,
          assistantId: req.body.assistantId || req.header('x-assistant-id'),
          context: {
            ...bodyContext,
            ...(verifiedUserId ? { userId: verifiedUserId } : {}),
            ...(verifiedTenantId ? { tenantId: verifiedTenantId } : {}),
          },
          executionId,
          idempotencyKey: executionId,
          requestId: executionId,
        }
      )

      if (execution instanceof CredentialRequiredError) {
        res.status(428).json({ error: execution.message, request: execution.request })
        return;
      }

      const statusCode = execution.status === 'failed' ? 500 : 200
      res.status(statusCode).json(execution)
    } catch (err) {
      if (err instanceof ConfirmationRequiredError) {
        res.status(403).json({ error: err.message, toolId: err.toolId, toolName: err.toolName });
        return;
      }
      throw err;
    }
  })
)

router.post(
  '/tools/execute',
  asyncHandler(async (req: Request, res: Response) => {
    // Support both nested {tool, input, credentials} and flat {id, name, type, manifest, input, credentials, isSkill}
    const body = req.body as Record<string, unknown>;
    let tool: Partial<Tool>;
    let input: Record<string, unknown>;
    let credentials: Record<string, string> | undefined;

    if (body.tool && typeof body.tool === 'object') {
      // Nested payload: {tool, input, credentials}
      tool = body.tool as Partial<Tool>;
      input = (body.input as Record<string, unknown>) || {};
      credentials = body.credentials as Record<string, string> | undefined;
    } else {
      // Flat payload: {id, name, type, manifest, input, credentials, isSkill}
      const { tool: _tool, input: _input, credentials: _creds, ...toolFields } = body;
      tool = toolFields as Partial<Tool>;
      input = (body.input as Record<string, unknown>) || {};
      credentials = body.credentials as Record<string, string> | undefined;
    }

    if (!tool.name || !tool.type) {
      throw new ValidationError('tool.name and tool.type are required');
    }

    // Look up the registered tool/skill by name/id first so the assistant's
    // declared skill name resolves to the real implementation (code, manifest,
    // inputSchema) instead of an empty stub.
    const registered = tool.name ? registry.list().find((t) => t.name === tool.name || t.id === tool.name) : undefined;

    // The settings an operator saved against the assistant's tool binding. Without
    // this the executor built the Skill with empty configuration, so every handler
    // read its defaults and the Skill settings tab appeared to do nothing.
    const incomingConfig = (tool.externalConfig ?? (tool as { config?: Record<string, unknown> }).config) as Record<string, unknown> | undefined;

    let fullTool: Tool;
    if (registered) {
      // Clone rather than mutating: the registry holds one shared instance per
      // Skill, so writing the binding's settings onto it would leak one
      // assistant's configuration into every other assistant using that Skill.
      fullTool = { ...registered };
      // Preserve isSkill from incoming payload if provided
      if (tool.isSkill !== undefined) {
        fullTool.isSkill = tool.isSkill;
      }
      if (incomingConfig && Object.keys(incomingConfig).length > 0) {
        fullTool.externalConfig = { ...(registered.externalConfig ?? {}), ...incomingConfig };
      }
    } else {
      // Ensure the tool is registered before execution so it appears in the
      // tools catalog and can be configured via /tools before being used in a task.
      const stableId = (typeof tool.id === 'string' && tool.id.trim().length > 0 && !/^tool-\d+$/.test(tool.id))
        ? tool.id.trim()
        : `tool-${String(tool.name || 'unknown').replace(/[^a-z0-9_-]/gi, '-').toLowerCase()}`;
      const toolToRegister: Tool = {
        id: stableId,
        name: tool.name as string,
        description: (tool.description as string) || '',
        type: tool.type as Tool['type'],
        manifest: (tool.manifest as Record<string, unknown>) || {},
        inputSchema: tool.inputSchema as Record<string, unknown> | undefined,
        outputSchema: tool.outputSchema as Record<string, unknown> | undefined,
        configSchema: tool.configSchema as Record<string, unknown> | undefined,
        createdAt: new Date(),
        updatedAt: new Date(),
        isSkill: tool.isSkill ?? false,
        externalConfig: incomingConfig,
      };
      try {
        registry.registerOrReplace(toolToRegister);
      } catch (err) {
        logger.warn({ toolId: stableId, err: err instanceof Error ? err.message : String(err) }, 'Failed to register tool before execution');
      }
      fullTool = registry.get(stableId) || toolToRegister;
    }

    // If the resolved tool is a skill, require assistant context header
    if (fullTool.isSkill && !req.header('x-assistant-id') && !req.body.assistantId) {
      throw new ValidationError('Skill execution requires assistant context (X-Assistant-Id header or assistantId body field)');
    }

    try {
      const executionId = getRequestedExecutionId(req, body);
      // The run's user comes from the gateway-verified header, never from the
      // body — same rule as the per-tool route above (OD-25 D1, review F2):
      // chat-driven dispatches land here, and without this they executed
      // ownerless even when the acting user was on the wire.
      const bodyContext = { ...((req.body?.context ?? {}) as Record<string, unknown>) };
      delete bodyContext.userId;
      delete bodyContext.tenantId;
      const verifiedUserId = requestUserId(req);
      const verifiedTenantId = requestTenantId(req);
      const execution = await executor.executeOrRequestCredentials(
        fullTool,
        input,
        credentials,
        {
          workspaceId: req.body.workspaceId,
          assistantId: req.body.assistantId || req.header('x-assistant-id'),
          context: {
            ...bodyContext,
            ...(verifiedUserId ? { userId: verifiedUserId } : {}),
            ...(verifiedTenantId ? { tenantId: verifiedTenantId } : {}),
          },
          executionId,
          idempotencyKey: executionId,
          requestId: executionId,
        }
      )

      if (execution instanceof CredentialRequiredError) {
        res.status(428).json({ error: execution.message, request: execution.request });
        return;
      }

      const statusCode = execution.status === 'failed' ? 500 : 200;
      res.status(statusCode).json(execution);
    } catch (err) {
      if (err instanceof ConfirmationRequiredError) {
        res.status(403).json({ error: err.message, toolId: err.toolId, toolName: err.toolName });
        return;
      }
      throw err;
    }
  })
)

router.post(
  '/tools/resolve',
  asyncHandler(async (req: Request, res: Response) => {
    const data = pluginGenerationSchema.parse(req.body)
    const capability = data.capability?.trim() || data.description
    const actor = typeof data.context?.agentId === 'string' ? data.context.agentId : undefined
    const existing = mcpToolExecutive.resolveCapability({
      capability,
      task: data.description,
      actor,
      excludeToolIds: data.excludeToolIds,
    })

    if (existing.satisfied && existing.tool) {
      res.json({ success: true, tool: existing.tool, source: 'registered' })
      return
    }

    const discovered = await mcpToolExecutive.discoverAndRequestPermission({
      capability,
      task: data.description,
      actor,
      excludeToolIds: data.excludeToolIds,
    })
    if (discovered.satisfied && discovered.tool) {
      res.json({ success: true, tool: discovered.tool, source: 'mcp' })
      return
    }
    if (discovered.permissionRequest) {
      res.status(202).json({
        success: false,
        permissionRequired: true,
        request: discovered.permissionRequest,
        prompt: renderPermissionPrompt(discovered.permissionRequest),
        candidate: discovered.candidate,
      })
      return
    }
    if (discovered.error) {
      logger.warn(
        { capability, actor, error: discovered.error },
        'MCP discovery did not resolve tool capability; falling back to reusable plugin generation',
      )
    }

    const generated = await generator.generate({
      description: data.description,
      capability,
      requirements: data.requirements,
      context: {
        ...(data.context || {}),
        // Handed to the generator as prompt input. Reading the Vault here, at the
        // route, keeps generation itself free of extra network dependencies.
        vaultSecretNames: await listVaultSecretNames(),
      },
    })
    if (!generated.success || !generated.tool) {
      res.status(400).json({ success: false, error: generated.error || 'Tool capability could not be resolved or created.' })
      return
    }
    if (generated.tool.manifest?.requiresInstallation === true) {
      res.status(400).json({
        success: false,
        error: `Discovered '${generated.tool.name}', but it requires installation before use; no executable tool was created.`,
      })
      return
    }

    generated.tool.isSkill = false
    const deployed = await generator.deploy(generated.tool)
    if (!deployed.success) {
      logger.error({ toolId: generated.tool.id, error: deployed.error }, 'Resolved plugin deployment failed')
      res.status(500).json({
        success: false,
        error: `Plugin deployment failed: ${deployed.error || 'unknown deployment error'}`,
      })
      return
    }
    if (!registry.get(generated.tool.id)) {
      res.status(500).json({
        success: false,
        error: `Plugin deployment completed without registering tool '${generated.tool.id}' in the live catalog.`,
      })
      return
    }
    res.status(201).json({ success: true, tool: generated.tool, source: 'generated' })
  })
)

router.post(
  '/plugins/generate',
  asyncHandler(async (req: Request, res: Response) => {
    const data = pluginGenerationSchema.parse(req.body)
    const request: PluginGenerationRequest = {
      description: data.description,
      requirements: data.requirements,
      context: data.context,
    }
    const result: PluginGenerationResult = await generator.generate(request)
    if (result.success && result.tool && result.tool.manifest?.requiresInstallation !== true) {
      result.tool.isSkill = false
      const deployed = await generator.deploy(result.tool)
      if (!deployed.success) {
        logger.error({ toolId: result.tool.id, error: deployed.error }, 'Generated plugin deployment failed')
        res.status(500).json({
          success: false,
          error: `Plugin deployment failed: ${deployed.error || 'unknown deployment error'}`,
        })
        return
      }
      if (!registry.get(result.tool.id)) {
        res.status(500).json({
          success: false,
          error: `Plugin deployment completed without registering tool '${result.tool.id}' in the live catalog.`,
        })
        return
      }
      logger.info({ toolId: result.tool.id, deployPath: deployed.deployPath }, 'Generated plugin deployed and registered')
    }
    const statusCode = result.success ? 201 : 400
    res.status(statusCode).json(result)
  })
)

const credentialSubmissionSchema = z.object({
  credentials: z.record(z.string(), z.string()),
  storeInVault: z.boolean().optional(),
  vaultSecretId: z.string().optional(),
  idempotencyKey: z.string().optional(),
  executionId: z.string().optional(),
})

router.get(
  '/executions/:executionId',
  asyncHandler(async (req: Request, res: Response) => {
    const execution = await executor.getExecutionRecord(req.params.executionId)
    if (!execution) {
      throw new ToolNotFoundError(req.params.executionId)
    }
    res.json(execution)
  })
)

router.get(
  '/executions/:executionId/credential-request',
  asyncHandler(async (req: Request, res: Response) => {
    const request = await executor.getCredentialRequest(req.params.executionId)
    if (!request) {
      throw new ToolNotFoundError('credential request')
    }
    res.json(request)
  })
)

router.post(
  '/executions/:executionId/credentials',
  asyncHandler(async (req: Request, res: Response) => {
    const submission = credentialSubmissionSchema.parse(req.body)
    const result = await executor.submitCredentials(req.params.executionId, submission)

    if (result instanceof CredentialRequiredError) {
      res.status(428).json({ error: result.message, request: result.request })
      return;
    }

    const statusCode = result.status === 'completed' ? 200 : 500
    res.status(statusCode).json(result)
  })
)

router.post(
  '/tools/:id/preview',
  asyncHandler(async (req: Request, res: Response) => {
    const tool = registry.get(req.params.id)
    if (!tool) {
      throw new ToolNotFoundError(req.params.id)
    }
    const summary = executor.previewAction(tool, req.body.input || {})
    res.json({ summary })
  })
)

const referenceDataLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
})

/**
 * The reverse identity gap: the caller HAS an owner, their scope holds nothing
 * for this source, yet deployment-scoped data exists — the signature of a save
 * that landed ownerless (an identity-less run) or under a different identity.
 * The deployment data is never returned (isolation, OD-25 D2); the warning makes
 * the mismatch diagnosable instead of reading as "no data yet".
 */
const warnOnOwnerScopedEmptyWhileDeploymentDataExists = async (
  sourceId: string,
  owner: string,
  deploymentScopeHasData: () => Promise<boolean>,
): Promise<void> => {
  try {
    if (await deploymentScopeHasData()) {
      logger.warn(
        { sourceId, owner },
        'Reference picker read empty for its owner while deployment-scoped data exists for this source — a save landed outside the reader\'s scope (owner mismatch); returning empty rather than cross-scope data',
      )
    }
  } catch (err) {
    // A diagnostic that cannot run must not break the picker response.
    logger.debug({ err, sourceId }, 'Deployment-scope probe failed')
  }
}

router.get(
  '/tools/reference-data/:sourceId',
  referenceDataLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const { sourceId } = req.params
    const safeSourceId = basename(sourceId).replace(/[^a-zA-Z0-9_-]/g, '')
    const workspaceId = req.query.workspaceId as string | undefined
    // Base root: same resolution rule as the executors (utils/persistenceRoot.ts)
    // from D3 — the old /tmp/career fallback pointed at a directory nothing
    // ever wrote. Per-user storage scoping (OD-25 D2): the shared resolver
    // appends the same users/<userId> segment the runtime env injection uses,
    // so a picker reads the bytes its own user's runs wrote. With a user on
    // the request, the deployment-scoped probe paths below are skipped
    // entirely — they hold cross-user data and returning any of it would
    // break isolation.
    const owner = requestUserId(req)
    // The tenant scope rides alongside the owner (multi-tenancy): a picker read
    // never returns another tenant's records, and the canonical layer is queried
    // with the same tenant its writers stamped.
    const tenantId = requestTenantId(req)
    // An identity-less picker read is the shape that produces "save succeeded, picker
    // empty": the save lands under the run's user while this read silently serves the
    // deployment scope, which user-scoped stores never enter. The data returned is still
    // correct per the isolation rules — but the gap is named, not silent.
    if (!owner) {
      logger.warn(
        { sourceId },
        'Reference picker read without an owner identity — serving deployment-scoped data only; user-scoped saves will not appear here (is the caller going through the gateway, which stamps x-stage7-user-id from the verified token?)',
      )
    }
    const careerHome = userScopedRoot(
      process.env.ASSISTANT_HOME || resolvePersistenceRoot(),
      owner,
    )

    if (!safeSourceId) {
      res.json({
        success: true,
        data: {
          listings: [],
          source: sourceId,
          workspaceId,
        },
      })
      return
    }

    // OD-25 D6: the canonical read comes from the skill-store layer first (the
    // Mongo-backed copy via its API shape, local mirror second), so the
    // save-then-select round-trip needs no special-case seeding. The raw-file
    // probes below are demoted to a last-resort fallback for stores that were
    // only ever written as bare files.
    if (safeSourceId === 'career-resume-template-manager') {
      let templates: unknown[] = []
      const canonical = await loadSkillStoreRecord(SKILL_STORE_COLLECTION, 'templates', owner, tenantId)
      const canonicalData = canonical ? canonical.data : undefined
      if (Array.isArray(canonicalData) && canonicalData.length > 0) {
        templates = canonicalData
      } else if (canonicalData && typeof canonicalData === 'object') {
        const wrapped = canonicalData as Record<string, unknown>
        const unwrapped = wrapped.templates ?? wrapped.items ?? []
        if (Array.isArray(unwrapped) && unwrapped.length > 0) templates = unwrapped
      }
      if (templates.length === 0) {
        const templatePaths = [
          join(careerHome, 'templates.json'),
          // Shared probes only for ownerless (service) callers — never for a
          // user-scoped read, which must not see cross-user data.
          ...(owner ? [] : [
            join('/tmp', 'stage7-store', 'templates.json'),
            join('/tmp', 'career', 'templates.json'),
          ]),
        ]
        for (const tp of templatePaths) {
          try {
            const fileContent = await readFile(tp, 'utf-8')
            const data = JSON.parse(fileContent)
            if (Array.isArray(data)) templates = data
            else if (data && typeof data === 'object') templates = (data as any).templates || (data as any).items || []
            if (templates.length > 0) break
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              logger.warn({ err, sourceId, path: tp }, 'Failed to read template store')
            }
          }
        }
      }
      const filter = req.query.filter as string | undefined
      let filtered = templates
      if (filter && filter.startsWith('type=')) {
        const filterType = filter.slice(5)
        if (!/^[a-zA-Z0-9_-]+$/.test(filterType)) {
          logger.warn({ filterType }, 'Invalid filter type')
        } else {
          filtered = templates.filter((t) => t && typeof t === 'object' && (((t as any).type === filterType) || ((t as any).kind === filterType)))
        }
      }
      const listings = filtered.map((t) => ({
        value: (t as any).id || (t as any).name,
        label: (t as any).name || (t as any).id,
        type: (t as any).type || (t as any).kind,
        tags: (t as any).tags || [],
      }))
      if (owner && listings.length === 0) {
        await warnOnOwnerScopedEmptyWhileDeploymentDataExists(sourceId, owner, async () =>
          Boolean(await loadSkillStoreRecord(SKILL_STORE_COLLECTION, 'templates', undefined, tenantId)))
      }
      res.json({ success: true, data: { listings, source: sourceId, workspaceId } })
      return
    }

    // Career profiles (OD-24 D1): the canonical profiles/<profileId> store written by
    // Profile Intake and migrated read-through from the legacy profilePath keys. Each
    // saved profile becomes one option: value is the profileId the skills submit, the
    // label is the person (personal.name) or the headline when the name is absent.
    // OD-25 D6: the canonical read goes through the skill-store layer; the raw
    // per-id file probes are the last-resort fallback.
    if (safeSourceId === 'career-profiles') {
      const seenProfileIds = new Set<string>()
      const profiles: Array<{ value: string; label: string }> = []

      // Canonical: list keys under profiles/ and load each wrapper record.
      const profileKeys = await listSkillStoreKeys(SKILL_STORE_COLLECTION, owner, 'profiles/', tenantId)
      for (const storeKey of profileKeys) {
        const profileId = storeKey.slice('profiles/'.length)
        if (!profileId || seenProfileIds.has(profileId)) continue
        const record = await loadSkillStoreRecord(SKILL_STORE_COLLECTION, storeKey, owner, tenantId)
        const data = record ? record.data : undefined
        if (!data || typeof data !== 'object' || Array.isArray(data)) continue
        const personal = (data as { personal?: { name?: unknown; headline?: unknown } }).personal
        const name = typeof personal?.name === 'string' ? personal.name.trim() : ''
        const headline = typeof personal?.headline === 'string' ? personal.headline.trim() : ''
        const label = name || headline || profileId
        seenProfileIds.add(profileId)
        profiles.push({ value: profileId, label })
      }

      // Last-resort fallback: the raw per-id files under the user's home.
      if (profiles.length === 0) {
        const profilePaths = [
          join(careerHome, 'profiles'),
          // Ownerless (service) callers only — see the template probes above.
          ...(owner ? [] : [join('/tmp', 'stage7-store', 'profiles')]),
        ]
        for (const dirPath of profilePaths) {
          let entries: string[]
          try {
            entries = (await readdir(dirPath))
              .filter((f) => f.endsWith('.json'))
              .sort()
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              logger.warn({ err, sourceId, path: dirPath }, 'Failed to read profiles store directory')
            }
            continue
          }
          for (const entry of entries) {
            const profileId = entry.replace(/\.json$/, '')
            if (seenProfileIds.has(profileId)) continue
            try {
              const data = JSON.parse(await readFile(join(dirPath, entry), 'utf-8'))
              if (!data || typeof data !== 'object' || Array.isArray(data)) continue
              const personal = (data as { personal?: { name?: unknown; headline?: unknown } }).personal
              const name = typeof personal?.name === 'string' ? personal.name.trim() : ''
              const headline = typeof personal?.headline === 'string' ? personal.headline.trim() : ''
              const label = name || headline || profileId
              seenProfileIds.add(profileId)
              profiles.push({ value: profileId, label })
            } catch (err) {
              logger.warn({ err, sourceId, path: join(dirPath, entry) }, 'Failed to read profile store file')
            }
          }
          // The ASSISTANT_HOME copy is authoritative; only fall through to the shared
          // collection store when it yielded nothing.
          if (profiles.length > 0) break
        }
      }
      if (owner && profiles.length === 0) {
        await warnOnOwnerScopedEmptyWhileDeploymentDataExists(sourceId, owner, async () =>
          (await listSkillStoreKeys(SKILL_STORE_COLLECTION, undefined, 'profiles/', tenantId)).length > 0)
      }
      res.json({ success: true, data: { listings: profiles, source: sourceId, workspaceId } })
      return
    }

    // Scriptwriting cast (OD-24 D1): the shared characters/<scriptId> rosters written by
    // the Scene, Beat & Dialogue Copilot on save. Each saved character record is one
    // option, valued by name so a picked name is the cue the dialogue writer uses.
    // OD-25 D6: the picker now declares its script via x-referenceFilterField and
    // arrives here as ?filter=scriptId=<id>, so this source reads exactly the one
    // roster the picker asked for — the cross-script aggregation is gone on purpose
    // (reversed, per the spec): a cast list is per-script data, and pooling every
    // script's roster offered characters the active script never had. Without a
    // declared script the source returns an empty list. The canonical read goes
    // through the skill-store layer; the raw roster-file probe is the last-resort
    // fallback.
    if (safeSourceId === 'scriptwriting-characters') {
      const characters: Array<{ value: string; label: string }> = []
      const filter = (req.query.filter as string | undefined) || ''
      const filterMatch = /^scriptId=([A-Za-z0-9._-]+)$/.exec(filter)
      const filterScriptId = filterMatch ? filterMatch[1] : ''

      if (filterScriptId) {
        const rosterKey = `characters/${filterScriptId}`
        const canonical = await loadSkillStoreRecord(SKILL_STORE_COLLECTION, rosterKey, owner, tenantId)
        const roster = canonical && Array.isArray(canonical.data) ? canonical.data : []
        for (const record of roster) {
          if (!record || typeof record !== 'object') continue
          const recordName = (record as { name?: unknown }).name
          const name = typeof recordName === 'string' ? recordName.trim() : ''
          if (!name) continue
          characters.push({ value: name, label: name })
        }

        // Last-resort fallback: the raw per-script roster file in the user's home.
        if (characters.length === 0) {
          try {
            const data = JSON.parse(await readFile(join(careerHome, 'characters', `${filterScriptId}.json`), 'utf-8'))
            if (Array.isArray(data)) {
              for (const record of data) {
                if (!record || typeof record !== 'object') continue
                const recordName = (record as { name?: unknown }).name
                const name = typeof recordName === 'string' ? recordName.trim() : ''
                if (!name) continue
                characters.push({ value: name, label: name })
              }
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
              logger.warn({ err, sourceId, path: filterScriptId }, 'Failed to read characters store file')
            }
          }
        }
      }

      if (owner && characters.length === 0 && filterScriptId) {
        const rosterKey = `characters/${filterScriptId}`
        await warnOnOwnerScopedEmptyWhileDeploymentDataExists(sourceId, owner, async () =>
          Boolean(await loadSkillStoreRecord(SKILL_STORE_COLLECTION, rosterKey, undefined, tenantId)))
      }
      res.json({ success: true, data: { listings: characters, source: sourceId, workspaceId } })
      return
    }

    // OD-25 D6: the canonical read goes through the skill-store layer first —
    // the flat `listings/default` key the career skills write, then the source
    // id itself — and the raw-file probes are demoted to last-resort fallback.
    let listings: unknown[] = []
    const canonicalKeys = ['listings/default', safeSourceId]
    for (const storeKey of canonicalKeys) {
      if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(storeKey)) continue
      const canonical = await loadSkillStoreRecord(SKILL_STORE_COLLECTION, storeKey, owner, tenantId)
      const canonicalData = canonical ? canonical.data : undefined
      if (Array.isArray(canonicalData) && canonicalData.length > 0) {
        listings = canonicalData
        break
      }
      if (canonicalData && typeof canonicalData === 'object') {
        const wrapped = canonicalData as Record<string, unknown>
        const unwrapped =
          wrapped.listings ?? wrapped.items ??
          wrapped.ranked ?? wrapped.results ?? wrapped.data ?? []
        if (Array.isArray(unwrapped) && unwrapped.length > 0) {
          listings = unwrapped
          break
        }
      }
    }

    if (listings.length === 0) {
      const candidatePaths = [
        join(careerHome, 'listings', 'default.json'),
        // Ownerless (service) callers only: these deployment-scoped probes can
        // hold any user's data, so a user-scoped read never touches them.
        ...(owner ? [] : [
          join('/tmp', safeSourceId, 'data.json'),
          join('/tmp', 'stage7-store', `${safeSourceId}.json`),
          join('/tmp', `${safeSourceId}.json`),
          join(process.cwd(), 'store', `${safeSourceId}.json`),
        ]),
      ]

      for (const path of candidatePaths) {
        try {
          const fileContent = await readFile(path, 'utf-8')
          const data = JSON.parse(fileContent)
          if (Array.isArray(data)) {
            listings = data
          } else if (data && typeof data === 'object') {
            listings = (data as any).listings || (data as any).items || (data as any).ranked || (data as any).results || (data as any).data || []
          }
          if (Array.isArray(listings) && listings.length > 0) {
            break
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            logger.warn({ err, sourceId, path }, 'Failed to read reference data file candidate')
          }
        }
      }
    }

    if (owner && listings.length === 0) {
      await warnOnOwnerScopedEmptyWhileDeploymentDataExists(sourceId, owner, async () => {
        for (const storeKey of ['listings/default', safeSourceId]) {
          if (await loadSkillStoreRecord(SKILL_STORE_COLLECTION, storeKey, undefined, tenantId)) return true
        }
        return false
      })
    }

    res.json({
      success: true,
      data: {
        listings: Array.isArray(listings) ? listings : [],
        source: sourceId,
        workspaceId,
      },
    })
  })
)

// Clarification checkpoints (OD-35 D6): the workspace queue of runs paused on
// a question, and the answer endpoint that resolves one and resumes the work.
router.get(
  '/checkpoints',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ checkpoints: await executor.listClarificationCheckpoints() });
  })
)

const checkpointAnswerSchema = z.object({
  answer: z.unknown(),
  answeredBy: z.string().min(1).max(200).optional(),
})

router.post(
  '/checkpoints/:executionId/answer',
  asyncHandler(async (req: Request, res: Response) => {
    const body = checkpointAnswerSchema.parse(req.body);
    const execution = await executor.resumeClarification(req.params.executionId, body.answer, body.answeredBy);
    res.json({ execution });
  })
)

export default router
