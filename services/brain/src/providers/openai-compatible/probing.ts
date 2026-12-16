import { fetchProvider } from '../../utils/providerFetch';
import { isRouteMissing } from './endpoints';
import type { EndpointCandidate } from './types';

export interface ProbeResult {
  res?: Response;
  candidate?: EndpointCandidate;
  lastStatus: number;
  lastText: string;
  lastUrl: string;
}

export interface ProbeOptions {
  /** Collect every probed URL, in order (completion error reporting). */
  tried?: string[];
  /** Read the error body of failed attempts (embeddings never did). */
  readErrorText?: boolean;
}

/**
 * Probes candidate endpoints in order with the same POST body. Probing
 * continues only while the failure looks like a missing route (404/405);
 * any other status stops immediately.
 */
export async function probeEndpoints(
  candidates: EndpointCandidate[],
  body: unknown,
  headers: Record<string, string>,
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  let lastStatus = 0;
  let lastText = '';
  let lastUrl = '';
  for (const candidate of candidates) {
    options.tried?.push(candidate.url);
    const attempt = await fetchProvider(candidate.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (attempt.ok) {
      return { res: attempt, candidate, lastStatus, lastText, lastUrl };
    }
    lastStatus = attempt.status;
    if (options.readErrorText) {
      lastText = await (attempt.text ? attempt.text() : Promise.resolve(String(attempt)));
    }
    lastUrl = candidate.url;
    // Only "this route does not exist" justifies probing another route.
    if (!isRouteMissing(lastStatus)) break;
  }
  return { lastStatus, lastText, lastUrl };
}
