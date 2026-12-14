import { LLMProvider } from '../../providers/Provider';
import { logger } from '../../utils/logger';

// How long a probe result (positive or negative) for embedding-model
// availability is reused before the catalogue is consulted again.
export const EMBEDDING_PROBE_TTL_MS = 5 * 60 * 1000;

export class EmbeddingCandidateFinder {
  private providers: LLMProvider[];
  private embeddingProbe: { result: { provider: LLMProvider; modelId: string } | null; expiresAt: number } | null = null;

  constructor(providers: LLMProvider[]) {
    this.providers = providers;
  }

  /**
   * The embedding-capable provider/model pair, probed with a five-minute
   * cache so callers do not refresh the model catalogue per request. Null
   * means no configured provider exposes an embedding model — the normal
   * local state — and callers degrade to their non-semantic path.
   */
  async findEmbeddingCandidate(): Promise<{ provider: LLMProvider; modelId: string } | null> {
    const now = Date.now();
    if (this.embeddingProbe && now < this.embeddingProbe.expiresAt) {
      return this.embeddingProbe.result;
    }
    let result: { provider: LLMProvider; modelId: string } | null = null;
    for (const provider of this.providers) {
      if (!provider.isAvailable() || typeof provider.embed !== 'function') continue;
      try {
        const models = await provider.listModels();
        const embeddingModel = models.find((m) => m.capabilities.includes('embedding'));
        if (embeddingModel) {
          result = { provider, modelId: embeddingModel.id };
          break;
        }
      } catch (err) {
        logger.warn({ provider: provider.id, err }, 'Embedding model probe failed for provider');
      }
    }
    this.embeddingProbe = { result, expiresAt: now + EMBEDDING_PROBE_TTL_MS };
    return result;
  }
}
