// Portal registry for career job discovery: reads portals.json through the
// run's store, normalizes its company/board entries, and resolves which ATS
// provider claims an entry.
import { isPlainObject, numOr, slug } from './career-helpers';
import { ATS_PROVIDER_IDS, ATS_PROVIDERS, providerMayClaim } from './career-ats-providers';

export function portalsConfigPath(ctx: any) {
  return ctx.store.getFilePath('portals');
}

// Returns { tracked_companies, job_boards, source }. Never throws: a missing
// file is the normal case, and a malformed one is reported as a note so the
// run still proceeds on the built-in defaults rather than failing outright.
export function loadPortalConfig(ctx: any) {
  const p = portalsConfigPath(ctx);
  const parsed = ctx.store.load('portals', null);
  if (!parsed) {
    return { tracked_companies: [], job_boards: [], source: 'built-in defaults (no portals.json)', warning: null };
  }
  if (!isPlainObject(parsed)) {
    return { tracked_companies: [], job_boards: [], source: p, warning: 'portals.json is not an object; falling back to built-in defaults' };
  }
  return {
    tracked_companies: Array.isArray(parsed.tracked_companies) ? parsed.tracked_companies : [],
    job_boards: Array.isArray(parsed.job_boards) ? parsed.job_boards : [],
    source: p,
    warning: null,
  };
}

// Normalizes one tracked_companies entry into { name, company, token, provider,
// careersUrl }. An entry may pin a provider explicitly, or leave it to
// detection: the first provider whose listUrl accepts the entry claims it.
export function normalizeCompanyEntry(raw: any) {
  if (!isPlainObject(raw)) return null;
  const name = String(raw.name || raw.company || '').trim();
  if (!name) return null;
  if (raw.enabled === false) return null;
  return {
    name: name,
    company: String(raw.company || name),
    token: raw.token ? String(raw.token) : slug(raw.token || name),
    provider: raw.provider ? String(raw.provider) : null,
    careers_url: raw.careers_url ? String(raw.careers_url) : null,
    api: raw.api ? String(raw.api) : null,
    site: raw.site ? String(raw.site) : null,
    max_pages: numOr(raw.max_pages, null),
  };
}

export function normalizeBoardEntry(raw: any) {
  if (isPlainObject(raw)) {
    if (raw.enabled === false) return null;
    const id = String(raw.id || raw.provider || '').trim();
    if (!id) return null;
    return { id: id };
  }
  const id = String(raw || '').trim();
  if (!id) return null;
  return { id: id };
}

// Picks the provider for an entry: an explicit \`provider:\` field wins, then the
// first provider whose listUrl accepts the entry and yields a URL. Returns null
// when nothing claims it, which is reported as an uncovered entry rather than
// silently skipped.
export function resolveProviderFor(entry: any, ctx: any) {
  if (entry.provider) {
    const p = ATS_PROVIDERS[entry.provider];
    if (!p) return { provider: null, reason: 'provider "' + entry.provider + '" is not one this build knows' };
    return { provider: p, url: p.listUrl(entry, ctx) };
  }
  for (const id of ATS_PROVIDER_IDS) {
    const p = ATS_PROVIDERS[id];
    // Auto-detection must not hand a Workday entry to Greenhouse just because
    // the company name also happens to be a Greenhouse board slug.
    if (!providerMayClaim(p, entry)) continue;
    let url = null;
    try {
      url = p.listUrl(entry, ctx);
    } catch (e) {
      url = null;
    }
    if (url) return { provider: p, url: url };
  }
  return { provider: null, reason: 'no provider claimed this entry' };
}
