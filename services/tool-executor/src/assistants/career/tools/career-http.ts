// HTTP request utilities for career job discovery: one bounded-retry,
// redirect-aware request primitive plus the JSON/HTML/POST conveniences.
import {
  CAREER_DEFAULT_USER_AGENT,
  RETRYABLE_STATUS,
  careerRuntimeConfig,
  hostnameOf,
  isPrivateHostname,
  matchesTenantHost,
  retryDelayMs,
  sleep,
} from './career-helpers';

// One HTTP request with timeout, redirect handling and bounded retry.
//
// Returns { ok, status, data, error }. \`data\` is parsed JSON when expectJson,
// otherwise the response text. On a non-retryable failure it returns
// immediately with the status the server actually gave, so the ledger can name
// the real condition (blocked / 404 / 5xx) instead of a catch-all.
export async function httpRequest(url: any, options: any) {
  const opts = options || {};
  const method = opts.method || 'GET';
  const expectJson = opts.expectJson !== false;
  const extraHeaders = opts.headers || {};
  const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const allowRedirects = opts.allowRedirects !== false;
  // When set, every hop (and the first request) must resolve to one of these
  // hosts. Providers whose URL is built from portals.yml data set this so a
  // redirect cannot walk the request off-origin.
  const allowedHosts = opts.allowedHosts || null;

  let currentUrl = url;
  let lastStatus = 0;
  let lastError = null;

  for (let attempt = 1; attempt <= careerRuntimeConfig.maxRetries + 1; attempt++) {
    if (attempt > 1) await sleep(retryDelayMs(attempt - 1, null));

    for (let hop = 0; hop <= careerRuntimeConfig.maxRedirects; hop++) {
      const hostname = hostnameOf(currentUrl);
      if (!hostname) {
        return { ok: false, status: 0, data: null, error: 'malformed URL: ' + currentUrl };
      }
      if (isPrivateHostname(hostname)) {
        return { ok: false, status: 0, data: null, error: 'refusing to request a private or internal host (' + hostname + ')' };
      }
      if (allowedHosts && !allowedHosts.some(function (h: any) { return hostname === h || matchesTenantHost(hostname, h); })) {
        return { ok: false, status: 0, data: null, error: 'refusing to request off-origin host (' + hostname + ')' };
      }

      const controller = new AbortController();
      const timer = setTimeout(function () { controller.abort(); }, opts.timeoutMs || careerRuntimeConfig.requestTimeoutMs);
      let res;
      try {
        const headers = Object.assign({
          'User-Agent': CAREER_DEFAULT_USER_AGENT,
          'Accept': expectJson ? 'application/json, text/plain, */*' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'gzip, deflate',
        }, extraHeaders);
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        res = await fetch(currentUrl, {
          method: method,
          body: body,
          redirect: 'manual',
          signal: controller.signal,
          headers: headers,
        });
      } catch (err: any) {
        clearTimeout(timer);
        // Transport-level failure (DNS, refused, aborted, manual-redirect
        // unsupported): the status really is 0 and this really is a network
        // failure, so it is retryable.
        lastStatus = 0;
        lastError = err && err.message ? err.message : String(err);
        if (attempt <= careerRuntimeConfig.maxRetries) { hop = careerRuntimeConfig.maxRedirects + 1; break; }
        return { ok: false, status: 0, data: null, error: lastError };
      }
      clearTimeout(timer);

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers && res.headers.get ? res.headers.get('location') : null;
        // Bail the instant a hop points off-origin or we run out of hops.
        // Re-validating every hop (not just the first request) is what catches a
        // later hop redirecting away.
        if (!allowRedirects) {
          return { ok: false, status: res.status, data: null, error: 'redirect not followed (HTTP ' + res.status + ')', location: location };
        }
        if (!location || hop >= careerRuntimeConfig.maxRedirects) {
          return { ok: false, status: res.status, data: null, error: 'redirect chain exhausted or target missing (HTTP ' + res.status + ')' };
        }
        let next;
        try {
          next = new URL(location, currentUrl).toString();
        } catch (e) {
          return { ok: false, status: res.status, data: null, error: 'unparseable redirect target' };
        }
        currentUrl = next;
        continue;
      }

      lastStatus = res.status;
      lastError = null;

      if (!res.ok) {
        if (RETRYABLE_STATUS.has(res.status)) {
          const retryAfter = res.headers && res.headers.get ? res.headers.get('retry-after') : null;
          lastError = 'HTTP ' + res.status;
          if (attempt <= careerRuntimeConfig.maxRetries) {
            await sleep(retryDelayMs(attempt, retryAfter));
            break;
          }
          return { ok: false, status: res.status, data: null, error: 'HTTP ' + res.status + ' after ' + attempt + ' attempt(s)' };
        }
        // A non-retryable 4xx. 404 in particular is permanent and no backoff
        // will clear it, so it is returned immediately and named as what it is.
        return { ok: false, status: res.status, data: null, error: 'HTTP ' + res.status };
      }

      try {
        if (expectJson) {
          const data = await res.json();
          return { ok: true, status: res.status, data: data };
        }
        const text = await res.text();
        return { ok: true, status: res.status, data: text };
      } catch (err) {
        // A 2xx whose body will not parse is a broken source, not an empty one.
        return { ok: false, status: res.status, data: null, error: 'response body was not valid ' + (expectJson ? 'JSON' : 'text') };
      }
    }
  }

  return { ok: false, status: lastStatus, data: null, error: lastError || 'Max retries exceeded' };
}

export async function httpGet(url: any, options?: any) {
  return await httpRequest(url, Object.assign({ method: 'GET' }, options || {}));
}

export async function getJson(url: any, options?: any) {
  return await httpGet(url, Object.assign({ expectJson: true }, options || {}));
}

export async function fetchHtml(url: any, options?: any) {
  return await httpGet(url, Object.assign({ expectJson: false }, options || {}));
}

// Some sources (Workday CXS) only serve their search route over POST with a
// JSON filter body. This shares the same manual-redirect hop logic, so a 3xx is
// not silently followed on POST either.
export async function postJson(url: any, body: any, options?: any) {
  return await httpRequest(url, Object.assign({ method: 'POST', body: body, expectJson: true }, options || {}));
}
