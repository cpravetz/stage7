import { Request } from 'express'
import { z } from 'zod'
import { createToolSchema } from '../../types/manifest'

export const toolSchema = createToolSchema

export const pluginGenerationSchema = z.object({
  capability: z.string().optional(),
  description: z.string(),
  requirements: z.array(z.string()).optional(),
  excludeToolIds: z.array(z.string().min(1)).max(20).optional(),
  context: z.record(z.string(), z.any()).optional(),
})

export const credentialSubmissionSchema = z.object({
  credentials: z.record(z.string(), z.string()),
  storeInVault: z.boolean().optional(),
  vaultSecretId: z.string().optional(),
  idempotencyKey: z.string().optional(),
  executionId: z.string().optional(),
})

export const checkpointAnswerSchema = z.object({
  answer: z.unknown(),
  answeredBy: z.string().min(1).max(200).optional(),
})

export function getRequestedExecutionId(req: Request, body: Record<string, unknown>): string | undefined {
  const header = (req.header('x-execution-id') || req.header('x-idempotency-key') || req.header('idempotency-key'))?.trim();
  const bodyId = (body.executionId as string | undefined) || (body.idempotencyKey as string | undefined) || (body.requestId as string | undefined);
  return (header || bodyId || undefined) as string | undefined;
}
