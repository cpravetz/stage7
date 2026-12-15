// Jobvite ATS provider.
// Host shape: <tenant>.<variant>.jobvite.com
import {
  hostnameOf,
  stableId,
  parseSalaryText,
  isPlainObject,
} from '../career-helpers';
import { makeJob } from '../career-job-normalizer';
import { pickArray } from './utils';

export const jobviteProvider = {
  id: 'jobvite',
  vendorDomains: ['jobvite.com'],
  listUrl: function (entry: any) {
    const base = entry && (entry.api || entry.careers_url);
    const token = entry && entry.token;
    if (!base && !token) return null;
    let host = null;
    if (base) {
      const h = hostnameOf(base);
      if (h && /\.jobvite\.com$/i.test(h)) host = h;
    }
    if (!host) {
      if (!token) return null;
      host = String(token) + '.jobvite.com';
    }
    return { url: 'https://' + host + '/api/jobs', host: host };
  },
  rows: function (payload: any, entry: any) {
    if (!isPlainObject(payload)) throw new Error('jobvite: unexpected response, expected an object');
    const jobs = pickArray(payload, ['jobs']);
    if (jobs === null) throw new Error('jobvite: unexpected response, expected jobs[]');
    const name = (entry && (entry.company || entry.name)) || '';
    return jobs.map(function (j) {
      const title = j.title || j.jobtitle || '';
      const url = j.url || j.applyUrl || '';
      return makeJob({
        id: 'jv_' + String(j.id || j.key || stableId('jv', [title, url])),
        title: title,
        company: name,
        location: j.location || (j.city ? [j.city, j.state, j.country].filter(Boolean).join(', ') : ''),
        description: j.description || j.jobdescription || '',
        applyUrl: url,
        source: 'jobvite',
        sourceUrl: url,
        postedAt: j.datePosted || j.posted_date || '',
        employmentType: j.type || j.employmenttype || '',
        department: j.department || j.category || '',
        salary: parseSalaryText(j.salary || ''),
      });
    });
  },
};
