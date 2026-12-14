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
// Clarification checkpoints (OD-35 D6): the workspace queue of runs paused on
// a question, and the answer endpoint that resolves one and resumes the work.
const router: Router = Router()

router.get(
  '/checkpoints',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ checkpoints: await executor.listClarificationCheckpoints() });
  })
)

router.post(
  '/checkpoints/:executionId/answer',
  asyncHandler(async (req: Request, res: Response) => {
    const body = checkpointAnswerSchema.parse(req.body);
    const execution = await executor.resumeClarification(req.params.executionId, body.answer, body.answeredBy);
    res.json({ execution });
  })
)


export default router
