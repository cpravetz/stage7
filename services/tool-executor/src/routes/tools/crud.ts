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

export default router
