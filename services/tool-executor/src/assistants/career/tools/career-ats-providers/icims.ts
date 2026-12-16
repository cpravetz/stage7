// iCIMS ATS provider.
// Wildcard-tenant: <tenant>.careers.<vendor>.com, served by the public
// /api/config/... search route.
import {
  isPlainObject,
  stableId,
  parseSalaryText,
  numOr,
} from '../career-helpers';
import { makeJob } from '../career-job-normalizer';
import { pickArray } from './utils';

export const icimsProvider = {
  id: 'icims',
  vendorDomains: ['icims.com', 'icims.na'],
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
    if (!/\.icims\.com$/i.test(host) && !/\.careers\.[a-z0-9.-]+$/i.test(host)) return null;
    const tenant = host.split('.')[0];
    return {
      url: 'https://' + host + '/api/config/search/jobs?page=1&limit=100&sortBy=Most+Recent',
      tenant: tenant,
    };
  },
  rows: function (payload: any, entry: any, ctx: any) {
    if (!isPlainObject(payload)) throw new Error('icims: unexpected response, expected an object');
    const items = Array.isArray(payload.items) ? payload.items : null;
    if (items === null) {
      if (Array.isArray(payload)) return payload.map(function (j) { return icimsRow(j, entry, ctx); });
      throw new Error('icims: unexpected response, expected items[]');
    }
    return items.map(function (j: any) { return icimsRow(j, entry, ctx); });
  },
  paginated: true,
  pageUrl: function (base: any, page: any) {
    return base.replace(/page=\d+/, 'page=' + page);
  },
  pageCountFrom: function (payload: any) {
    return payload && numOr(payload.total, 0);
  },
};

export function icimsRow(j: any, entry: any, ctx: any) {
  const title = j.jobTitle || j.title || '';
  const url = j.url || (ctx.icimsBase ? ctx.icimsBase + '/jobs/' + (j.id || '') : '');
  return makeJob({
    id: 'icims_' + String(j.id || stableId('icims', [title, url])),
    title: title,
    company: (entry && entry.company) || (j.companyName || ''),
    location: j.location || (isPlainObject(j.location) ? j.location.city : '') || '',
    description: j.description || j.jobDescription || '',
    applyUrl: url,
    source: 'icims',
    sourceUrl: url,
    postedAt: j.datePosted || j.postedDate,
    employmentType: j.typeOfEmployment || '',
    salary: parseSalaryText(j.salary || ''),
  });
}
