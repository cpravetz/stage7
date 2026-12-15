// Phenom ATS provider.
// <tenant>.phenompeople.com/jobs — SSR HTML with JSON-LD JobPosting.
import { hostnameOf } from '../career-helpers';
import { successFactorsRows } from './successfactors';

export const phenomProvider = {
  id: 'phenom',
  vendorDomains: ['phenompeople.com'],
  listUrl: function (entry: any) {
    const base = entry && (entry.api || entry.careers_url);
    const token = entry && entry.token;
    let host = base ? hostnameOf(base) : null;
    if (host && !/^([a-z0-9-]+\.)*phenompeople\.com$/i.test(host)) return null;
    if (!host) {
      if (!token) return null;
      host = String(token) + '.phenompeople.com';
    }
    return { url: 'https://' + host + '/jobs', host: host };
  },
  rows: function (html: any, entry: any) {
    return successFactorsRows.call(null, html, entry, {});
  },
};
