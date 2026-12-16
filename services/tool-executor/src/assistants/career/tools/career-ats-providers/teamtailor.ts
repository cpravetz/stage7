// Teamtailor ATS provider.
// <tenant>.teamtailor.com/api/v2/posts?page[size]=100
import {
  hostnameOf,
  stableId,
  isPlainObject,
  stripHtml,
} from '../career-helpers';
import { makeJob } from '../career-job-normalizer';

export const teamtailorProvider = {
  id: 'teamtailor',
  vendorDomains: ['teamtailor.com', 'teamtailor.io'],
  listUrl: function (entry: any) {
    const base = entry && (entry.api || entry.careers_url);
    const token = entry && entry.token;
    let host = base ? hostnameOf(base) : null;
    if (host && !/^([a-z0-9-]+\.)*teamtailor\.(com|io)$/i.test(host)) return null;
    if (!host) {
      if (!token) return null;
      host = String(token) + '.teamtailor.com';
    }
    return { url: 'https://' + host + '/api/v2/posts?page%5Bsize%5D=100', host: host };
  },
  rows: function (payload: any, entry: any) {
    const data = isPlainObject(payload) ? payload.data : null;
    const jobs = Array.isArray(data) ? data : null;
    if (jobs === null) throw new Error('teamtailor: unexpected response, expected data[]');
    const name = (entry && (entry.company || entry.name)) || '';
    return jobs.map(function (j) {
      const attrs = isPlainObject(j.attributes) ? j.attributes : {};
      const loc = isPlainObject(attrs.location) ? attrs.location : {};
      return makeJob({
        id: 'tt_' + String(j.id || stableId('tt', [attrs.title, loc.city])),
        title: attrs.title,
        company: name,
        location: [loc.city, loc.region, loc.country].filter(Boolean).join(', '),
        description: stripHtml(attrs.description || attrs.content || ''),
        applyUrl: attrs.url || '',
        source: 'teamtailor',
        sourceUrl: attrs.url || '',
        postedAt: attrs.published_at || '',
        employmentType: attrs.employment_type || '',
        department: attrs.department || attrs.team || '',
        salary: null,
      });
    });
  },
};
