import { ModelRouter } from '../ModelRouter';
import {
  SpendGate,
  SpendLimitReachedError,
  getSpendGate,
  type SpendReservation,
} from '../SpendGate';
import { httpRequest, interServiceTimeoutMs, logger, spendLimitsSettings } from '@stage7/shared';
import type { CompletionOptions } from '../../services/BrainService';

export class SpendLimiter {
  private spendGate: SpendGate = getSpendGate();

  estimateMaxCompletionCostUsd(
    prompt: string,
    systemPrompt: string | undefined,
    maxTokens: number | undefined,
    router: ModelRouter,
  ): number {
    const models = router.listModels();
    const maxRate = models.reduce((max, model) => Math.max(max, model.costPer1kTokens || 0), 0);
    const estimatedTokens = Math.ceil(((systemPrompt?.length ?? 0) + prompt.length) / 3.5) + (maxTokens ?? 1024);
    return (estimatedTokens / 1000) * maxRate;
  }

  async enforceSpendLimit(
    prompt: string,
    options: CompletionOptions,
    startTime: number,
    promptPreview: string,
    router: ModelRouter,
  ): Promise<SpendReservation | null> {
    try {
      await spendLimitsSettings.refresh();
      const estimate = this.estimateMaxCompletionCostUsd(prompt, options.systemPrompt, options.maxTokens, router);
      return await this.spendGate.enforce(options.userId, estimate);
    } catch (err) {
      if (!(err instanceof SpendLimitReachedError)) {
        logger.error({ err: err instanceof Error ? err.message : String(err) }, 'Spend gate failed closed');
      }
      throw err;
    }
  }
}
