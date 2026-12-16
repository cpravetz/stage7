import { toolSchema, pluginGenerationSchema, credentialSubmissionSchema, checkpointAnswerSchema, getRequestedExecutionId } from './helpers'
import { Router, Request, Response, NextFunction } from "express"
import rateLimit from "express-rate-limit"
import { z } from "zod"
import { Tool, PluginGenerationRequest, PluginGenerationResult, CredentialRequiredError, ConfirmationRequiredError, ApprovalSummary } from "../../types"
import { createToolSchema } from "../../types/manifest"
import { ToolNotFoundError, ValidationError } from "../../utils/errors"
import { asyncHandler, requestTenantId, requestUserId, requireTenantContext, userScopedRoot } from "@stage7/shared"
import logger from "../../utils/logger"
import { toolRegistry as registry, executor, pluginGenerator as generator } from "../../utils/sharedInstance"
import { readFile, readdir } from "fs/promises"
import { join, basename } from "path"
import { mcpToolExecutive } from "../../services/MCPToolExecutive"
import { renderPermissionPrompt } from "../../services/ToolPermissionService"
import { listVaultSecretNames } from "../../services/PluginGenerator"
import { resolvePersistenceRoot } from "../../utils/persistenceRoot"
import { loadSkillStoreRecord, listSkillStoreKeys, SKILL_STORE_COLLECTION } from "../../services/skillStoreRecords"
const router: Router = Router()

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

export default router
