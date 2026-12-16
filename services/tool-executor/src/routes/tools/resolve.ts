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

export default router
