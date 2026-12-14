// Shared utilities for career job discovery: value coercion, HTML/entity
// handling, salary parsing, host safety, and the tunable runtime config.

export function asList(v: any) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.filter((x) => x !== null && x !== undefined && String(x).trim() !== '').map(String);
  return String(v).trim() === '' ? [] : [String(v)];
}

export function numOr(v: any, dflt: any) {
  if (v === null || v === undefined || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

export function isPlainObject(v: any) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// HTML entities, numeric (decimal and hex) and the named set that actually
// shows up in job markup. One decoder, not a per-source private copy: a
// combined decimal|hex regex that misparses one form as the other is a known
// failure mode, so decode numeric forms first and separately.
export const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–',
  mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  hellip: '…', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™',
  eacute: 'é', egrave: 'è', agrave: 'à', ccedil: 'ç', uuml: 'ü',
  ouml: 'ö', auml: 'ä', szlig: 'ß', deg: '°', euro: '€', pound: '£',
  yen: '¥', cent: '¢', sect: '§', para: '¶', dagger: '†', permil: '‰',
  laquo: '«', raquo: '»', times: '×', divide: '÷', plusmn: '±',
};

export function decodeEntities(input: any) {
  if (!input) return '';
  let s = String(input);
  s = s.replace(/&#x([0-9a-f]+);/gi, function (_m, hex) {
    const code = parseInt(hex, 16);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
  s = s.replace(/&#(\d+);/g, function (_m, dec) {
    const code = parseInt(dec, 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
  s = s.replace(/&([a-z][a-z0-9]*);/gi, function (m, name) {
    const key = name.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : m;
  });
  return s;
}

export function stripHtml(html: any) {
  if (!html) return '';
  return decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
  )
    .replace(/[\s\u00A0]+/g, ' ')
    .trim();
}

// NaN-safe date parse. \`Date.parse(s) || undefined\` is wrong twice: it also
// nulls a valid epoch 0, and Date.parse returns NaN for anything unparseable,
// which is falsy so it happens to work — but the \`0\` case silently drops a real
// 1970 timestamp. Check Number.isNaN explicitly.
export function toEpochMs(value: any) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    // Values < 1e11 are epoch seconds (since 1e11 ms ≈ 1973, 1e11 s ≈ 5138).
    // Arbeitnow and similar feeds use epoch seconds. Scale them to milliseconds.
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const num = Number(value);
    return num < 1e11 ? num * 1000 : num;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

export function toIsoOrNull(value: any) {
  const ms = toEpochMs(value);
  if (ms === null) return null;
  try {
    return new Date(ms).toISOString();
  } catch (e) {
    return null;
  }
}

// Encodes a HOST-CONTROLLED id/slug that becomes a URL path segment.
// encodeURIComponent throws URIError on a lone UTF-16 surrogate, and a
// "\uD800" escape survives JSON.parse — the throw would abort the whole page's
// loop and lose every posting already parsed. Returning null lets the caller
// drop exactly the one bad posting.
export function safeSegment(value: any) {
  if (value === null || value === undefined) return null;
  try {
    return encodeURIComponent(String(value));
  } catch (e) {
    return null;
  }
}

export function slug(s: any) {
  return String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '');
}

export function stableId(prefix: any, parts: any) {
  let h = 5381;
  const str = parts.join('|').toLowerCase();
  for (let i = 0; i < str.length; i++) {
    h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
  }
  return prefix + '_' + h.toString(36);
}

export function truncate(s: any, n: any) {
  const str = String(s == null ? '' : s);
  return str.length > n ? str.slice(0, n) : str;
}

// Reads the single numeric value out of a free-text salary string
// ("$120,000 - $150,000 USD", "120k-150k").
export function parseSalaryText(text: any) {
  if (!text) return null;
  const raw = String(text);
  // The digit classes below carry no backslash on purpose. The emitted program
  // is assembled through a template literal, so a "\d" in a regex literal here
  // would be consumed before the script is ever parsed and the effective
  // pattern would silently become /d+(?:.d+)?/ \u2014 which matches no digits.
  // That shipped as a production salary-parsing bug.
  const nums = raw.replace(/,/g, '').match(/[0-9]+(?:[.][0-9]+)?/g);
  if (!nums || !nums.length) return null;
  const values = nums.map((n) => {
    // "120k" / "150K" mean thousands.
    const k = /[0-9.]+k/i.test(n);
    return Number(n.replace(/k$/i, '')) * (k ? 1000 : 1);
  }).filter((n) => Number.isFinite(n) && n > 0);
  if (!values.length) return null;
  let currency = null;
  if (/€|\bEUR\b/i.test(raw)) currency = 'EUR';
  else if (/£|\bGBP\b/i.test(raw)) currency = 'GBP';
  else if (/\$|\bUSD\b/i.test(raw)) currency = 'USD';
  else if (/\bCAD\b/i.test(raw)) currency = 'CAD';
  else if (/\bAUD\b/i.test(raw)) currency = 'AUD';
  else if (/\bINR\b|₹/i.test(raw)) currency = 'INR';
  return { min: Math.min.apply(null, values), max: Math.max.apply(null, values), currency: currency, raw: truncate(raw, 200) };
}

export function normalizeSalaryRange(range: any) {
  if (!isPlainObject(range)) return null;
  const min = numOr(range.min, null);
  const max = numOr(range.max, null);
  if (min === null && max === null) return null;
  return {
    min: min !== null ? min : max,
    max: max !== null ? max : min,
    currency: range.currency || range.currencyCode || null,
    raw: truncate(range.raw || range.shortText || '', 200),
  };
}

export const CAREER_DEFAULT_USER_AGENT =
  'Stage7CareerAgent/1.0 (+https://github.com/stage7; public job board reader)';

// Tunable network & concurrency defaults. Overridable by `input.*` or config.
// The host process and the sandboxed copy share this shape: the orchestrator
// calls configureCareerRuntime once per run with that run's input/config.
export const REQUEST_TIMEOUT_MS = 20000;
export const MAX_RETRIES = 2;
export const RETRY_BASE_DELAY_MS = 500;
export const RETRY_MAX_DELAY_MS = 8000;
export const MAX_REDIRECTS = 3;

export const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

export const careerRuntimeConfig = {
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
  maxRetries: MAX_RETRIES,
  retryBaseDelayMs: RETRY_BASE_DELAY_MS,
  retryMaxDelayMs: RETRY_MAX_DELAY_MS,
  maxRedirects: MAX_REDIRECTS,
  enrichConcurrency: 6,
  interRequestDelayMs: 0,
};

// Applies the per-run overrides (input first, then resolved config) that the
// inline handler used to apply to its module-scope `let` bindings.
export function configureCareerRuntime(input: any, config: any) {
  const cfg = config || {};
  const inp = input || {};
  careerRuntimeConfig.requestTimeoutMs = numOr(inp.requestTimeoutMs != null ? inp.requestTimeoutMs : cfg.requestTimeoutMs, careerRuntimeConfig.requestTimeoutMs);
  careerRuntimeConfig.maxRetries = Math.max(0, numOr(inp.requestRetries != null ? inp.requestRetries : cfg.requestRetries, careerRuntimeConfig.maxRetries));
  careerRuntimeConfig.retryBaseDelayMs = Math.max(0, numOr(inp.requestRetryBaseMs != null ? inp.requestRetryBaseMs : cfg.requestRetryBaseMs, careerRuntimeConfig.retryBaseDelayMs));
  careerRuntimeConfig.retryMaxDelayMs = Math.max(careerRuntimeConfig.retryBaseDelayMs, numOr(inp.requestRetryMaxMs != null ? inp.requestRetryMaxMs : cfg.requestRetryMaxMs, careerRuntimeConfig.retryMaxDelayMs));
  careerRuntimeConfig.enrichConcurrency = Math.max(1, numOr(inp.perSourceConcurrency != null ? inp.perSourceConcurrency : cfg.perSourceConcurrency, careerRuntimeConfig.enrichConcurrency));
  careerRuntimeConfig.interRequestDelayMs = Math.max(0, numOr(inp.interRequestDelayMs != null ? inp.interRequestDelayMs : cfg.interRequestDelayMs, careerRuntimeConfig.interRequestDelayMs));
}

export function sleep(ms: any) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((res) => setTimeout(res, ms));
}

// Exponential backoff with full jitter. Jitter matters: a run that walks many
// boards in lockstep would otherwise retry in lockstep too, which is exactly
// the burst pattern a rate limiter is looking for.
export function retryDelayMs(attempt: any, retryAfterHeader: any) {
  if (retryAfterHeader) {
    const secs = Number(retryAfterHeader);
    if (Number.isFinite(secs) && secs >= 0) {
      // Clamp: a hostile Retry-After must not be able to stall the sweep.
      return Math.min(secs * 1000, careerRuntimeConfig.retryMaxDelayMs);
    }
  }
  const exp = Math.min(careerRuntimeConfig.retryBaseDelayMs * Math.pow(2, Math.max(0, attempt - 1)), careerRuntimeConfig.retryMaxDelayMs);
  return Math.floor(exp / 2 + Math.random() * (exp / 2));
}

export function hostnameOf(raw: any) {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch (e) {
    return null;
  }
}

// Resolves only the origin from a config-derived URL and discards the caller's
// path, port, query and fragment. Rebuilding the origin by hand (rather than
// using \`new URL(raw).origin\`) is deliberate: .origin carries the input's own
// port through unchanged, which reopens exactly what discarding the path was
// meant to close. A provider appends its own fixed path to this.
export function originFromConfigUrl(raw: any) {
  const hostname = hostnameOf(raw);
  if (!hostname) return null;
  return 'https://' + hostname;
}

// Anchored whole-hostname test for wildcard-tenant ATS domains
// (\`<tenant>.<vendor-domain>\`). Deliberately not a RegExp: the emitted program
// is assembled through a template literal, where a backslash escape inside a
// \`new RegExp('...')\` string argument is consumed before the script is ever
// parsed. That is exactly the shape that shipped a production salary-parsing
// bug, so the anchor is checked with string operations instead.
//
// The leading dot on the suffix test is load-bearing: a bare
// \`endsWith('vendordomain.com')\` also accepts \`evilvendordomain.com\`.
export function matchesTenantHost(hostname: any, vendorDomain: any) {
  if (!hostname || !vendorDomain) return false;
  const host = String(hostname).toLowerCase();
  const domain = String(vendorDomain).toLowerCase().replace(/^[.]+/, '');
  if (host.length <= domain.length + 1) return false;
  if (!host.endsWith('.' + domain)) return false;
  // Everything before the vendor domain must be a single legal tenant label.
  const tenant = host.slice(0, host.length - domain.length - 1);
  return /^[a-z0-9-]+$/.test(tenant);
}

export function isPrivateHostname(hostname: any) {
  if (!hostname) return true;
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
    const parts = hostname.split('.').map(Number);
    if (parts.some((p: any) => p > 255)) return true;
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    return false;
  }
  if (hostname.startsWith('[') || hostname.includes(':')) return true; // IPv6 literal
  if (hostname.startsWith('fc') || hostname.startsWith('fd') || hostname.startsWith('fe80')) return true;
  return false;
}
