import type { CompletionOptions } from '../../BrainService';
import type { CompletionRequest } from '../../../providers/Provider';
import type { ModelDefinition, ModelRouter } from '../../ModelRouter';
import type { RoutingOptions } from '../../ModelRouter';
import type { SpendReservation } from '../../SpendGate';

export type Candidate = { model: ModelDefinition; score: number };

export interface CompletionLoopServices {
  spendGate: {
    refund(reservation: SpendReservation): void;
    reconcile(reservation: SpendReservation, estimatedCost: number | undefined): void;
  };
  performanceMetricsService: {
    recordPerformanceMetrics(
      model: string,
      provider: string,
      latencyMs: number,
      tokensUsed: number | undefined,
      cost: number | undefined,
      success: boolean,
      router: ModelRouter,
    ): Promise<void>;
  };
  brainLogService: { addLog(entry: unknown): void };
  complaintTracker: { recordRequestId(requestId: string, provider: string, model: string, routingSessionKey?: string): void };
  cache: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> };
  updateProviderHealth: (provider: string, success: boolean) => void;
  recordRoutingSessionAttempts: (sessionId: string | undefined, modelIds: Iterable<string>) => void;
  publishCostEvent: (options: CompletionOptions, result: unknown, tokensUsed: number | undefined, estimatedCost: number | undefined) => Promise<void>;
}

export class CompletionAttemptContext {
  readonly prompt: string;
  readonly options: CompletionOptions;
  readonly startTime: number;
  readonly promptPreview: string;
  readonly systemPrompt: string | undefined;
  readonly requestId: string;
  readonly attemptTimeout: number;
  readonly attemptCostMs: number;
  readonly maxRetries = 2;
  readonly completionDeadline: number;
  readonly cacheKey: string;
  readonly routingSessionKey: string | undefined;
  readonly messagesBase: CompletionRequest['messages'];

  settings: { freeModelsOnly: boolean } | null = null;
  routingOptions: RoutingOptions;
  eligibleCandidates: Candidate[] = [];
  candidates: Candidate[] = [];
  attemptedModelIds = new Set<string>();
  attemptedThisCall = new Set<string>();
  spendReservation: SpendReservation | null = null;

  lastErr: unknown = null;
  lastCandidate: { id: string; provider: string } | null = null;
  reportedOpenCircuits = new Set<string>();
  unavailableProviders = new Set<string>();
  lastFailureWasLogged = false;

  candidateStartTime = 0;

  constructor({
    prompt,
    options,
    startTime,
    promptPreview,
    systemPrompt,
    requestId,
    attemptTimeout,
    attemptCostMs,
    completionDeadline,
    cacheKey,
    routingSessionKey,
    messagesBase,
  }: {
    prompt: string;
    options: CompletionOptions;
    startTime: number;
    promptPreview: string;
    systemPrompt: string | undefined;
    requestId: string;
    attemptTimeout: number;
    attemptCostMs: number;
    completionDeadline: number;
    cacheKey: string;
    routingSessionKey: string | undefined;
    messagesBase: CompletionRequest['messages'];
  }) {
    this.prompt = prompt;
    this.options = options;
    this.startTime = startTime;
    this.promptPreview = promptPreview;
    this.systemPrompt = systemPrompt;
    this.requestId = requestId;
    this.attemptTimeout = attemptTimeout;
    this.attemptCostMs = attemptCostMs;
    this.completionDeadline = completionDeadline;
    this.cacheKey = cacheKey;
    this.routingSessionKey = routingSessionKey;
    this.messagesBase = messagesBase;
    this.routingOptions = {
      task: prompt,
      maxTokens: options.maxTokens ?? 1024,
      estimatedPromptTokens: Math.ceil(((systemPrompt?.length ?? 0) + prompt.length) / 3.5),
      budget: options.budget,
      freeOnly: undefined,
      optimizeFor: options.optimizeFor,
      inputFormat: options.inputFormat,
      outputFormat: options.outputFormat,
    };
  }
}
