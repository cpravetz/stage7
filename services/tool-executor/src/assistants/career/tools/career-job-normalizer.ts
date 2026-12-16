// The single normalized Job shape for career job discovery, plus the
// usability predicate every collector applies before keeping a row.
import { stableId, stripHtml, toIsoOrNull } from './career-helpers';

// The single normalized Job shape. \`source\` is the provider id (lowercase, no
// spaces) so the ledger and the UI can group by it.
export function makeJob(fields: any) {
  const title = stripHtml(fields.title || '');
  const company = stripHtml(fields.company || '');
  const location = stripHtml(fields.location || '');
  const description = stripHtml(fields.description || '');
  const applyUrl = typeof fields.applyUrl === 'string' && /^https:\/\//i.test(fields.applyUrl) ? fields.applyUrl : '';
  const salary = fields.salary === undefined ? null : fields.salary;
  const remote = fields.remote === true || /\bremote\b/i.test(location);
  return {
    id: String(fields.id || stableId(String(fields.source || 'job'), [title, company, applyUrl])),
    title: title,
    company: company,
    location: location,
    remote: remote,
    description: description,
    applyUrl: applyUrl,
    // Where we read it from, e.g. "greenhouse" or "remoteok". Distinct from
    // applyUrl, which is where the candidate applies.
    source: String(fields.source || ''),
    // The canonical page for the posting on the source we read it from.
    sourceUrl: typeof fields.sourceUrl === 'string' ? fields.sourceUrl : '',
    postedAt: toIsoOrNull(fields.postedAt),
    employmentType: stripHtml(fields.employmentType || ''),
    department: stripHtml(fields.department || ''),
    salary: salary,
  };
}

// A row missing title or applyUrl cannot be acted on: the candidate could not
// apply to it and could not read it. Drop it, never throw — one bad row must
// not cost the target every other posting on the page.
export function isUsableJob(job: any) {
  return !!job && !!job.title && !!job.applyUrl;
}
