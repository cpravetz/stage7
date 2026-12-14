import type { EmbeddingRequest, EmbeddingResponse } from '../Provider';
import { EMBEDDINGS_PATH_CANDIDATES, type EndpointCandidate, type EndpointKind } from './types';
import { probeEndpoints } from './probing';
import { parseEmbeddingsResponse } from './responseParsing';

export interface EmbeddingsContext {
  headers: Record<string, string>;
  embeddingsPath: string;
  endpointCandidates: (configuredPath: string, fallbacks: string[]) => EndpointCandidate[];
  rememberEndpoint: (base: string, path: string, kind: EndpointKind) => void;
}

/**
 * Embeds texts through the provider's OpenAI-compatible embeddings endpoint,
 * probing the well-known routes when the configured one does not exist and
 * remembering the route that answered. Throws on failure — the route layer
 * owns degradation.
 */
export async function runEmbeddings(
  ctx: EmbeddingsContext,
  req: EmbeddingRequest,
): Promise<EmbeddingResponse> {
  const candidates = ctx.endpointCandidates(ctx.embeddingsPath, EMBEDDINGS_PATH_CANDIDATES);
  const probe = await probeEndpoints(
    candidates,
    { model: req.model, input: req.texts },
    ctx.headers,
  );
  if (probe.res && probe.candidate) {
    ctx.rememberEndpoint(probe.candidate.base, probe.candidate.path, 'embeddings');
    const data = await probe.res.json() as {
      data?: Array<{ embedding?: number[]; index?: number }>;
      model?: string;
    };
    return parseEmbeddingsResponse(data, req.model, req.texts.length);
  }
  throw new Error(`Embeddings request failed (${probe.lastStatus}) at ${probe.lastUrl}`);
}
