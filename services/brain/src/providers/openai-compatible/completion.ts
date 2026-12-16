import type { CompletionRequest, CompletionResponse, ProviderModel } from '../Provider';
import { fetchProvider } from '../../utils/providerFetch';
import { pathSuggestion as buildPathSuggestion } from './endpoints';
import {
  CHAT_PATH_CANDIDATES,
  COMPLETIONS_PATH_CANDIDATES,
  type EndpointCandidate,
  type EndpointKind,
} from './types';
import { probeEndpoints, type ProbeResult } from './probing';
import { buildChatBody, buildCompletionsBody } from './requestBuilding';
import { parseCompletionResponse } from './responseParsing';

export interface CompletionContext {
  id: string;
  headers: Record<string, string>;
  chatCompletionsPath: string;
  completionsPath: string;
  getModelCache: () => ProviderModel[] | null;
  endpointCandidates: (configuredPath: string, fallbacks: string[]) => EndpointCandidate[];
  rememberEndpoint: (base: string, path: string, kind: EndpointKind) => void;
  listModels: () => Promise<ProviderModel[]>;
  ensureCatalog: () => Promise<void>;
}

function wantsCompletionsFallback(lastStatus: number, lastText: string): boolean {
  return lastStatus === 405 || lastStatus === 404
    || /Method Not Allowed/i.test(lastText) || /Not Found/i.test(lastText)
    || (lastStatus === 400 && /does not support chat|does not support/i.test(lastText));
}

async function tryModelNotFoundRetry(
  ctx: CompletionContext,
  req: CompletionRequest,
  probe: ProbeResult,
): Promise<Response | undefined> {
  if (probe.lastStatus !== 400 || !/Model not found/i.test(probe.lastText)) return undefined;
  // If the server returns 400 with a "Model not found" message, try to
  // discover available models and retry with a known model once.
  try {
    const available = await ctx.listModels();
    if (available && available.length > 0) {
      const fallbackModel = available[0].id;
      const retry = await fetchProvider(probe.lastUrl, {
        method: 'POST',
        headers: ctx.headers,
        body: JSON.stringify(buildChatBody(req, fallbackModel, ctx.getModelCache())),
      });
      if (retry.ok) return retry;
    }
  } catch {
    // fall through to other fallback logic
  }
  return undefined;
}

async function tryCompletionsFallback(
  ctx: CompletionContext,
  req: CompletionRequest,
  tried: string[],
): Promise<ProbeResult> {
  // The chat endpoint is not usable. Fall back to the legacy completions
  // endpoint when the server says the route is missing or unsupported.
  const candidates = ctx.endpointCandidates(ctx.completionsPath, COMPLETIONS_PATH_CANDIDATES);
  return probeEndpoints(candidates, buildCompletionsBody(req, ctx.getModelCache()), ctx.headers, {
    tried,
    readErrorText: true,
  });
}

function throwCompletionError(
  ctx: CompletionContext,
  tried: string[],
  triedCompletions: boolean,
  lastStatus: number,
  lastText: string,
): never {
  // Generic failure: timeouts (AbortError), 429 rate limits, 4xx/5xx, etc.
  // The env-var path suggestion is only meaningful for 404/405/"does not support chat"
  // cases, so it is intentionally NOT included here.
  const isRouteProblem = lastStatus === 404 || lastStatus === 405;
  const label = triedCompletions ? 'chat then completions' : 'chat';
  throw new Error(
    `[${ctx.id}] completion failed (${label}): ${lastStatus} ${lastText}`
    + (isRouteProblem ? `. Tried: ${tried.join(', ')}. ${buildPathSuggestion(ctx.id)}` : ''),
  );
}

export async function runCompletion(
  ctx: CompletionContext,
  req: CompletionRequest,
): Promise<CompletionResponse> {
  // Ensure the model catalogue is loaded before building request bodies, so
  // the input_format/output_format decision can consult the model's own
  // published metadata. In production the catalogue is already cached from
  // listModels() at startup; this is a no-op there and only fetches when the
  // cache is genuinely empty (e.g. direct provider usage in tests).
  await ctx.ensureCatalog();

  const tried: string[] = [];
  let triedCompletions = false;
  let res: Response | undefined;
  let lastStatus = 0;
  let lastText = '';

  // Try the chat endpoint first. When the gateway does not serve that
  // route, the well-known OpenAI-compatible routes are probed before giving
  // up, and the one that answers is remembered for later calls.
  const chatCandidates = ctx.endpointCandidates(ctx.chatCompletionsPath, CHAT_PATH_CANDIDATES);
  const chatProbe = await probeEndpoints(
    chatCandidates,
    buildChatBody(req, req.model, ctx.getModelCache()),
    ctx.headers,
    { tried, readErrorText: true },
  );
  res = chatProbe.res;
  lastStatus = chatProbe.lastStatus;
  lastText = chatProbe.lastText;
  if (res && chatProbe.candidate) {
    ctx.rememberEndpoint(chatProbe.candidate.base, chatProbe.candidate.path, 'chat');
  }

  if (!res) res = await tryModelNotFoundRetry(ctx, req, chatProbe);

  if (!res && wantsCompletionsFallback(lastStatus, lastText)) {
    triedCompletions = true;
    const completionsProbe = await tryCompletionsFallback(ctx, req, tried);
    res = completionsProbe.res;
    lastStatus = completionsProbe.lastStatus;
    lastText = completionsProbe.lastText;
    if (res && completionsProbe.candidate) {
      ctx.rememberEndpoint(completionsProbe.candidate.base, completionsProbe.candidate.path, 'completions');
    }
  }

  if (!res) throwCompletionError(ctx, tried, triedCompletions, lastStatus, lastText);

  const data: any = await res.json();
  return parseCompletionResponse(data, ctx.id, req.model);
}
