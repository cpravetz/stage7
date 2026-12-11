import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Router } from 'express';
import { z } from 'zod';
import type { SkillCategory, TrajectoryAgentRole } from '@stage7/shared';
import { MissionToSkillCompiler } from '../adk/compilers/mission-skill-compiler';
import { toolRegistry } from '../utils/sharedInstance';
import { asyncHandler, requireTenantContext } from '@stage7/shared';
import { createCapabilityBudgetStore } from '../services/CapabilityBudgetStore';

const roles: TrajectoryAgentRole[] = [
  'Coordinator',
  'Researcher',
  'Creative',
  'Critic',
  'Executor',
  'Domain Expert',
  'Coder',
  'Analyst',
  'Product Manager',
];
const categories: SkillCategory[] = [
  'analytics', 'career', 'content', 'cto', 'education', 'event', 'executive',
  'finance', 'general', 'healthcare', 'hotel', 'hr', 'investment', 'legal', 'marketing',
  'product', 'restaurant', 'sales', 'scriptwriting', 'songwriting', 'sports', 'support',
];
const trajectorySchema = z.object({
  missionId: z.string().min(1).max(200),
  assistantId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  goalDescription: z.string().min(1).max(10_000),
  steps: z.array(z.object({
    stepId: z.string().min(1).max(200),
    agentRole: z.enum(roles as [TrajectoryAgentRole, ...TrajectoryAgentRole[]]),
    toolName: z.string().min(1).max(200),
    inputParameters: z.record(z.string(), z.unknown()),
    outputResult: z.record(z.string(), z.unknown()),
    executionDurationMs: z.number().nonnegative(),
    status: z.enum(['SUCCESS', 'FAILED']),
  })).max(500),
  finalDeliverableSummary: z.string().max(20_000),
  totalTokensUsed: z.number().int().nonnegative(),
});
const requestSchema = z.object({
  trajectory: trajectorySchema,
  targetSkillName: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  targetCategory: z.enum(categories as [SkillCategory, ...SkillCategory[]]),
  description: z.string().min(1).max(1000),
  authorAssistantId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  enforceStrictSchemas: z.boolean().default(true),
});

const router = Router();
router.use(requireTenantContext());
const compiler = new MissionToSkillCompiler();

router.post('/compile-skill', asyncHandler(async (req, res) => {
  const request = requestSchema.parse(req.body);
  const { module, tool } = await compiler.compileTrajectoryToADKSkill(request);
  const skillsDir = join(
    __dirname,
    '../../src/assistants',
    request.authorAssistantId,
    'skills',
    'generated',
  );
  await mkdir(skillsDir, { recursive: true });
  await writeFile(join(skillsDir, `${module.skillId}.ts`), module.typescriptSourceCode, 'utf8');

  toolRegistry.registerOrReplace(tool);

  // Runtime-compiled skills run under a capability budget (OD-35 D4): the
  // compile creates one in `generated`, and a review promotes it before any
  // dispatch succeeds.
  const budgets = createCapabilityBudgetStore();
  const budget = budgets.createGenerated({
    toolId: tool.id,
    toolName: tool.name,
    createdBy: request.authorAssistantId,
  });

  res.status(201).json({ skill: module, budget });
}));

// The promotion step of the budget workflow: generated → reviewed. A review
// settles the host allowlist and store scopes the skill may use; dispatch
// refuses budgets that are still generated, revoked, or expired.
const promoteSchema = z.object({
  budgetId: z.string().min(1).max(200),
  reviewedBy: z.string().min(1).max(200),
  allowedHosts: z.array(z.string().min(1).max(253)).max(50).optional(),
  readWriteScopes: z.array(z.string().min(1).max(200)).max(100).optional(),
  ttlDays: z.number().int().positive().max(365).optional(),
});
router.post('/promote-budget', asyncHandler(async (req, res) => {
  const body = promoteSchema.parse(req.body);
  const budget = createCapabilityBudgetStore().promote(body.budgetId, {
    reviewedBy: body.reviewedBy,
    allowedHosts: body.allowedHosts,
    readWriteScopes: body.readWriteScopes,
    ttlMs: body.ttlDays !== undefined ? body.ttlDays * 24 * 60 * 60 * 1000 : undefined,
  });
  if (!budget) {
    res.status(404).json({ error: 'No generated capability budget found for this id.' });
    return;
  }
  res.status(200).json({ budget });
}));

export default router;
