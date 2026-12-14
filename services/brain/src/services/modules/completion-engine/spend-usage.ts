import type { CompletionOptions } from '../../BrainService';
import type { ModelRouter } from '../../ModelRouter';
import type { CompletionAttemptContext } from './CompletionAttemptContext';

export interface SpendServices {
  spendLimiter: {
    enforceSpendLimit(
      prompt: string,
      options: CompletionOptions,
      startTime: number,
      promptPreview: string,
      router: ModelRouter,
    ): Promise<import('../../SpendGate').SpendReservation | null>;
  };
  brainLogService: { addLog(entry: unknown): void };
}

export async function enforceSpendLimit(
  ctx: CompletionAttemptContext,
  services: SpendServices,
  router: ModelRouter,
): Promise<void> {
  let spendReservation;
  try {
    spendReservation = await services.spendLimiter.enforceSpendLimit(
      ctx.prompt,
      ctx.options,
      ctx.startTime,
      ctx.promptPreview,
      router,
    );
  } catch (err) {
    services.brainLogService.addLog({
      type: 'error',
      promptPreview: ctx.promptPreview,
      missionId: ctx.options.missionId,
      success: false,
      durationMs: Date.now() - ctx.startTime,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
  ctx.spendReservation = spendReservation ?? null;
}

export function refundSpend(
  ctx: CompletionAttemptContext,
  services: { spendGate: { refund(reservation: import('../../SpendGate').SpendReservation): void } },
): void {
  if (ctx.spendReservation) services.spendGate.refund(ctx.spendReservation);
}

export function reconcileSpend(
  ctx: CompletionAttemptContext,
  services: { spendGate: { reconcile(reservation: import('../../SpendGate').SpendReservation, estimatedCost: number | undefined): void } },
  estimatedCost: number | undefined,
): void {
  if (ctx.spendReservation) services.spendGate.reconcile(ctx.spendReservation, estimatedCost);
}
