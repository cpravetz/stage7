import type { EndpointCandidate } from './types';

/**
 * The completion endpoints to try, in order: the configured route first,
 * then the well-known OpenAI-compatible routes. A gateway whose API base
 * is missing its version prefix is also probed with that prefix added.
 */
export function endpointCandidates(
  apiBase: string,
  configuredPath: string,
  fallbacks: string[],
): EndpointCandidate[] {
  const bases: Array<{ base: string; prefix: string }> = [{ base: apiBase, prefix: '' }];
  if (!/\/v\d+[a-z0-9]*$/i.test(apiBase)) {
    bases.push({ base: apiBase, prefix: '/v1' });
  }

  const paths = [configuredPath, ...fallbacks];
  const seen = new Set<string>();
  const candidates: EndpointCandidate[] = [];

  for (const { base, prefix } of bases) {
    for (const path of paths) {
      const normalized = path.startsWith('/') ? path : `/${path}`;
      const url = `${base}${prefix}${normalized}`;
      if (seen.has(url)) continue;
      seen.add(url);
      candidates.push({ url, base: `${base}${prefix}`, path: normalized });
    }
  }

  return candidates;
}

export function buildListHeaders(extraHeaders: Record<string, string>, apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Connection': 'close', ...extraHeaders };
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  return headers;
}

export function buildJsonHeaders(extraHeaders: Record<string, string>, apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Connection': 'close',
    'Content-Type': 'application/json',
    ...extraHeaders,
  };
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  return headers;
}

export function pathSuggestion(id: string): string {
  const upperId = id.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const alt = upperId.replace(/UI$/, '');
  return `Set ${upperId}_CHAT_PATH or ${upperId}_COMPLETIONS_PATH${alt && alt !== upperId ? ` (or ${alt}_CHAT_PATH / ${alt}_COMPLETIONS_PATH)` : ''} env var to the provider's supported completion endpoint (e.g. /api/chat/completions, /completions).`;
}

export function isRouteMissing(status: number): boolean {
  return status === 404 || status === 405;
}
