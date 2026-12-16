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


export default router
