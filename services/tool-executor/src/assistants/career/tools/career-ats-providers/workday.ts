// Workday ATS provider.
// Wildcard-tenant: <tenant>.<vendor-domain>, e.g. acme.wd5.myworkdayjobs.com
// The CXS search route under /wday/cxs/<tenant>/<site>/jobs is public and JSON,
// but it only serves results over POST with a JSON filter body: the GET form of
// the same path answers with a wml:Application_Error document.
import {
  isPlainObject,
  stableId,
  numOr,
} from '../career-helpers';
import { postJson } from '../career-http';
import { makeJob, isUsableJob } from '../career-job-normalizer';

export const workdayProvider = {
  id: 'workday',
  vendorDomains: ['myworkdayjobs.com'],
  // The tenant and site cannot be derived from a bare company slug, so an entry
  // must carry the careers URL (or an explicit api) that carries them.
  listUrl: function (entry: any) {
    const base = entry && (entry.api || entry.careers_url);
    if (!base) return null;
    let u;
    try {
      u = new URL(String(base));
    } catch (e) {
      return null;
    }
    const host = u.hostname.toLowerCase();
    if (!/\.myworkdayjobs\.com$/i.test(host)) return null;
    const tenant = host.split('.')[0];
    // The site is the first path segment of the careers URL
    // (https://x.wd5.myworkdayjobs.com/<site>/...); fall back to the tenant.
    const segments = u.pathname.split('/').filter(Boolean);
    const site = (entry && entry.site) || segments[0] || tenant;
    return {
      url: 'https://' + host + '/wday/cxs/' + encodeURIComponent(tenant) + '/' + encodeURIComponent(site) + '/jobs',
      tenant: tenant,
      site: site,
    };
  },
  // Workday pages through POST with an explicit offset/limit filter body.
  request: function (base: any, page: any, options: any) {
    const perPage = 20;
    return postJson(base, { appliedFacets: {}, limit: perPage, offset: (page - 1) * perPage, searchText: '' }, options);
  },
  rows: function (payload: any, entry: any, ctx: any) {
    const envelope = isPlainObject(payload) && isPlainObject(payload.jobPostings) ? payload.jobPostings : null;
    // Workday returns the array under the key "0" of the jobPostings object.
    const rows = envelope ? envelope['0'] : null;
    if (!envelope || !Array.isArray(rows)) {
      throw new Error('workday: unexpected response, expected jobPostings[] under the CXS envelope');
    }
    const detailUrl = ctx.workdayDetailUrl;
    return rows.map(function (e) {
      const p = isPlainObject(e.jobPostingInfo) ? e.jobPostingInfo : {};
      const req = e.jobReqId || p.jobReqId || '';
      return makeJob({
        id: 'wd_' + String(req || stableId('wd', [p.title, p.location])),
        title: p.title || '',
        company: (entry && entry.company) || ctx.tenantLabel || '',
        location: p.location || '',
        description: '',
        applyUrl: detailUrl ? (detailUrl + '/' + encodeURIComponent(String(req)) + '?source=CareerBoard') : '',
        source: 'workday',
        sourceUrl: detailUrl || '',
        postedAt: p.startDate,
        employmentType: '',
        salary: null,
      });
    }).filter(function (j) {
      // applyUrl is required for a usable job; a row with no requisition id
      // cannot be acted on and is dropped rather than aborting the page.
      return isUsableJob(j);
    });
  },
  paginated: true,
};
