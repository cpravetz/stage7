// Greenhouse ATS provider.
// https://boards-api.greenhouse.io/v1/boards/<token>/jobs
import {
  slug,
  stableId,
  stripHtml,
  parseSalaryText,
  isPlainObject,
} from '../career-helpers';
import { getJson } from '../career-http';
import { makeJob } from '../career-job-normalizer';
import { pickArray } from './utils';

export const greenhouseProvider = {
  id: 'greenhouse',
  vendorDomains: ['boards-api.greenhouse.io', 'boards.greenhouse.io', 'my.greenhouse.io'],
  listUrl: function (entry: any) {
    const token = entry && entry.token ? entry.token : slug(entry && (entry.name || entry.company));
    if (!token) return null;
    return 'https://boards-api.greenhouse.io/v1/boards/' + encodeURIComponent(token) + '/jobs';
  },
  rows: function (payload: any, entry: any) {
    const jobs = pickArray(payload, ['jobs']);
    if (jobs === null) throw new Error('greenhouse: unexpected response, expected jobs[]');
    const token = entry && entry.token ? entry.token : slug(entry && (entry.name || entry.company));
    const company = (entry && entry.company) || (entry && entry.name) || token;
    return jobs.map(function (j) {
      return makeJob({
        id: 'gh_' + String(j.id || stableId('gh', [j.title, company])),
        title: j.title,
        company: j.company_name || company,
        location: isPlainObject(j.location) ? j.location.name : j.location,
        description: j.content || '',
        applyUrl: j.absolute_url || '',
        source: 'greenhouse',
        sourceUrl: token ? 'boards.greenhouse.io/' + token : '',
        postedAt: j.updated_at || j.first_published,
        employmentType: 'full-time',
        salary: (function () {
          const meta = Array.isArray(j.metadata) ? j.metadata : [];
          for (const m of meta) {
            if (m && /salary|compensation|pay range|pay/i.test(String(m.name || ''))) {
              return parseSalaryText(m.value);
            }
          }
          return null;
        })(),
      });
    });
  },
  // Greenhouse omits descriptions from the list endpoint; they live on a
  // per-job detail route. This is the opt-in enrichment path and it is bounded
  // and skipped entirely during a probe.
  detail: async function (job: any, entry: any, ctx: any) {
    const token = entry && entry.token ? entry.token : slug(entry && (entry.name || entry.company));
    const raw = String(job.id || '').replace(/^gh_/, '');
    if (!token || !raw) return;
    const d: any = await getJson('https://boards-api.greenhouse.io/v1/boards/' + encodeURIComponent(token) + '/jobs/' + encodeURIComponent(raw));
    if (d.ok && d.data && d.data.content) job.description = stripHtml(d.data.content);
  },
};
