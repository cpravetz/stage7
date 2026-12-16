import logger from '../../utils/logger';
import { assertPublicUrl } from '../../utils/assertPublicUrl';
import type { Tool } from '../../types';

interface OpenAPIExecutorOptions {
  tool: Tool;
  input: Record<string, unknown>;
  resolved: Record<string, string | undefined>;
  manifest: Record<string, unknown> | undefined;
}

/**
 * OpenAPI dispatch. Returns null when the manifest has no urlTemplate, so
 * the caller falls through exactly as the inline case's `break` did.
 */
export async function executeOpenAPITool(options: OpenAPIExecutorOptions): Promise<Record<string, unknown> | null> {
  const { input, resolved, manifest } = options;
  
  if (!manifest?.urlTemplate) return null;
  
  const urlTemplate = manifest.urlTemplate as string;
  const method = ((manifest?.method as string) || 'GET').toUpperCase();
  const url = urlTemplate.replace(/\{(\w+)\}/g, (_, key) => encodeURIComponent((input[key] as string) || key));

  let targetUrl: URL;
  try {
    targetUrl = new URL(url);
  } catch {
    return { error: `Invalid URL template: ${urlTemplate}` };
  }
  try {
    assertPublicUrl(targetUrl);
  } catch (err) {
    return { error: err instanceof Error ? err.message : 'URL failed the SSRF safety check' };
  }

  const fetchOptions: RequestInit = {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(resolved.Authorization ? { Authorization: resolved.Authorization } : {}),
      ...(resolved['api-key'] ? { 'api-key': resolved['api-key'] } : {}),
      ...((manifest.headers as Record<string, string>) || {}),
    },
  };

  if (method !== 'GET' && method !== 'HEAD' && input.body !== undefined) {
    fetchOptions.body = JSON.stringify(input.body);
  }

  let response: Response | null = null;
  let data: any;
  try {
    let currentUrl = url;
    const maxRedirects = 5;
    for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
      response = await fetch(currentUrl, {
        ...fetchOptions,
        redirect: 'manual',
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location || redirectCount >= maxRedirects) {
          break;
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          break;
        }
        try {
          assertPublicUrl(nextUrl);
        } catch (err) {
          const reason = err instanceof Error ? err.message : 'unsafe redirect target';
          logger.warn({ from: currentUrl, to: nextUrl.toString() }, 'OpenAPI redirect rejected by SSRF guard');
          return { error: `Redirect not allowed: ${reason}` };
        }
        currentUrl = nextUrl.toString();
        continue;
      }
      break;
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error({ url, err: errMsg }, 'OpenAPI fetch failed');
    return { error: `Request failed: ${errMsg}` };
  }

  try {
    if (!response) {
      data = { text: '' };
    } else if ((response as any).bodyUsed) {
      try {
        const txt = await (response as any).text();
        try {
          data = JSON.parse(txt);
        } catch {
          data = { text: txt };
        }
      } catch {
        data = { text: '' };
      }
    } else {
      try {
        data = await response.json();
      } catch (jsonErr) {
        try {
          const txt = await response.text();
          try {
            data = JSON.parse(txt);
          } catch {
            data = { text: txt };
          }
        } catch {
          data = { text: '' };
        }
      }
    }
    return { status: response ? response.status : 0, data };
  } catch {
    data = { text: await (response ? response.text() : Promise.resolve('')) };
    return { status: response ? response.status : 0, data };
  }
}
