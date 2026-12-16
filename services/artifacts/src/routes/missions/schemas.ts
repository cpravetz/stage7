import { z } from 'zod';

export const MissionStateSchema = z.object({
  missionId: z.string(),
  tenantId: z.string(),
  assistantId: z.string(),
  createdBy: z.string().optional(),
  status: z.enum(['pending', 'running', 'paused', 'completed', 'failed', 'canceled', 'awaiting_review', 'incomplete']),
  controlState: z.enum(['running', 'pause_requested', 'paused', 'terminate_requested', 'terminated']).optional(),
  pendingDeletion: z.boolean().optional(),
  currentStep: z.number(),
  totalSteps: z.number(),
  history: z.array(z.any()),
  input: z.any(),
  output: z.any().optional(),
  error: z.string().optional(),
  startedAt: z.coerce.date(),
  completedAt: z.coerce.date().optional(),
  createdAt: z.coerce.date().default(() => new Date()),
  updatedAt: z.coerce.date().default(() => new Date()),
});

export const RecoveryLeaseRequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('claim'),
    ownerId: z.string().min(1).max(128),
    leaseDurationMs: z.number().int().min(10_000).max(300_000),
  }),
  z.object({
    action: z.literal('renew'),
    ownerId: z.string().min(1).max(128),
    leaseDurationMs: z.number().int().min(10_000).max(300_000),
  }),
  z.object({
    action: z.literal('release'),
    ownerId: z.string().min(1).max(128),
  }),
]);

export const MissionArtifactUploadSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  content: z.unknown().optional(),
  type: z.string().optional(),
  mediaType: z.string().optional(),
  contentEncoding: z.string().optional(),
  phaseId: z.string().optional(),
  taskId: z.string().optional(),
  purpose: z.enum(['workproduct', 'deliverable', 'execution-outcome']).optional(),
  isDeliverable: z.union([z.boolean(), z.enum(['true', 'false'])]).optional(),
  artifactId: z.string().optional(),
  version: z.union([z.string(), z.number()]).optional(),
  versionOf: z.string().optional(),
  status: z.enum(['draft']).optional(),
}).passthrough();
