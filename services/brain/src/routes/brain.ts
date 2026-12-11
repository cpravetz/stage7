import { Router } from 'express';
import { CompletionOptions } from '../services/BrainService';
import { getBrainInstance } from '../utils/sharedInstance';
import { z } from 'zod';
import { asyncHandler, healthRouter, Stage7Error, requireServiceToken, requireTenantContext } from '@stage7/shared';
import { SpendLimitReachedError, getSpendGate, MAX_SPEND_LIMITS } from '../services/SpendGate';
import { StructuredOutputSampler } from '../services/StructuredOutputSampler';
import { logger } from '../utils/logger';
import { EntityMemoryStore } from '../services/EntityMemoryStore';
import { randomUUID } from 'node:crypto';

const router: Router = Router();
router.use(requireTenantContext());
const entityMemoryExtractionSchema = z.object({
  summary: z.string().min(1).max(4000),
  preferences: z.array(z.string().min(1).max(500)).max(20),
  constraints: z.array(z.string().min(1).max(500)).max(20),
  decisions: z.array(z.string().min(1).max(500)).max(20),
});

// Shapes a model definition the router will accept. inputFormat/outputFormat
// are loose strings to match ModelFormat (string | string[]).
const modelRegistrationSchema = z.object({
  id: z.string().min(1).max(200),
  provider: z.string().min(1).max(100),
  costPer1kTokens: z.number().min(0),
  maxTokens: z.number().int().positive(),
  capabilities: z.array(z.string().min(1).max(100)).max(50),
  inputFormat: z.union([z.string().max(100), z.array(z.string().max(100)).max(10)]).optional(),
  outputFormat: z.union([z.string().max(100), z.array(z.string().max(100)).max(10)]).optional(),
});

async function getBrain() {
  return getBrainInstance();
}

router.use(healthRouter({
  service: 'brain',
  check: {
    fields: async () => {
      const brain = await getBrain();
      return { providers: brain.listProviders(), models: brain.listAvailableModels().length };
    },
  },
}));

router.post('/memory/entity', asyncHandler(async (req: any, res: any) => {
  const parsed = z.object({
    tenantId: z.string().min(1).max(200),
    entityId: z.string().min(1).max(200),
    assistantId: z.string().min(1).max(200),
    missionId: z.string().min(1).max(200),
    stageName: z.string().min(1).max(500),
    stageOutput: z.string().min(1).max(20_000),
  }).parse(req.body);
  const brain = await getBrain();
  const extraction = await brain.complete(
    `Extract durable user preferences, domain constraints, and architectural decisions from this completed mission stage. Do not infer facts that are not stated. Keep the summary concise.\n\nStage: ${parsed.stageName}\nOutput:\n${parsed.stageOutput}`,
    {
      missionId: parsed.missionId,
      maxTokens: 1200,
      temperature: 0.1,
      inputFormat: 'json',
      outputFormat: 'json',
      systemPrompt: 'Return only a JSON object with summary, preferences, constraints, and decisions. Use empty arrays when no durable fact is supported.',
    },
  );
  let decoded: unknown;
  try {
    const stripped = extraction.content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    decoded = JSON.parse(stripped);
  } catch (error) {
    throw new Error(`Brain memory extraction returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const memory = entityMemoryExtractionSchema.parse(decoded);
  const saved = await EntityMemoryStore.getInstance().upsert({
    ...memory,
    tenantId: parsed.tenantId,
    entityId: parsed.entityId,
    assistantId: parsed.assistantId,
    missionId: parsed.missionId,
  });
  res.status(201).json({ memory: saved });
}));

router.post('/complete', asyncHandler(async (req: any, res: any) => {
  const brain = await getBrain();
  const requestId = `brain_${randomUUID()}`;
  const startedAt = Date.now();
  const { prompt, options, systemPrompt, maxTokens, budget, temperature, missionId, routingSessionId, entityId, assistantId, tenantId, userId, executionId, inputFormat, outputFormat } = req.body as {
    prompt: string;
    options?: CompletionOptions;
    systemPrompt?: string;
    maxTokens?: number;
    budget?: number;
    temperature?: number;
    missionId?: string;
    routingSessionId?: string;
    entityId?: string;
    assistantId?: string;
    tenantId?: string;
    userId?: string;
    executionId?: string;
    inputFormat?: string;
    outputFormat?: string;
  };
  if (!prompt) {
    throw Stage7Error.badRequest('Missing prompt');
  }
  logger.info({ requestId, promptLength: prompt.length, executionId }, 'Brain completion request started');
  const mergedOptions: CompletionOptions = {
    schema: options?.schema,
    systemPrompt: systemPrompt ?? options?.systemPrompt,
    maxTokens: maxTokens ?? options?.maxTokens ?? 1024,
    budget: budget ?? options?.budget,
    temperature: temperature ?? options?.temperature,
    missionId,
    optimizeFor: options?.optimizeFor,
    routingSessionId: routingSessionId ?? options?.routingSessionId,
    entityId: entityId ?? options?.entityId,
    assistantId: assistantId ?? options?.assistantId,
    tenantId: tenantId ?? options?.tenantId,
    userId: userId ?? options?.userId,
    executionId: executionId ?? options?.executionId,
    inputFormat: inputFormat ?? options?.inputFormat,
    outputFormat: outputFormat ?? options?.outputFormat,
  };
  try {
    const result = await brain.complete(prompt, mergedOptions);
    logger.info({ requestId, model: result.model, provider: result.provider, durationMs: Date.now() - startedAt }, 'Brain completion request completed');
    res.json(result);
  } catch (error) {
    logger.error({ requestId, durationMs: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error) }, 'Brain completion request failed');
    // The spend-limit refusal is a caller-facing contract with its own body,
    // not a generic error: emit the exact payload the frontend builds on.
    if (error instanceof SpendLimitReachedError) {
      res.status(429).json(error.payload);
      return;
    }
    throw error;
  }
}));

router.get('/providers', asyncHandler(async (_req: any, res: any) => {
  const brain = await getBrain();
  res.json({ providers: brain.listProviders() });
}));

router.post('/validate', asyncHandler(async (req: any, res: any) => {
  const brain = await getBrain();
  const { schema, data } = req.body as { schema: unknown; data: unknown };
  if (!schema || !data) {
    throw Stage7Error.badRequest('Missing schema or data');
  }
  const parsed = z.object({ schema: z.unknown(), data: z.unknown() }).parse({ schema, data });
  const sampler = new StructuredOutputSampler(parsed.schema as z.ZodSchema);
  const validated = sampler.validate(parsed.data);
  res.json({ success: true, data: validated });
}));

router.get('/models', asyncHandler(async (_req: any, res: any) => {
  const brain = await getBrain();
  res.json({ models: brain.listAvailableModels() });
}));

router.post('/models', asyncHandler(async (req: any, res: any) => {
  const brain = await getBrain();
  const parsed = modelRegistrationSchema.safeParse(req.body);
  if (!parsed.success) {
    // A bad payload is a client error, not a server fault: reject it with a
    // 400 (asyncHandler maps Stage7Error to its status) and register nothing.
    throw Stage7Error.badRequest('Invalid model definition', { issues: parsed.error.issues });
  }
  brain.registerModel(parsed.data);
  res.status(201).json({ registered: true, model: parsed.data });
}));

router.post('/route', asyncHandler(async (req: any, res: any) => {
  const brain = await getBrain();
  const { task, maxTokens, budget } = req.body as { task: string; maxTokens?: number; budget?: number };
  if (!task) {
    throw Stage7Error.badRequest('Missing task description');
  }
  const all = brain.listAvailableModels();
  res.json({ candidates: all, count: all.length });
}));

router.get('/cache/stats', asyncHandler(async (_req: any, res: any) => {
  const brain = await getBrain();
  res.json(brain.getCacheStats());
}));

router.post('/circuit-breakers/reset', asyncHandler(async (_req: any, res: any) => {
  const brain = await getBrain();
  brain.resetCircuitBreakers();
  res.json({ reset: true });
}));

router.get('/circuit-breakers', asyncHandler(async (_req: any, res: any) => {
  const brain = await getBrain();
  res.json(brain.getCircuitBreakerStats());
}));

router.get('/logs', asyncHandler(async (_req: any, res: any) => {
  const brain = await getBrain();
  res.json(brain.getLogs());
}));

router.get('/performance', asyncHandler(async (_req: any, res: any) => {
  const brain = await getBrain();
  res.json(await brain.getPerformanceMetrics());
}));

router.post('/complaint', asyncHandler(async (req: any, res: any) => {
  const brain = await getBrain();
  const { requestId, reason, missionId } = req.body as {
    requestId: string;
    reason?: string;
    missionId?: string;
  };
  if (!requestId) {
    throw Stage7Error.badRequest('Missing requestId');
  }
  const recorded = await brain.recordComplaint(requestId);
  if (!recorded) {
    logger.warn({ requestId, reason, missionId }, 'Quality complaint referenced an unknown Brain request');
    res.status(404).json({ recorded: false, requestId, error: 'Unknown Brain requestId' });
    return;
  }
  logger.info({ requestId, reason, missionId }, 'Quality complaint recorded');
  res.json({ recorded: true, requestId });
}));

// (Validation errors are rejected inside their handlers with
// Stage7Error.badRequest; asyncHandler maps those to 400 responses.)

// Per-user LLM spending limits. The gateway already authenticates proxied
// traffic; requireServiceToken re-verifies the forwarded bearer token here so
// "me" is the verified user, never a body-supplied id.
const spendLimitUpdateSchema = z.object({
  limit: z.number().finite().positive().max(MAX_SPEND_LIMITS.perUserUsd),
  period: z.enum(['day', 'week', 'month']),
});

router.use('/spend-limits', requireServiceToken({ acceptedTypes: ['user'] }), asyncHandler(async (req: any, res: any) => {
  const gate = getSpendGate();
  const userId = req.serviceTokenPayload.sub as string;
  if (req.method === 'GET') {
    const limit = await gate.getLimit(userId);
    const usage = await gate.usage(userId);
    res.json({ limit: limit ?? null, usage: usage ?? null });
    return;
  }
  if (req.method === 'PUT') {
    const parsed = spendLimitUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      throw Stage7Error.badRequest('Invalid spending limit', { issues: parsed.error.issues });
    }
    const saved = await gate.setLimit(userId, parsed.data.limit, parsed.data.period);
    res.json({ limit: saved });
    return;
  }
  if (req.method === 'DELETE') {
    await gate.clearLimit(userId);
    res.json({ cleared: true });
    return;
  }
  throw Stage7Error.badRequest(`Method ${req.method} is not supported for spend-limits`);
}));

export default router;