// Breezy ATS provider.
// https://<tenant>.breezy.hr/json/<subdomain>
import {
  hostnameOf,
  slug,
  stableId,
  parseSalaryText,
} from '../career-helpers';
import { makeJob } from '../career-job-normalizer';

export const breezyProvider = {
  id: 'breezy',
  vendorDomains: ['breezy.hr'],
  listUrl: function (entry: any) {
    const base = entry && (entry.api || entry.careers_url);
    const token = entry && (entry.token || slug(entry && (entry.company || entry.name)));
    if (!token) return null;
    let subdomain = String(token);
    if (base) {
      const h = hostnameOf(base);
      if (h) subdomain = h.split('.')[0];
    }
    return { url: 'https://' + encodeURIComponent(subdomain) + '.breezy.hr/json/' + encodeURIComponent(subdomain), subdomain: subdomain };
  },
  rows: function (payload: any, entry: any) {
    const jobs = Array.isArray(payload) ? payload : null;
    if (jobs === null) throw new Error('breezy: unexpected response, expected a jobs array at the top level');
    const name = (entry && (entry.company || entry.name)) || '';
    return jobs.map(function (j) {
      return makeJob({
        id: 'brz_' + String(j.id || stableId('brz', [j.title, name])),
        title: j.title,
        company: name,
        location: j.location ? (j.location.city || '') + (j.location.state ? ', ' + j.location.state : '') : '',
        description: j.description || '',
        applyUrl: j.url || j.apply_url || '',
        source: 'breezy',
        sourceUrl: j.url || '',
        postedAt: j.published_at || j.publishedAt,
        employmentType: (j.type_of_employment && j.type_of_employment.name) || '',
        department: (j.department && j.department.name) || '',
        salary: parseSalaryText(j.salary || ''),
      });
    });
  },
};
