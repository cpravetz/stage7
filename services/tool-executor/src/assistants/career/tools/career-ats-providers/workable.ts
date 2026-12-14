// Workable ATS provider.
// apply.workable.com/<tenant>/j/ — the public list is SSR HTML with JSON-LD.
import { successFactorsRows } from './successfactors';

export const workableProvider = {
  id: 'workable',
  vendorDomains: ['workable.com', 'apply.workable.com'],
  listUrl: function (entry: any, ctx: any) {
    const base = entry && (entry.api || entry.careers_url);
    const token = entry && entry.token;
    if (!base && !token) return null;
    const host = 'apply.workable.com';
    // Tenancy belongs to the runtime, not the skill (OD-35 D9): the board
    // slug follows the run's verified tenant instead of a hardcoded id, and
    // an entry with neither a token nor a tenant has no board to claim.
    const tenant = token || (ctx && ctx.tenant && ctx.tenant.tenantId);
    if (!tenant) return null;
    return { url: 'https://apply.workable.com/' + encodeURIComponent(String(tenant)) + '/', host: host };
  },
  rows: function (html: any, entry: any) {
    return successFactorsRows.call(null, html, entry, {});
  },
};
