// Ashby ATS provider.
// https://api.ashbyhq.com/posting-api/job-board/<name>
import {
  slug,
  stableId,
  normalizeSalaryRange,
  parseSalaryText,
  isPlainObject,
} from '../career-helpers';
import { makeJob } from '../career-job-normalizer';
import { pickArray } from './utils';

export const ashbyProvider = {
  id: 'ashby',
  vendorDomains: ['api.ashbyhq.com', 'jobs.ashbyhq.com'],
  listUrl: function (entry: any) {
    const name = entry && entry.token ? entry.token : slug(entry && (entry.name || entry.company));
    if (!name) return null;
    return 'https://api.ashbyhq.com/posting-api/job-board/' + encodeURIComponent(name) + '?includeCompensation=true';
  },
  rows: function (payload: any, entry: any) {
    const jobs = pickArray(payload, ['jobs']);
    if (jobs === null) throw new Error('ashby: unexpected response, expected jobs[]');
    const name = (entry && (entry.company || entry.name)) || '';
    return jobs.map(function (j) {
      let salary = null;
      const comp = isPlainObject(j.compensation) ? j.compensation : null;
      if (comp) {
        if (Array.isArray(comp.summaryComponents)) {
          for (const c of comp.summaryComponents) {
            if (c && c.compensationType === 'Salary' && c.minValue != null) {
              salary = normalizeSalaryRange({ min: c.minValue, max: c.maxValue, currency: c.currencyCode, raw: c.summary || '' });
            }
          }
        }
        if (!salary) salary = parseSalaryText(comp.scrapeableCompensationSalarySummary || comp.compensationTierSummary || '');
      }
      return makeJob({
        id: 'ash_' + String(j.id || stableId('ash', [j.title, name])),
        title: j.title,
        company: name,
        location: j.location,
        remote: j.isRemote === true,
        description: j.descriptionPlain || j.descriptionHtml,
        applyUrl: j.applyUrl || j.jobUrl,
        source: 'ashby',
        sourceUrl: j.jobUrl || '',
        postedAt: j.publishedAt,
        employmentType: j.employmentType,
        department: j.department || j.team,
        salary: salary,
      });
    });
  },
};
