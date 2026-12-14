import type { SpendLimitRefusalPayload } from '@stage7/shared';

export interface ConversationMessage {
  role: string;
  content: string;
}

export interface BrainCallResult {
  ok: boolean;
  error?: string;
  content?: string;
  tokensUsed?: number;
  spendRefusal?: SpendLimitRefusalPayload;
}
