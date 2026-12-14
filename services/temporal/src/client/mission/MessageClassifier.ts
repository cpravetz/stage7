import {
  logger,
  httpRequest as sharedHttpRequest,
  llmCallTimeoutMs as sharedLlmCallTimeoutMs,
  getBrainUrl as sharedGetBrainUrl,
} from '@stage7/shared';
import { MissionPendingInteraction } from '../../types/workflow';
import { MissionPersistence } from './MissionPersistence';

export interface MessageClassifierDeps {
  missionPersistence: MissionPersistence;
  httpRequest?: typeof sharedHttpRequest;
  llmCallTimeoutMs?: typeof sharedLlmCallTimeoutMs;
  getBrainUrl?: typeof sharedGetBrainUrl;
}

export class MessageClassifier {
  private readonly missionPersistence: MissionPersistence;
  private readonly httpRequest: typeof sharedHttpRequest;
  private readonly llmCallTimeoutMs: typeof sharedLlmCallTimeoutMs;
  private readonly getBrainUrl: typeof sharedGetBrainUrl;

  constructor(deps: MessageClassifierDeps);
  constructor(
    missionPersistence: MissionPersistence,
    httpRequest?: typeof sharedHttpRequest,
    llmCallTimeoutMs?: typeof sharedLlmCallTimeoutMs,
    getBrainUrl?: typeof sharedGetBrainUrl,
  );
  constructor(
    missionPersistenceOrDeps: MissionPersistence | MessageClassifierDeps,
    httpRequestArg?: typeof sharedHttpRequest,
    llmCallTimeoutMsArg?: typeof sharedLlmCallTimeoutMs,
    getBrainUrlArg?: typeof sharedGetBrainUrl,
  ) {
    const deps: MessageClassifierDeps = (
      missionPersistenceOrDeps
      && typeof missionPersistenceOrDeps === 'object'
      && 'missionPersistence' in missionPersistenceOrDeps
    )
      ? missionPersistenceOrDeps as MessageClassifierDeps
      : {
          missionPersistence: missionPersistenceOrDeps as MissionPersistence,
          httpRequest: httpRequestArg,
          llmCallTimeoutMs: llmCallTimeoutMsArg,
          getBrainUrl: getBrainUrlArg,
        };
    this.missionPersistence = deps.missionPersistence;
    this.httpRequest = deps.httpRequest ?? sharedHttpRequest;
    this.llmCallTimeoutMs = deps.llmCallTimeoutMs ?? sharedLlmCallTimeoutMs;
    this.getBrainUrl = deps.getBrainUrl ?? sharedGetBrainUrl;
  }

  /**
   * Classifies a user message in the context of a pending interaction.
   * Returns how the message should be handled: ANSWER (direct answer to pending question),
   * FEEDBACK (correction/feedback requiring re-plan), or UNCLEAR (needs clarification).
   */
  async classifyUserMessageForPendingInteraction(
    missionId: string,
    userMessage: string,
    pendingInteraction: MissionPendingInteraction,
  ): Promise<'ANSWER' | 'FEEDBACK' | 'UNCLEAR'> {
    if (!pendingInteraction.question) return 'UNCLEAR';

    const brainUrl = this.getBrainUrl();
    // Attribute the brain call to the mission's creator so the spend lands on
    // their ledger; with no persisted creator it falls to Brain's system bucket.
    const record = await this.missionPersistence.getPersistedMissionControlRecord(missionId).catch(() => null);
    const createdBy = record?.input?.createdBy;
    try {
      const response = await this.httpRequest(`${brainUrl}/api/brain/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(createdBy ? { userId: createdBy } : {}),
          prompt: `The mission is waiting for a user response to this question: "${pendingInteraction.question}"

The user replied: "${userMessage}"

Classify the user's reply:
- ANSWER: The user directly provides the requested information (e.g., password, credential, specific value, yes/no to a direct question)
- FEEDBACK: The user provides correction, feedback, or a different approach (e.g., "that's wrong", "use a different method", "you don't need that", "actually do X instead")
- UNCLEAR: The user asks a question, gives an ambiguous response, or the intent cannot be determined

Respond with ONLY a JSON object: {"classification": "ANSWER|FEEDBACK|UNCLEAR", "reasoning": "..."}`,
          schema: {
            type: 'object',
            properties: {
              classification: { type: 'string', enum: ['ANSWER', 'FEEDBACK', 'UNCLEAR'] },
              reasoning: { type: 'string' }
            },
            required: ['classification', 'reasoning']
          },
          temperature: 0.1,
          maxTokens: 200,
        }),
        timeoutMs: this.llmCallTimeoutMs(),
      });

      if (!response.ok) {
        logger.warn({ missionId, status: response.status }, 'Brain classification failed, defaulting to FEEDBACK');
        return 'FEEDBACK';
      }

      const result = await response.json() as { output?: { classification?: string }; classification?: string };
      const classification = result.output?.classification || result.classification;
      return (classification === 'ANSWER' || classification === 'FEEDBACK' || classification === 'UNCLEAR') ? classification : 'FEEDBACK';
    } catch (err) {
      logger.warn({ missionId, err: err instanceof Error ? err.message : String(err) }, 'Error classifying user message, defaulting to FEEDBACK');
      return 'FEEDBACK';
    }
  }
}
