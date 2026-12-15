// BambooHR ATS provider.
// https://api.bamboohr.com/api/gateway.php/<tenant>/v1/positions/<id>
// and the list endpoint /v1/positions/<subdomain>/<host>/...
import {
  hostnameOf,
  stableId,
  isPlainObject,
} from '../career-helpers';
import { makeJob } from '../career-job-normalizer';
import { pickArray } from './utils';

export const bambooProvider = {
  id: 'bamboohr',
  vendorDomains: ['bamboohr.com', 'api.bamboohr.com'],
  listUrl: function (entry: any) {
    const base = entry && (entry.api || entry.careers_url);
    const token = entry && entry.token;
    if (!token) return null;
    let subdomain = String(token);
    let host = null;
    if (base) {
      try {
        const u = new URL(String(base));
        subdomain = u.hostname.split('.')[0];
        host = u.hostname;
      } catch (e) {
        // fall back to the token
      }
    }
    const hostPart = host || (subdomain + '.bamboohr.com');
    return { url: 'https://api.bamboohr.com/api/gateway.php/' + encodeURIComponent(subdomain) + '/v1/positions/' + encodeURIComponent(hostPart), subdomain: subdomain };
  },
  rows: function (payload: any, entry: any) {
    const jobs = pickArray(payload, ['positions']);
    if (jobs === null) throw new Error('bamboohr: unexpected response, expected positions[]');
    return jobs.map(function (j) {
      const title = j.title || '';
      const dept = isPlainObject(j.department) ? j.department.name : j.department;
      return makeJob({
        id: 'bh_' + String(j.id || stableId('bh', [title, dept])),
        title: title,
        company: (entry && (entry.company || entry.name)) || '',
        location: j.location || '',
        description: j.description || '',
        applyUrl: j.applicationUrl || j.url || '',
        source: 'bamboohr',
        sourceUrl: j.url || '',
        postedAt: j.datePosted || j.openDate,
        employmentType: j.employmentStatus || '',
        department: dept || '',
        salary: null,
      });
    });
  },
};
