// Oracle / Oracle HCM ATS provider.
// careers.oracle.com and tenant oraclescloud host a public JSON search.
import {
  hostnameOf,
  stableId,
  isPlainObject,
} from '../career-helpers';
import { makeJob } from '../career-job-normalizer';

export const oracleProvider = {
  id: 'oracle',
  vendorDomains: ['oracle.com', 'oraclecloud.com'],
  listUrl: function (entry: any) {
    const base = entry && (entry.careers_url || entry.api);
    const host = base ? hostnameOf(base) : null;
    if (!host) return null;
    return { url: 'https://' + host + '/oracle/careers/search?limit=100', host: host };
  },
  rows: function (payload: any, entry: any) {
    const items = isPlainObject(payload)
      ? (Array.isArray(payload.items) ? payload.items : (Array.isArray(payload.jobPostings) ? payload.jobPostings : null))
      : null;
    if (items === null) throw new Error('oracle: unexpected response, expected items[] or jobPostings[]');
    const name = (entry && (entry.company || entry.name)) || '';
    return items.map(function (j: any) {
      const p = isPlainObject(j.jobPostingInfo) ? j.jobPostingInfo : j;
      const title = p.title || j.title || '';
      const id = j.id || j.jobReqId || '';
      return makeJob({
        id: 'orc_' + String(id || stableId('orc', [title])),
        title: title,
        company: name,
        location: p.location || '',
        description: p.description || '',
        applyUrl: p.externalUrl || j.url || '',
        source: 'oracle',
        sourceUrl: p.externalUrl || '',
        postedAt: p.startDate || '',
        salary: null,
      });
    });
  },
};
