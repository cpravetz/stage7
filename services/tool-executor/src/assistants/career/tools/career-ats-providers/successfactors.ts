// SuccessFactors ATS provider.
// Marketing-site hosted: careers.<company>.com. The public search API lives at
// /go/api/search/... but the reliable no-auth surface is the SSR HTML of the
// search results page, so this provider scrapes JSON-LD JobPosting blocks.
import {
  hostnameOf,
  stableId,
  parseSalaryText,
  isPlainObject,
  stripHtml,
} from '../career-helpers';
import { makeJob } from '../career-job-normalizer';

export const successFactorsProvider = {
  id: 'successfactors',
  vendorDomains: ['successfactors.com', 'sapsf.com'],
  listUrl: function (entry: any) {
    const base = entry && (entry.careers_url || entry.api);
    if (!base) return null;
    const h = hostnameOf(base);
    if (!h) return null;
    return { url: 'https://' + h + '/search/?q=&locationsearch=', host: h };
  },
  rows: function (html: any, entry: any, ctx: any) {
    if (typeof html !== 'string') throw new Error('successfactors: unexpected response, expected HTML');
    // JSON-LD JobPosting blocks are the stable, machine-readable surface here.
    const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    const out = [];
    let sawListingSignal = false;
    while ((m = re.exec(html))) {
      let parsed;
      try {
        parsed = JSON.parse(m[1]);
      } catch (e) {
        continue; // one malformed block must not lose the rest of the page
      }
      const blocks = Array.isArray(parsed) ? parsed : [parsed];
      for (const b of blocks) {
        const node = isPlainObject(b) && Array.isArray(b['@graph']) ? b['@graph'] : [b];
        for (const n of node) {
          if (!isPlainObject(n)) continue;
          const types = Array.isArray(n['@type']) ? n['@type'] : [n['@type']];
          if (!types.some(function (t) { return t === 'JobPosting' || (String(t || '').indexOf('JobPosting') >= 0); })) continue;
          sawListingSignal = true;
          const url = n.url || (isPlainObject(n.hiringOrganization) ? n.hiringOrganization.sameAs : '') || '';
          const loc = isPlainObject(n.jobLocation)
            ? (Array.isArray(n.jobLocation) ? (n.jobLocation[0] && n.jobLocation[0].address) : n.jobLocation.address)
            : '';
          out.push(makeJob({
            id: 'sf_' + String(n.identifier && n.identifier.value ? n.identifier.value : stableId('sf', [n.title, url])),
            title: n.title,
            company: isPlainObject(n.hiringOrganization) ? n.hiringOrganization.name : '',
            location: isPlainObject(loc)
              ? [loc.addressLocality, loc.addressRegion, loc.addressCountry].filter(Boolean).join(', ')
              : '',
            description: n.description || '',
            applyUrl: url,
            source: 'successfactors',
            sourceUrl: url,
            postedAt: n.datePosted || '',
            employmentType: Array.isArray(n.employmentType) ? n.employmentType.join(', ') : (n.employmentType || ''),
            department: isPlainObject(n.occupationalCategory) ? n.occupationalCategory : (typeof n.occupationalCategory === 'string' ? n.occupationalCategory : ''),
            salary: parseSalaryText(isPlainObject(n.baseSalary) ? JSON.stringify(n.baseSalary) : ''),
          }));
        }
      }
    }
    if (!sawListingSignal) {
      const hasLink = /href=["'][^"']*(?:\/job\/|\/jobsearch\/|\/search\/job)[^"']*["']/i.test(html);
      if (hasLink) throw new Error('successfactors: listing-shaped links present but no JobPosting JSON-LD parsed — markup changed');
    }
    return out;
  },
};

// Export rows function for reuse by workable and phenom providers
export { successFactorsProvider as default };
export const successFactorsRows = successFactorsProvider.rows;
