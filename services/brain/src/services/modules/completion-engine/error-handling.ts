import {
  BRAIN_MODEL_SELECTION_EXHAUSTED,
  BRAIN_MODEL_SELECTION_RETRY,
  Stage7Error,
} from '@stage7/shared';
import type { CompletionOptions } from '../../BrainService';
import type { ModelDefinition } from '../../ModelRouter';
import type { CompletionAttemptContext } from './CompletionAttemptContext';

export type ErrorClassification = 'timeout' | 'providerFatal' | 'modelSpecific' | 'rateLimit' | 'transient';

export function classifyError(errMsg: string): ErrorClassification {
  const mentionsModel = /\bmodels?\b/i.test(errMsg);
  const isProviderAccessDenied = /\b403\b/.test(errMsg)
    && !mentionsModel
    && /(your (?:api )?key|your account|your organization|your org\b|this key|not authorized|unauthorized|api key .*(?:not|invalid)|not allowed to use|permission to use)/i.test(errMsg);
  const isModelSpecific = /is not found for API version|model .* does not exist|model .* not found/i.test(errMsg)
    || /\b(404)\b/.test(errMsg)
    || /\b(400)\b/.test(errMsg)
    || (/\b403\b/.test(errMsg) && !isProviderAccessDenied);
  const isProviderFatal = /key limit exceeded|quota exceeded|no remaining credits|insufficient credits|credit balance is too low|credits? exhausted|payment required|invalid api key|incorrect api key|authentication|unauthorized|no route for that uri|object identifier is invalid|invalid account|invalid endpoint|unauthorized account/i.test(errMsg)
    || /\b(401|402)\b/.test(errMsg)
    || isProviderAccessDenied;
  const isRateLimit = /\b(429)\b/.test(errMsg) || /rate ?limit|too many requests|throttl/i.test(errMsg);
  const isTimeout = /timed out after \d+ms/i.test(errMsg);
  if (isTimeout) return 'timeout';
  if (isProviderFatal) return 'providerFatal';
  if (isModelSpecific) return 'modelSpecific';
  if (isRateLimit) return 'rateLimit';
  return 'transient';
}

export interface SpendGateLike {
  refund(reservation: import('../../SpendGate').SpendReservation): void;
}

export interface BrainLogLike {
  addLog(entry: { type: string; model?: string; provider?: string; promptPreview?: string; prompt?: string; content?: string; missionId?: string; success: boolean; durationMs: number; error?: string; modelIssue?: boolean }): void;
}

export interface NoCandidatesServices {
  spendGate: SpendGateLike;
  brainLogService: BrainLogLike;
}

export function handleNoCandidates(
  ctx: CompletionAttemptContext,
  eligibleCandidates: Array<{ model: ModelDefinition }>,
  attemptedEligibleModelCount: number,
  services: NoCandidatesServices,
): never {
  if (ctx.routingSessionKey) {
    const reason = eligibleCandidates.length === 0
      ? 'No models are eligible under the current Brain settings'
      : `All ${eligibleCandidates.length} eligible models have already been tried`;
    if (ctx.spendReservation) services.spendGate.refund(ctx.spendReservation);
    const error = new Stage7Error(`${reason}${ctx.settings?.freeModelsOnly ? ' (free models only is enabled)' : ''}.`, 503, {
      code: BRAIN_MODEL_SELECTION_EXHAUSTED,
      eligibleModelCount: eligibleCandidates.length,
      attemptedModelCount: attemptedEligibleModelCount,
      freeModelsOnly: ctx.settings?.freeModelsOnly === true,
    });
    services.brainLogService.addLog({
      type: 'error',
      promptPreview: ctx.promptPreview,
      missionId: ctx.options.missionId,
      success: false,
      durationMs: Date.now() - ctx.startTime,
      error: error.message,
    });
    throw error;
  }
  const errMsg = 'No model available for the requested task under the current Brain settings. Ensure an eligible LLM provider is configured.';
  if (ctx.spendReservation) services.spendGate.refund(ctx.spendReservation);
  services.brainLogService.addLog({
    type: 'error',
    promptPreview: ctx.promptPreview,
    missionId: ctx.options.missionId,
    success: false,
    durationMs: Date.now() - ctx.startTime,
    error: errMsg,
  });
  throw new Error(errMsg);
}

export interface FinalErrorServices {
  spendGate: SpendGateLike;
  brainLogService: BrainLogLike;
}

export function throwFinalError(ctx: CompletionAttemptContext, services: FinalErrorServices): never {
  const finalErrMsg = ctx.lastErr instanceof Error ? ctx.lastErr.message : String(ctx.lastErr || 'All providers failed');
  const finalModel = ctx.lastCandidate?.id;
  const finalProvider = ctx.lastCandidate?.provider;
  if (!ctx.lastFailureWasLogged) {
    services.brainLogService.addLog({
      type: 'error',
      model: finalModel,
      provider: finalProvider,
      promptPreview: ctx.promptPreview,
      missionId: ctx.options.missionId,
      success: false,
      durationMs: Date.now() - ctx.startTime,
      error: finalErrMsg,
    });
  }
  if (ctx.routingSessionKey) {
    if (ctx.spendReservation) services.spendGate.refund(ctx.spendReservation);
    const attemptedEligibleModelCount = ctx.eligibleCandidates
      .filter((candidate) => ctx.attemptedModelIds.has(`${candidate.model.provider}:${candidate.model.id}`)).length;
    const remainingModelCount = ctx.eligibleCandidates.length - attemptedEligibleModelCount;
    const code = remainingModelCount === 0 ? BRAIN_MODEL_SELECTION_EXHAUSTED : BRAIN_MODEL_SELECTION_RETRY;
    const message = remainingModelCount === 0
      ? `Every eligible model was attempted or unavailable, but none completed the request. Last provider error: ${finalErrMsg}`
      : `Brain could not complete the request yet; ${remainingModelCount} eligible model(s) remain untried. Last provider error: ${finalErrMsg}`;
    throw new Stage7Error(message, 503, {
      code,
      eligibleModelCount: ctx.eligibleCandidates.length,
      attemptedModelCount: attemptedEligibleModelCount,
      remainingModelCount,
      freeModelsOnly: ctx.settings?.freeModelsOnly === true,
      deadlineExpired: Date.now() >= ctx.completionDeadline,
    });
  }
  if (ctx.spendReservation) services.spendGate.refund(ctx.spendReservation);
  throw new Error(finalErrMsg);
}
