// Recruitee ATS provider.
// <tenant>.recruitee.com/api/offers/
import {
  hostnameOf,
  stableId,
  isPlainObject,
} from '../career-helpers';
import { makeJob } from '../career-job-normalizer';
import { pickArray } from './utils';

export const recruiteeProvider = {
  id: 'recruitee',
  vendorDomains: ['recruitee.com'],
  listUrl: function (entry: any) {
    const base = entry && (entry.api || entry.careers_url);
    const token = entry && entry.token;
    let host = base ? hostnameOf(base) : null;
    if (host && !/^([a-z0-9-]+\.)*recruitee\.com$/i.test(host)) return null;
    if (!host) {
      if (!token) return null;
      host = String(token) + '.recruitee.com';
    }
    return { url: 'https://' + host + '/api/offers/', host: host };
  },
  rows: function (payload: any, entry: any) {
    const jobs = pickArray(payload, ['offers', 'jobs']);
    if (jobs === null) throw new Error('recruitee: unexpected response, expected offers[]');
    const name = (entry && (entry.company || entry.name)) || '';
    return jobs.map(function (j) {
      const loc = j.location || {};
      const place = [loc.city, loc.region, loc.country].filter(Boolean).join(', ');
      return makeJob({
        id: 'rec_' + String(j.id || stableId('rec', [j.title, place])),
        title: j.title,
        company: name,
        location: place,
        remote: !!j.remote,
        description: j.description || j.requirements || '',
        applyUrl: j.url || j.careers_url || '',
        source: 'recruitee',
        sourceUrl: j.url || '',
        postedAt: j.published_at || j.publishedAt,
        employmentType: j.employment_type || '',
        department: j.department || j.team || '',
        salary: null,
      });
    });
  },
};
