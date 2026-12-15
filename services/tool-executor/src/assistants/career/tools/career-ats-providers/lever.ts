// Lever ATS provider.
// https://api.lever.co/v0/postings/<company>?mode=json
import {
  slug,
  stableId,
  parseSalaryText,
  numOr,
  isPlainObject,
} from '../career-helpers';
import { makeJob } from '../career-job-normalizer';

export const leverProvider = {
  id: 'lever',
  vendorDomains: ['api.lever.co', 'jobs.lever.co'],
  listUrl: function (entry: any) {
    const name = entry && entry.token ? entry.token : slug(entry && (entry.name || entry.company));
    if (!name) return null;
    return 'https://api.lever.co/v0/postings/' + encodeURIComponent(name) + '?mode=json';
  },
  rows: function (payload: any, entry: any) {
    // Lever returns a bare top-level array, so this shape is the container to
    // type-check: a non-array here is an envelope change, not an empty board.
    const jobs = Array.isArray(payload) ? payload : null;
    if (jobs === null) throw new Error('lever: unexpected response, expected a jobs array at the top level');
    const name = (entry && (entry.company || entry.name)) || '';
    return jobs.map(function (j) {
      const cats = isPlainObject(j.categories) ? j.categories : {};
      return makeJob({
        id: 'lev_' + String(j.id || stableId('lev', [j.text, name])),
        title: j.text,
        company: name,
        location: cats.location || (Array.isArray(j.categories && j.categories.allLocations) ? j.categories.allLocations.join(', ') : ''),
        remote: j.workplaceType === 'remote',
        description: j.descriptionPlain || j.description,
        applyUrl: j.applyUrl || j.hostedUrl,
        source: 'lever',
        sourceUrl: j.hostedUrl,
        postedAt: j.createdAt ? numOr(j.createdAt, 0) : null,
        employmentType: cats.commitment,
        department: cats.team,
        // Only salaryRange is a pay field. additionalPlain is free-text ad copy
        // and picks up stray years, so it is deliberately not used.
        salary: j.salaryRange ? parseSalaryText(j.salaryRange) : null,
      });
    });
  },
};
