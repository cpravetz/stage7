// SmartRecruiters ATS provider.
// https://api.smartrecruiters.com/v1/companies/<key>/postings?limit=100
import {
  stableId,
  parseSalaryText,
  isPlainObject,
} from '../career-helpers';
import { makeJob } from '../career-job-normalizer';
import { pickArray } from './utils';

export const smartRecruitersProvider = {
  id: 'smartrecruiters',
  vendorDomains: ['api.smartrecruiters.com', 'careers.smartrecruiters.com'],
  listUrl: function (entry: any) {
    const key = entry && (entry.token || entry.company || entry.name);
    if (!key) return null;
    return { url: 'https://api.smartrecruiters.com/v1/companies/' + encodeURIComponent(String(key)) + '/postings?limit=100', key: String(key) };
  },
  rows: function (payload: any, entry: any) {
    const jobs = pickArray(payload, ['content']);
    if (jobs === null) throw new Error('smartrecruiters: unexpected response, expected content[]');
    return jobs.map(function (j) {
      const loc = isPlainObject(j.location) ? j.location : {};
      const city = loc.city || '';
      const region = loc.region || '';
      const country = loc.country || '';
      const place = [city, region, country].filter(Boolean).join(', ');
      const name = isPlainObject(j.jobAd ? j.jobAd.companyName : null) ? j.jobAd.companyName : ((entry && (entry.company || entry.name)) || '');
      return makeJob({
        id: 'sr_' + String(j.id || stableId('sr', [j.name, place])),
        title: j.name,
        company: name,
        location: place,
        description: (isPlainObject(j.jobAd) ? j.jobAd.description : '') || '',
        applyUrl: j.applyUrl || '',
        source: 'smartrecruiters',
        sourceUrl: j.applyUrl || '',
        postedAt: j.releasedDate || '',
        employmentType: (isPlainObject(j.typeOfEmployment) ? j.typeOfEmployment.name : '') || '',
        department: isPlainObject(j.jobAd) && j.jobAd.department ? j.jobAd.department.label : '',
        salary: parseSalaryText((isPlainObject(j.jobAd) ? j.jobAd.salary : null) || ''),
      });
    });
  },
};
