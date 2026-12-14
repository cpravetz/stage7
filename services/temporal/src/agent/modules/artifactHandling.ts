import { MissionArtifact, MissionArtifactSchema, logger } from '@stage7/shared';
import { z } from 'zod';
import type { BrainClient } from '../../brain/BrainClient';
import type { PromptTaskRequest } from './agentTypes';

/**
 * Ask the Brain to regenerate substantive content for artifacts that were
 * produced but failed content validation (e.g. only headings/comments).
 * Returns the remediated artifacts or null when no Brain client is
 * available or remediation was not possible.
 */
export async function remediateArtifactContent(
  agentId: string,
  taskId: string,
  request: PromptTaskRequest,
  existing: MissionArtifact[],
  invalidNames: string[],
  context: { missionId: string; brainClient: BrainClient | null; logger: any },
): Promise<MissionArtifact[] | null> {
  if (!context.brainClient || invalidNames.length === 0) return null;
  const prompt = [
    `The following artifacts were produced but lack substantive content: ${invalidNames.join(', ')}.`,
    'Regenerate each artifact with real, non-empty content that fulfills the task intent.',
    'Return a JSON array of artifacts with { name, type, content, purpose, isDeliverable }.',
    'Do not return headings, comments, or placeholders only.',
  ].join('\n');
  const schema = z.array(MissionArtifactSchema);
  try {
    const result = await context.brainClient.complete({
      prompt,
      systemPrompt: 'You are an artifact remediation assistant. Produce substantive content only.',
      schema,
      requirements: {
        routingSessionId: `${context.missionId}:task:${request.phaseId || ''}:${taskId}`,
        missionId: context.missionId,
      },
      mode: 'verify',
    });
    return result.value;
  } catch (err) {
    (context.logger ?? logger).warn(
      { taskId, err: err instanceof Error ? err.message : String(err) },
      'Brain artifact remediation failed; keeping existing artifacts',
    );
    return null;
  }
}

/**
 * Ask the Brain to review produced artifacts against the task intent and
 * report which expected artifacts are accepted or rejected as completed
 * deliverables. Returns null when no Brain client is available or the
 * review was not possible.
 */
export async function reviewArtifactAcceptance(
  agentId: string,
  taskId: string,
  request: PromptTaskRequest,
  artifacts: MissionArtifact[],
  expectedArtifacts: string[],
  context: { missionId: string; brainClient: BrainClient | null; logger: any },
): Promise<{ accepted: string[]; rejected: string[]; reason?: string } | null> {
  if (!context.brainClient || expectedArtifacts.length === 0) return null;
  const reviewArtifacts = artifacts.filter((artifact) =>
    expectedArtifacts.includes(artifact.name),
  );
  if (reviewArtifacts.length === 0) return { accepted: [], rejected: [] };
  const prompt = [
    `You are reviewing artifacts produced by task "${taskId}".`,
    `Task intent: ${request.prompt.slice(0, 2_000)}`,
    'For each artifact below, determine whether it fulfills the task intent and is acceptable as a completed deliverable.',
    'Return a JSON object: {"accepted":["artifact-name-1"],"rejected":["artifact-name-2"],"reason":"explanation if any rejected"}',
    'An artifact is rejected if it does not fulfill the task intent, is incomplete, or is a placeholder/boilerplate.',
    'Artifacts to review:',
    ...reviewArtifacts.map((artifact) => `- ${artifact.name} (${artifact.type}): ${typeof artifact.content === 'string' ? artifact.content.slice(0, 20_000) : artifact.url || '(no content)'}${typeof artifact.content === 'string' && artifact.content.length > 20_000 ? '\n[Content truncated for review; do not conclude that requirements are missing from the unseen portion.]' : ''}`),
  ].join('\n');
  const schema = z.object({
    accepted: z.array(z.string()),
    rejected: z.array(z.string()),
    reason: z.string().optional(),
  });
  try {
    const result = await context.brainClient.complete({
      prompt,
      systemPrompt: 'You are an artifact acceptance reviewer. Judge each artifact against the task intent.',
      schema,
      requirements: {
        routingSessionId: `${context.missionId}:artifact-acceptance:${request.phaseId || ''}:${taskId}`,
        missionId: context.missionId,
      },
      mode: 'review',
    });
    return result.value;
  } catch (err) {
    (context.logger ?? logger).warn(
      { taskId, err: err instanceof Error ? err.message : String(err) },
      'Artifact acceptance review failed; treating artifacts as accepted',
    );
    return null;
  }
}
