import type { ProviderModel } from '../Provider';
import { fetchProvider } from '../../utils/providerFetch';
import { readCapabilities, readContextWindow, readCostPer1kTokens, shouldOmitModel } from './modelMetadata';

export interface MapCatalogModelOptions {
  providerId: string;
  excludeModelIds: Set<string>;
  assumedCostPer1kTokens?: number;
}

export function mapCatalogModel(
  m: Record<string, unknown>,
  options: MapCatalogModelOptions,
): ProviderModel | null {
  const id = (m.id || (m as any).name || '') as string;
  if (!id || options.excludeModelIds.has(id) || shouldOmitModel(m)) return null;
  const cost = readCostPer1kTokens(m) ?? options.assumedCostPer1kTokens ?? 0;
  const isEmbedding = id.includes('embed') || (m.architecture as any)?.modality === 'embedding';
  if (isEmbedding) return { id, capabilities: ['embedding'], maxTokens: readContextWindow(m), costPer1kTokens: cost };
  const caps = readCapabilities(m, id);
  // OpenAI-compatible local/free catalogs often omit capability metadata;
  // keep general chat models eligible for advisory and drafting tasks.
  if (options.providerId === 'openwebui' || id.endsWith(':free')) {
    caps.push('reasoning', 'creative');
  }
  const inputFormat = (m as any).input_format || (m as any).inputFormat || (m as any).input_modalities;
  const outputFormat = (m as any).output_format || (m as any).outputFormat || (m as any).output_modalities;
  return {
    id,
    capabilities: caps,
    maxTokens: readContextWindow(m),
    costPer1kTokens: cost,
    inputFormat,
    outputFormat,
  };
}

export interface DiscoverModelsOptions extends MapCatalogModelOptions {
  apiBase: string;
  listModelsPath: string;
  headers: Record<string, string>;
}

/**
 * Fetches and maps the provider catalogue. Returns null when the catalogue
 * is unavailable or empty, so the caller can fall through to defaults.
 */
export async function discoverModels(options: DiscoverModelsOptions): Promise<ProviderModel[] | null> {
  try {
    const res = await fetchProvider(`${options.apiBase}${options.listModelsPath}`, { headers: options.headers });
    if (res.ok) {
      const data = await res.json() as
        | { data?: Array<Record<string, unknown>> }
        | Array<Record<string, unknown>>;
      const arr = Array.isArray(data) ? data : (data.data || []);
      const mapped = arr.map((m: Record<string, unknown>) => mapCatalogModel(m, options))
        .filter((m): m is ProviderModel => !!m);
      if (mapped.length > 0) return mapped;
    }
  } catch {
    // fall through to defaults
  }
  return null;
}
