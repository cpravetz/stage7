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

export default router
